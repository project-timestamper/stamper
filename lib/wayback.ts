/**
 * Resolve a URL to the archive.org item that holds a Wayback capture.
 *
 * The CDX row supplies the timestamp. Its filename field does not name the
 * item, so the next request is the identity capture. A HEAD is enough:
 * `x-archive-src` is `{item}/{warc}`, and the item name is the text before
 * the first slash. A Save Page Now row is only a WARC filename; that is not
 * an item. The name is the key in the wayback CDX hash partitions.
 */

const CDX_API = "https://web.archive.org/cdx/search/cdx"
const USER_AGENT = "stamper/0.1 (Project Timestamper verifier)"
const ATTEMPTS = 5
/** How many recent captures to try before giving up on an item name. */
const RECENT_CAPTURES = 10
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/** One capture, as a CDX `timestamp` and `original` pair. */
export type WaybackCapture = {
  /** `YYYYMMDDHHMMSS`. */
  timestamp: string;
  /** CDX `original` URL. Appended to the `id_` path as-is. */
  url: string;
}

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

/**
 * Wayback `id_` URL for one capture. The original URL is appended as-is,
 * the same way the CDX `original` field is written.
 */
export const captureUrl = (timestamp: string, url: string): string => {
  if (!/^\d{14}$/.test(timestamp)) {
    throw new Error(`invalid timestamp ${timestamp}`)
  }
  requireHttpUrl(url)
  return `https://web.archive.org/web/${timestamp}id_/${url}`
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

/**
 * CDX lookup, then the identity-capture HEAD, for one URL.
 *
 * The newest rows are sometimes Save Page Now WARCs whose `x-archive-src`
 * is only a filename. Those are not archive.org items, so this tries the
 * ten most recent captures and returns the first one that names an item.
 */
export const resolveWaybackItem = async (url: string): Promise<WaybackItem> => {
  const captures = await lookupCdxCaptures(url, RECENT_CAPTURES)
  let last = "no wayback captures"
  for (const capture of captures) {
    try {
      return await lookupWaybackItem(capture)
    } catch (err: unknown) {
      last = err instanceof Error ? err.message : String(err)
    }
  }
  throw new Error(
    `no archive.org item in the ${captures.length} most recent captures (${last})`,
  )
}
