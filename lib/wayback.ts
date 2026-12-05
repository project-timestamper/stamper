/**
 * Verify a Wayback capture back to the timestamped aggregate CDX.
 *
 * The CDX API supplies a timestamp. Its filename field does not name the
 * item, so the next request is the identity capture. A HEAD is enough:
 * `x-archive-src` is `{item}/{warc}`, and the item name is the text before
 * the first slash. SHA-256 of that name selects a partition of
 * SHA-256(item) || SHA-1({id}.cdx.gz). The partition's .ots proof dates
 * that SHA-1. The downloaded .cdx.gz must have that SHA-1, and the capture
 * line's `k` digest must match the stored payload from `fetchCapture`.
 */
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { download } from "./fetch.ts"
import {
  captureUrl,
  fetchCapture,
  type WaybackCapture,
} from "./internet-archive.ts"
import { verifyDetachedOts, type OtsVerifySuccess } from "./verify-ots.ts"

export { captureUrl, type WaybackCapture }

const CDX_API = "https://web.archive.org/cdx/search/cdx"
const USER_AGENT = "stamper/0.1 (Project Timestamper verifier)"
const ATTEMPTS = 5
/** CDX rows fetched per page while walking newest-first. */
const RECENT_CAPTURES = 10
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504])
const RECORD_BYTES = 52
const KEY_BYTES = 32
const PREFIX_HEX = 4
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

/**
 * GitHub Pages for timestamper-waybackmachine. The site publishes the
 * repository root, so this includes the docs directory.
 */
export const WAYBACK_MAP_BASE =
  "https://project-timestamper.github.io/timestamper-waybackmachine/docs/wayback_cdx_map"

export const WAYBACK_COLLECTION = "wayback_cdx_map"

/** Item that stores a capture, taken from `x-archive-src`. */
export type WaybackItem = WaybackCapture & {
  /** archive.org identifier. SHA-256 of this string selects the partition. */
  item: string;
  /** Full `x-archive-src` value, `{item}/{warc}`. */
  src: string;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const fetchWithRetries = async (
  url: string,
  init: RequestInit,
): Promise<Response> => {
  let attempt = 1
  while (true) {
    try {
      const response = await fetch(url, init)
      if (RETRY_STATUSES.has(response.status) && attempt < ATTEMPTS) {
        await response.body?.cancel()
        await sleep(2 ** (attempt - 1) * 1000)
        attempt += 1
        continue
      }
      return response
    } catch (err: unknown) {
      if (attempt >= ATTEMPTS) {
        throw err
      }
      await sleep(2 ** (attempt - 1) * 1000)
      attempt += 1
    }
  }
}

const requireHttpUrl = (url: string): void => {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`invalid url ${url}`)
  }
}

const parseCdxRows = (data: unknown): WaybackCapture[] => {
  if (!Array.isArray(data) || data.length < 2) {
    throw new Error("no wayback captures")
  }
  const captures: WaybackCapture[] = []
  for (const row of data.slice(1)) {
    if (!Array.isArray(row) || row.length < 2) {
      throw new Error("bad cdx row")
    }
    const timestamp = row[0]
    const url = row[1]
    if (typeof timestamp !== "string" || !/^\d{14}$/.test(timestamp)) {
      throw new Error(`bad cdx timestamp ${String(timestamp)}`)
    }
    if (typeof url !== "string") {
      throw new Error("bad cdx url")
    }
    requireHttpUrl(url)
    captures.push({ timestamp, url })
  }
  if (captures.length === 0) {
    throw new Error("no wayback captures")
  }
  return captures
}

/**
 * Recent CDX captures of `url`, newest first. A negative `limit` asks CDX
 * for that many rows from the end. Each `url` is the CDX `original`, which
 * may differ from the query (http versus https, or a trailing slash).
 */
export const lookupCdxCaptures = async (
  url: string,
  limit = 1,
  to?: string,
): Promise<WaybackCapture[]> => {
  requireHttpUrl(url)
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`invalid limit ${limit}`)
  }
  const params = new URLSearchParams({
    url,
    output: "json",
    fl: "timestamp,original",
    limit: `-${limit}`,
  })
  if (to !== undefined) {
    params.set("to", to)
  }
  const requestUrl = `${CDX_API}?${params}`
  const response = await fetchWithRetries(requestUrl, {
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
  })
  if (!response.ok) {
    throw new Error(`cdx lookup failed: ${response.status} (${requestUrl})`)
  }
  const data: unknown = await response.json()
  return parseCdxRows(data)
}

/** Most recent CDX capture of `url`. */
export const lookupCdxCapture = async (url: string): Promise<WaybackCapture> => {
  const captures = await lookupCdxCaptures(url, 1)
  const capture = captures[0]
  if (capture === undefined) {
    throw new Error("no wayback captures")
  }
  return capture
}

const itemFromSrc = (src: string): string => {
  const trimmed = src.trim()
  const slash = trimmed.indexOf("/")
  if (slash <= 0) {
    throw new Error(`bad x-archive-src ${src}`)
  }
  return trimmed.slice(0, slash)
}

/**
 * HEAD the identity capture and read the item name from `x-archive-src`.
 * Redirects are followed. Wayback uses them to land on the capture that
 * stored the bytes.
 */
export const lookupWaybackItem = async (
  capture: WaybackCapture,
): Promise<WaybackItem> => {
  const requestedUrl = captureUrl(capture.timestamp, capture.url)
  const response = await fetchWithRetries(requestedUrl, {
    method: "HEAD",
    headers: { "user-agent": USER_AGENT },
    redirect: "follow",
  })
  const src = response.headers.get("x-archive-src")
  if (src === null || src.trim() === "") {
    throw new Error(
      `capture lookup failed: ${response.status}, no x-archive-src (${requestedUrl})`,
    )
  }
  return {
    timestamp: capture.timestamp,
    url: capture.url,
    item: itemFromSrc(src),
    src: src.trim(),
  }
}

const captureKey = (capture: WaybackCapture): string =>
  `${capture.timestamp} ${capture.url}`

/**
 * The nth most recent capture of `url` that names an archive.org item.
 * `index` 0 is the newest. A Save Page Now row whose `x-archive-src` is
 * only a WARC filename is skipped and does not count.
 */
export const resolveNthWaybackItem = async (
  url: string,
  index: number,
): Promise<WaybackItem> => {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`invalid capture index ${String(index)}`)
  }
  const seen = new Set<string>()
  let resolved = 0
  let skipped = 0
  let to: string | undefined
  let last = "no wayback captures"
  for (;;) {
    const batch = await lookupCdxCaptures(url, RECENT_CAPTURES, to)
    let fresh = 0
    for (const capture of batch) {
      const key = captureKey(capture)
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
      fresh += 1
      try {
        const item = await lookupWaybackItem(capture)
        if (resolved === index) {
          const skipNote = skipped === 0 ? "" : `, ${skipped} unfiled capture(s) skipped`
          console.log(
            `capture ${index} is ${item.timestamp} ${item.url}${skipNote}`,
          )
          return item
        }
        resolved += 1
      } catch (err: unknown) {
        skipped += 1
        last = err instanceof Error ? err.message : String(err)
      }
    }
    const oldest = batch[batch.length - 1]
    if (fresh === 0 || oldest === undefined || batch.length < RECENT_CAPTURES) {
      break
    }
    to = oldest.timestamp
  }
  throw new Error(
    `capture index ${index} is past the last of ${resolved} captures of "${url}" (${last})`,
  )
}

/** Newest capture of `url` that names an archive.org item. */
export const resolveWaybackItem = async (url: string): Promise<WaybackItem> =>
  resolveNthWaybackItem(url, 0)

const downloadExact = async (url: string): Promise<Buffer> => {
  const response = await fetchWithRetries(url, {
    headers: {
      "user-agent": USER_AGENT,
      "accept-encoding": "identity",
    },
    redirect: "follow",
  })
  if (!response.ok) {
    throw new Error(`download failed: ${response.status} (${url})`)
  }
  return Buffer.from(await response.arrayBuffer())
}

/**
 * SHA-1 of `{item}/{item}.cdx.gz` recorded for this item. The partition is
 * sorted by SHA-256(item).
 */
export const lookupPartitionCdxSha1 = (list: Buffer, item: string): Buffer => {
  if (list.length % RECORD_BYTES !== 0) {
    throw new Error(
      `wayback partition length ${list.length} is not a multiple of ${RECORD_BYTES}`,
    )
  }
  const key = createHash("sha256").update(item).digest()
  let lo = 0
  let hi = list.length / RECORD_BYTES
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const start = mid * RECORD_BYTES
    const cmp = Buffer.compare(list.subarray(start, start + KEY_BYTES), key)
    if (cmp === 0) {
      return Buffer.from(list.subarray(start + KEY_BYTES, start + RECORD_BYTES))
    }
    if (cmp < 0) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  throw new Error(`item ${item} is not in the wayback partition`)
}

const sameUrl = (a: string, b: string): boolean => {
  if (a === b) {
    return true
  }
  try {
    const left = new URL(a)
    const right = new URL(b)
    left.hash = ""
    right.hash = ""
    return left.href === right.href
  } catch {
    return false
  }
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
      out += BASE32_ALPHABET[(value >>> bits) & 31]
      value &= (1 << bits) - 1
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return out
}

/**
 * Digest from the aggregate CDX line for this capture. The file legend
 * names the checksum field `k` (base32 SHA-1 of the stored payload).
 */
export const cdxContentDigest = (
  cdxText: string,
  capture: WaybackCapture,
): string => {
  let digestIndex = -1
  let timestampIndex = -1
  let urlIndex = -1
  for (const rawLine of cdxText.split("\n")) {
    const line = rawLine.trim()
    if (line === "") {
      continue
    }
    if (line.startsWith("CDX ")) {
      const letters = line.slice(4).trim().split(" ")
      digestIndex = letters.indexOf("k")
      timestampIndex = letters.indexOf("b")
      urlIndex = letters.indexOf("a")
      if (digestIndex < 0 || timestampIndex < 0 || urlIndex < 0) {
        throw new Error(`CDX legend missing a, b, or k: ${line}`)
      }
      continue
    }
    if (digestIndex < 0) {
      throw new Error("CDX file has no legend")
    }
    const fields = line.split(" ")
    const timestamp = fields[timestampIndex]
    const url = fields[urlIndex]
    const digest = fields[digestIndex]
    if (
      timestamp === capture.timestamp &&
      url !== undefined &&
      sameUrl(url, capture.url) &&
      digest !== undefined &&
      digest !== "-"
    ) {
      return digest.replace(/^sha1:/i, "").toUpperCase()
    }
  }
  throw new Error(
    `capture ${capture.timestamp} ${capture.url} is not in the aggregate CDX`,
  )
}

const cdxDownloadUrl = (item: string): string =>
  `https://archive.org/download/${encodeURIComponent(item)}/${encodeURIComponent(item)}.cdx.gz`

export type VerifiedWaybackCapture = {
  item: string;
  src: string;
  capture: WaybackCapture;
  /** SHA-1 of the aggregate `.cdx.gz`, as recorded in the partition. */
  cdxSha1: Buffer;
  /** SHA-1 of the stored capture payload. */
  contentSha1: Buffer;
  /** Base32 form of `contentSha1`, matching the CDX `k` field. */
  contentDigest: string;
  payload: Buffer;
  attestation: OtsVerifySuccess;
}

/**
 * Resolve `url` to an item, prove that item's aggregate CDX hash, then
 * check the capture payload against the digest inside that CDX.
 */
export const verifyWaybackCapture = async (opts: {
  url: string;
  cacheDir: string;
  /** 0-based index into captures that name an item, newest first. */
  index?: number;
  mapBase?: string;
}): Promise<VerifiedWaybackCapture> => {
  const resolved = await resolveNthWaybackItem(opts.url, opts.index ?? 0)
  console.log(
    `item ${resolved.item} capture ${resolved.timestamp} ${resolved.url}`,
  )
  const key = createHash("sha256").update(resolved.item).digest()
  const prefix = key.subarray(0, PREFIX_HEX / 2).toString("hex").toUpperCase()
  const base = (opts.mapBase ?? WAYBACK_MAP_BASE).replace(/\/$/, "")
  const listUrl = `${base}/${prefix}`
  console.log(`prefix = ${prefix}`)
  const list = await download(listUrl)
  const cdxSha1 = lookupPartitionCdxSha1(list, resolved.item)
  console.log(`cdx sha1 ${cdxSha1.toString("hex")}`)
  console.log("verifying OTS proof...")
  const attestation = await verifyDetachedOts({
    fileBytes: list,
    otsBytes: await download(`${listUrl}.ots`),
    label: prefix,
    cacheDir: opts.cacheDir,
  })

  const cdxUrl = cdxDownloadUrl(resolved.item)
  console.log(`downloading ${cdxUrl}`)
  const gzipped = await downloadExact(cdxUrl)
  const downloadedSha1 = createHash("sha1").update(gzipped).digest()
  if (!downloadedSha1.equals(cdxSha1)) {
    throw new Error(
      `downloaded CDX SHA-1 ${downloadedSha1.toString("hex")} does not match timestamped ${cdxSha1.toString("hex")}`,
    )
  }
  let text: string
  try {
    text = gunzipSync(gzipped).toString("utf8")
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`gunzip of ${resolved.item}.cdx.gz failed: ${message}`)
  }
  const expectedDigest = cdxContentDigest(text, resolved)
  const stored = await fetchCapture(resolved)
  const contentSha1 = createHash("sha1").update(stored.body).digest()
  const contentDigest = toBase32(contentSha1)
  if (contentDigest !== expectedDigest) {
    throw new Error(
      `payload SHA-1 ${contentDigest} does not match CDX digest ${expectedDigest}`,
    )
  }
  console.log(`payload sha1 ${contentDigest} matches CDX digest`)
  return {
    item: resolved.item,
    src: resolved.src,
    capture: { timestamp: resolved.timestamp, url: resolved.url },
    cdxSha1,
    contentSha1,
    contentDigest,
    payload: stored.body,
    attestation,
  }
}
