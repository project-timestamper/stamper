/**
 * Common Crawl index proofs are per ZipNum shard, not prefix-partitioned.
 * Each compressed CDX block is SHA-256'd into
 * common_crawl_blocks/<CRAWL>/cdx-NNNNN, with a sibling .ots file,
 * hosted at project-timestamper.github.io/timestamper-commoncrawl.
 * See "Common Crawl index proofs" in the Project Timestamper README.
 *
 * The caller looks up blocks for a URL, chooses one, verifies that shard's
 * timestamp, then chooses a capture line and checks the WARC payload.
 */
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { DownloadError, download } from "./fetch.ts"
import { hashListContains } from "./hashlist.ts"
import { errorMessage, isRecord } from "./util.ts"
import {
  verifyDetachedOts,
  type OtsVerifySuccess,
} from "./verify-ots.ts"

const INDEX_BASE = "https://index.commoncrawl.org"
/** Gateway and rate-limit responses from the CDX index are usually transient. */
const CDX_ATTEMPTS = 5
const CDX_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504])
const DATA_BASE = "https://data.commoncrawl.org"
const COLLINFO_URL = "https://index.commoncrawl.org/collinfo.json"
const BLOCKS_BASE =
  "https://project-timestamper.github.io/timestamper-commoncrawl/common_crawl_blocks"

export const COMMON_CRAWL_COLLECTION = "common_crawl_blocks"
const HASH_BYTES = 32
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

/** One ZipNum block from the CDX secondary index (`showPagedIndex`). */
export type CdxBlock = {
  /** First key in the block, not necessarily the query URL. */
  urlkey: string;
  /** Shard member, e.g. `cdx-00066.gz`. */
  part: string;
  offset: number;
  length: number;
  lineno?: number;
}

/** One capture line inside a gunzipped CDX block. */
export type CdxCapture = {
  urlkey: string;
  timestamp: string;
  url: string;
  /**
   * Base32 SHA-1 of the WARC payload. Omitted on revisit lines, which record
   * that the payload was not stored again.
   */
  digest?: string;
  filename: string;
  offset: number;
  length: number;
  mime?: string;
  status?: string;
}

export type DigestedCdxBlock = {
  digest: Buffer;
  captures: CdxCapture[];
}

export type VerifiedCdxBlock = {
  digest: Buffer;
  captures: CdxCapture[];
  attestation: OtsVerifySuccess;
}

export type VerifiedWarcCapture = {
  sha1: Buffer;
  digest: string;
  /** HTTP body (or raw WARC block) whose SHA-1 matched the CDX digest. */
  payload: Buffer;
}

const assertCrawlId = (crawl: string): void => {
  if (!/^CC-MAIN-[A-Za-z0-9-]+$/.test(crawl)) {
    throw new Error(`unexpected crawl id "${crawl}"`)
  }
}

const shardName = (part: string): string => {
  if (!/^cdx-\d+\.gz$/.test(part)) {
    throw new Error(`unexpected CDX part "${part}"`)
  }
  return part.slice(0, -".gz".length)
}

const asNonNegativeInt = (value: unknown, field: string): number => {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value !== ""
        ? Number(value)
        : Number.NaN
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`expected non-negative integer ${field}, got ${String(value)}`)
  }
  return n
}

const requireString = (
  record: Record<string, unknown>,
  field: string
): string => {
  const value = record[field]
  if (typeof value !== "string" || value === "") {
    throw new Error(`CDX record missing ${field}`)
  }
  return value
}

const optionalString = (
  record: Record<string, unknown>,
  field: string
): string | undefined => {
  const value = record[field]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== "string" || value === "") {
    throw new Error(`expected string ${field}`)
  }
  return value
}

const parseNdjson = (text: string): unknown[] => {
  const values: unknown[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") {
      continue
    }
    try {
      values.push(JSON.parse(trimmed) as unknown)
    } catch (err: unknown) {
      throw new Error(`CDX API returned non-JSON: ${errorMessage(err)}`)
    }
  }
  return values
}

const parseCdxBlock = (value: unknown): CdxBlock => {
  if (!isRecord(value)) {
    throw new Error("CDX block is not a JSON object")
  }
  const length = asNonNegativeInt(value.length, "length")
  if (length <= 0) {
    throw new Error("CDX block length must be positive")
  }
  const block: CdxBlock = {
    urlkey: requireString(value, "urlkey"),
    part: requireString(value, "part"),
    offset: asNonNegativeInt(value.offset, "offset"),
    length,
  }
  shardName(block.part)
  if (value.lineno !== undefined) {
    block.lineno = asNonNegativeInt(value.lineno, "lineno")
  }
  return block
}

const toBase32 = (bytes: Buffer): string => {
  let value = 0
  let bits = 0
  let out = ""
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(value >> bits) & 31]
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return out
}

const cdxDigest = (digest: string): string =>
  digest.replace(/^sha1:/i, "").toUpperCase()

/**
 * Ask the CDX API which ZipNum blocks can contain this URL.
 * `page` defaults to 0, matching the README's single `showPagedIndex` request.
 * A page may list more than one block; the caller chooses which to verify.
 */
export const lookupCdxBlocks = async (
  crawl: string,
  url: string,
  opts?: { page?: number }
): Promise<CdxBlock[]> => {
  assertCrawlId(crawl)
  const page = opts?.page ?? 0
  if (!Number.isInteger(page) || page < 0) {
    throw new Error(`invalid CDX page ${String(page)}`)
  }
  const endpoint = new URL(`${INDEX_BASE}/${crawl}-index`)
  endpoint.searchParams.set("url", url)
  endpoint.searchParams.set("output", "json")
  endpoint.searchParams.set("showPagedIndex", "true")
  endpoint.searchParams.set("page", String(page))
  console.log(`looking up CDX blocks for ${url} in ${crawl}`)
  const body = await withCdxRetries(() => download(endpoint.toString()))
  const blocks = parseNdjson(body.toString("utf8")).map(parseCdxBlock)
  if (blocks.length === 0) {
    throw new Error(`no CDX blocks for "${url}" in ${crawl}`)
  }
  console.log(
    `CDX API returned ${blocks.length} block(s): ${blocks.map((block) => block.part).join(", ")}`
  )
  return blocks
}

const assertTimestamp = (timestamp: string): void => {
  if (!/^\d{14}$/.test(timestamp)) {
    throw new Error(`unexpected timestamp "${timestamp}"`)
  }
}

const captureFromRecord = (
  urlkey: string,
  timestamp: string,
  parsed: Record<string, unknown>
): CdxCapture => {
  assertTimestamp(timestamp)
  const length = asNonNegativeInt(parsed.length, "length")
  if (length <= 0) {
    throw new Error("capture length must be positive")
  }
  const filename = requireString(parsed, "filename")
  if (
    filename.includes("..") ||
    filename.startsWith("/") ||
    !filename.startsWith("crawl-data/")
  ) {
    throw new Error(`unexpected WARC filename "${filename}"`)
  }
  const capture: CdxCapture = {
    urlkey,
    timestamp,
    url: requireString(parsed, "url"),
    filename,
    offset: asNonNegativeInt(parsed.offset, "offset"),
    length,
  }
  const digest = optionalString(parsed, "digest")
  if (digest !== undefined) {
    capture.digest = cdxDigest(digest)
  }
  const mime = optionalString(parsed, "mime")
  if (mime !== undefined) {
    capture.mime = mime
  }
  const status = optionalString(parsed, "status")
  if (status !== undefined) {
    capture.status = status
  }
  return capture
}

const parseCdxLine = (line: string): CdxCapture => {
  const first = line.indexOf(" ")
  const second = line.indexOf(" ", first + 1)
  if (first <= 0 || second <= first) {
    throw new Error("expected urlkey, timestamp, and JSON")
  }
  const urlkey = line.slice(0, first)
  const timestamp = line.slice(first + 1, second)
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(second + 1)) as unknown
  } catch (err: unknown) {
    throw new Error(errorMessage(err))
  }
  if (!isRecord(parsed)) {
    throw new Error("capture JSON is not an object")
  }
  return captureFromRecord(urlkey, timestamp, parsed)
}

const parseCdxApiCapture = (value: unknown): CdxCapture => {
  if (!isRecord(value)) {
    throw new Error("CDX capture is not a JSON object")
  }
  return captureFromRecord(
    requireString(value, "urlkey"),
    requireString(value, "timestamp"),
    value
  )
}

/** Gunzip a CDX block and parse its capture lines. */
export const parseCdxCaptures = (gzipped: Buffer): CdxCapture[] => {
  let text: string
  try {
    text = gunzipSync(gzipped).toString("utf8")
  } catch (err: unknown) {
    throw new Error(`gunzip of CDX block failed: ${errorMessage(err)}`)
  }
  const captures: CdxCapture[] = []
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "")
    if (line === "") {
      continue
    }
    try {
      captures.push(parseCdxLine(line))
    } catch (err: unknown) {
      throw new Error(`CDX line ${i + 1}: ${errorMessage(err)}`)
    }
  }
  if (captures.length === 0) {
    throw new Error("CDX block contained no captures")
  }
  return captures
}

const assertBlockStartsAt = (block: CdxBlock, first: CdxCapture): void => {
  const withTimestamp = `${first.urlkey} ${first.timestamp}`
  if (block.urlkey !== first.urlkey && block.urlkey !== withTimestamp) {
    throw new Error(
      `CDX block urlkey "${block.urlkey}" does not match first capture "${withTimestamp}"`
    )
  }
}

/** Download one chosen block and SHA-256 the compressed bytes. */
export const digestCdxBlock = async (
  crawl: string,
  block: CdxBlock
): Promise<DigestedCdxBlock> => {
  assertCrawlId(crawl)
  shardName(block.part)
  const url = `${DATA_BASE}/cc-index/collections/${crawl}/indexes/${block.part}`
  console.log(
    `downloading CDX block ${block.part} (${block.length} bytes at offset ${block.offset})`
  )
  const bytes = await download(url, {
    range: { offset: block.offset, length: block.length },
  })
  const digest = createHash("sha256").update(bytes).digest()
  console.log(`sha256 = ${digest.toString("hex")}`)
  const captures = parseCdxCaptures(bytes)
  const first = captures[0]
  if (first === undefined) {
    throw new Error("CDX block contained no captures")
  }
  assertBlockStartsAt(block, first)
  console.log(`gunzipped CDX block contains ${captures.length} captures`)
  return { digest, captures }
}

/**
 * Confirm the block digest is in that shard's hash list, then verify the
 * shard's detached OpenTimestamps proof.
 */
export const attestCdxShard = async (opts: {
  crawl: string;
  part: string;
  digest: Buffer;
  cacheDir: string;
}): Promise<OtsVerifySuccess> => {
  assertCrawlId(opts.crawl)
  if (opts.digest.length !== HASH_BYTES) {
    throw new Error(
      `digest length ${opts.digest.length} does not match ${HASH_BYTES}`
    )
  }
  const shard = shardName(opts.part)
  const listUrl = `${BLOCKS_BASE}/${opts.crawl}/${shard}`
  const list = await download(listUrl)
  if (!hashListContains(list, opts.digest, HASH_BYTES)) {
    throw new Error(`digest not found in ${listUrl}`)
  }
  const hashCount = list.length / HASH_BYTES
  console.log(
    `digest found in ${listUrl} (found among ${hashCount} hashes)`
  )
  console.log("verifying OTS proof...")
  const otsBytes = await download(`${listUrl}.ots`)
  return verifyDetachedOts({
    fileBytes: list,
    otsBytes,
    label: shard,
    cacheDir: opts.cacheDir,
  })
}

/** Hash a chosen block, confirm it in the shard hash list, and verify .ots. */
export const verifyCdxBlock = async (opts: {
  crawl: string;
  block: CdxBlock;
  cacheDir: string;
}): Promise<VerifiedCdxBlock> => {
  const digested = await digestCdxBlock(opts.crawl, opts.block)
  const attestation = await attestCdxShard({
    crawl: opts.crawl,
    part: opts.block.part,
    digest: digested.digest,
    cacheDir: opts.cacheDir,
  })
  return {
    digest: digested.digest,
    captures: digested.captures,
    attestation,
  }
}

const headerMap = (headerText: string): Map<string, string> => {
  const headers = new Map<string, string>()
  const lines = headerText.split("\r\n")
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":")
    if (idx <= 0) {
      continue
    }
    headers.set(line.slice(0, idx).toLowerCase(), line.slice(idx + 1).trim())
  }
  return headers
}

/**
 * SHA-1 the WARC payload (HTTP body for response records) and require it to
 * match the base32 digest on the chosen CDX capture line.
 */
export const verifyWarcCapture = async (
  capture: CdxCapture
): Promise<VerifiedWarcCapture> => {
  if (capture.digest === undefined) {
    throw new Error(
      `CDX capture ${capture.url} ${capture.timestamp} has no digest`
    )
  }
  const url = `${DATA_BASE}/${capture.filename}`
  console.log(
    `downloading WARC ${capture.filename} (${capture.length} bytes at offset ${capture.offset})`
  )
  const compressed = await download(url, {
    range: { offset: capture.offset, length: capture.length },
  })
  let raw: Buffer
  try {
    raw = gunzipSync(compressed)
  } catch (err: unknown) {
    throw new Error(`gunzip of WARC record failed: ${errorMessage(err)}`)
  }
  const headerEnd = raw.indexOf("\r\n\r\n")
  if (headerEnd < 0) {
    throw new Error("WARC record missing header terminator")
  }
  const headers = headerMap(raw.subarray(0, headerEnd).toString("utf8"))
  const contentLength = asNonNegativeInt(
    headers.get("content-length"),
    "Content-Length"
  )
  const blockStart = headerEnd + 4
  const block = raw.subarray(blockStart, blockStart + contentLength)
  if (block.length !== contentLength) {
    throw new Error(
      `WARC content truncated: expected ${contentLength}, got ${block.length}`
    )
  }
  const contentType = headers.get("content-type") ?? ""
  let payload = block
  if (contentType.startsWith("application/http")) {
    const httpEnd = block.indexOf("\r\n\r\n")
    if (httpEnd < 0) {
      throw new Error("HTTP message in WARC record missing header terminator")
    }
    payload = block.subarray(httpEnd + 4)
  }
  const sha1 = createHash("sha1").update(payload).digest()
  const digest = toBase32(sha1)
  const expected = cdxDigest(capture.digest)
  if (digest !== expected) {
    throw new Error(
      `WARC payload SHA-1 ${digest} does not match CDX digest ${expected}`
    )
  }
  console.log(`payload sha1 ${digest} matches CDX digest`)
  return { sha1, digest, payload }
}

const cdxEndpoint = (
  crawl: string,
  url: string,
  params: Record<string, string>
): string => {
  assertCrawlId(crawl)
  const endpoint = new URL(`${INDEX_BASE}/${crawl}-index`)
  endpoint.searchParams.set("url", url)
  for (const [key, value] of Object.entries(params)) {
    endpoint.searchParams.set(key, value)
  }
  return endpoint.toString()
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * The CDX index often answers 502/503/504. Retry those, and network failures
 * that never produced a status. Other HTTP errors are permanent.
 */
const withCdxRetries = async <T>(run: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (err: unknown) {
      const retryable =
        err instanceof DownloadError
          ? CDX_RETRY_STATUSES.has(err.status)
          : true
      if (!retryable || attempt >= CDX_ATTEMPTS) {
        throw err
      }
      const waitSec = 2 ** (attempt - 1)
      console.log(
        `${errorMessage(err)}; retrying in ${waitSec}s (attempt ${attempt + 1} of ${CDX_ATTEMPTS})`
      )
      await sleep(waitSec * 1000)
    }
  }
}

const cdxText = async (url: string): Promise<string | null> => {
  const body = await withCdxRetries(() => download(url, { missingOk: true }))
  if (body === null || body.length === 0) {
    return null
  }
  return body.toString("utf8")
}

/** Newest timestamped crawl first. Crawl windows do not overlap. */
const timestampedCrawls = async (): Promise<string[]> => {
  const collBody = await download(COLLINFO_URL)
  const coll = JSON.parse(collBody.toString("utf8")) as unknown
  if (!Array.isArray(coll)) {
    throw new Error("collinfo is not a list")
  }
  const ids: string[] = []
  for (const entry of coll) {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      throw new Error("collinfo entry missing id")
    }
    ids.push(entry.id)
  }
  const completedBody = await download(`${BLOCKS_BASE}/completed_crawls.txt`)
  const completed = new Set(
    completedBody.toString("utf8").split(/\s+/).filter((id) => id !== "")
  )
  const crawls = ids.filter((id) => completed.has(id))
  if (crawls.length === 0) {
    throw new Error("no timestamped Common Crawl crawls")
  }
  return crawls
}

const cdxPageCount = async (crawl: string, url: string): Promise<number> => {
  const text = await cdxText(cdxEndpoint(crawl, url, { showNumPages: "true" }))
  if (text === null) {
    return 0
  }
  const parsed = JSON.parse(text) as unknown
  if (!isRecord(parsed)) {
    throw new Error("showNumPages did not return an object")
  }
  return asNonNegativeInt(parsed.pages, "pages")
}

const listCdxCaptures = async (
  crawl: string,
  url: string
): Promise<CdxCapture[]> => {
  const pages = await cdxPageCount(crawl, url)
  const captures: CdxCapture[] = []
  for (let page = 0; page < pages; page++) {
    const text = await cdxText(
      cdxEndpoint(crawl, url, { output: "json", page: String(page) })
    )
    if (text === null) {
      continue
    }
    const rows = parseNdjson(text)
    for (const row of rows) {
      captures.push(parseCdxApiCapture(row))
    }
  }
  return captures
}

const capturesMatch = (line: CdxCapture, selected: CdxCapture): boolean =>
  line.timestamp === selected.timestamp &&
  line.url === selected.url &&
  line.filename === selected.filename &&
  line.offset === selected.offset &&
  line.length === selected.length

const blockForCapture = (blocks: CdxBlock[], capture: CdxCapture): CdxBlock => {
  const key = `${capture.urlkey} ${capture.timestamp}`
  const sorted = [...blocks].sort((a, b) =>
    a.urlkey < b.urlkey ? -1 : a.urlkey > b.urlkey ? 1 : 0
  )
  let chosen: CdxBlock | undefined
  for (const block of sorted) {
    if (block.urlkey <= key) {
      chosen = block
    }
  }
  const fallback = chosen ?? sorted[0]
  if (fallback === undefined) {
    throw new Error("no CDX blocks")
  }
  return fallback
}

const locateCapture = async (
  crawl: string,
  selected: CdxCapture
): Promise<{ block: CdxBlock; digest: Buffer; line: CdxCapture }> => {
  const pages = await cdxPageCount(crawl, selected.url)
  const pageCount = pages === 0 ? 1 : pages
  for (let page = 0; page < pageCount; page++) {
    const blocks = await lookupCdxBlocks(crawl, selected.url, { page })
    const preferred = blockForCapture(blocks, selected)
    const ordered = [
      preferred,
      ...blocks.filter((block) => block !== preferred),
    ]
    for (const block of ordered) {
      const digested = await digestCdxBlock(crawl, block)
      const line = digested.captures.find((candidate) =>
        capturesMatch(candidate, selected)
      )
      if (line !== undefined) {
        return { block, digest: digested.digest, line }
      }
    }
  }
  throw new Error(
    `capture ${selected.timestamp} ${selected.url} not found in CDX blocks for ${crawl}`
  )
}

export type VerifiedRecentCapture = {
  crawl: string;
  capture: CdxCapture;
  blockDigest: Buffer;
  attestation: OtsVerifySuccess;
  warcDigest: string;
  payload: Buffer;
}

/**
 * Verify the nth most recent capture of a URL that has a payload digest
 * (0 is the newest). Revisits, which omit the digest, are not counted.
 * Crawls are searched from newest to oldest; their time ranges do not overlap.
 */
export const verifyNthRecentCapture = async (opts: {
  url: string;
  index: number;
  cacheDir: string;
}): Promise<VerifiedRecentCapture> => {
  if (!Number.isInteger(opts.index) || opts.index < 0) {
    throw new Error(`invalid capture index ${String(opts.index)}`)
  }
  const crawls = await timestampedCrawls()
  let remaining = opts.index
  let seen = 0
  let selected: { crawl: string; capture: CdxCapture } | null = null
  for (const crawl of crawls) {
    const listed = await listCdxCaptures(crawl, opts.url)
    const captures = listed
      .filter((capture) => capture.digest !== undefined)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    const skipped = listed.length - captures.length
    const skipNote = skipped === 0 ? "" : `, ${skipped} revisit(s) skipped`
    console.log(
      `${crawl}: ${captures.length} capture(s) of ${opts.url}${skipNote}`
    )
    if (remaining < captures.length) {
      const capture = captures[remaining]
      if (capture === undefined) {
        throw new Error(`capture index ${opts.index} is missing`)
      }
      selected = { crawl, capture }
      break
    }
    remaining -= captures.length
    seen += captures.length
  }
  if (selected === null) {
    throw new Error(
      `capture index ${opts.index} is past the last of ${seen} captures of "${opts.url}"`
    )
  }
  console.log(
    `capture ${opts.index} is ${selected.crawl} ${selected.capture.timestamp} ${selected.capture.url}`
  )
  const located = await locateCapture(selected.crawl, selected.capture)
  if (located.line.digest === undefined) {
    throw new Error(
      `CDX capture ${located.line.url} ${located.line.timestamp} has no digest`
    )
  }
  const attestation = await attestCdxShard({
    crawl: selected.crawl,
    part: located.block.part,
    digest: located.digest,
    cacheDir: opts.cacheDir,
  })
  const warc = await verifyWarcCapture(located.line)
  return {
    crawl: selected.crawl,
    capture: located.line,
    blockDigest: located.digest,
    attestation,
    warcDigest: warc.digest,
    payload: warc.payload,
  }
}
