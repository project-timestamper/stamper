import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http"
import { request as httpsRequest } from "node:https"

const USER_AGENT = "stamper/0.1 (Project Timestamper verifier)"
const MAX_REDIRECTS = 5
const ATTEMPTS = 5
/** Wayback itself is down or busy. An archived response with one of these statuses still carries Memento-Datetime. */
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/** One Wayback capture, identified the way a CDX line identifies it. */
export type WaybackCapture = {
  /** `YYYYMMDDHHMMSS`. */
  timestamp: string;
  /** CDX `original` URL. Appended to the `id_` path as-is. */
  url: string;
}

/**
 * Stored payload of one capture. `body` is not gunzipped, even when
 * `Content-Encoding` is gzip: that compressed member is what the CDX digest
 * hashes.
 */
export type WaybackCaptureBody = {
  timestamp: string;
  url: string;
  requestedUrl: string;
  finalUrl: string;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

type RawResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * Wayback `id_` URL for one capture. The original URL is appended as-is,
 * the same way the CDX `original` field is written.
 */
export const captureUrl = (timestamp: string, url: string): string => {
  if (!/^\d{14}$/.test(timestamp)) {
    throw new Error(`invalid timestamp ${timestamp}`)
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`invalid url ${url}`)
  }
  return `https://web.archive.org/web/${timestamp}id_/${url}`
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const headerString = (
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined => {
  const value = headers[name]
  if (typeof value === "string" && value !== "") {
    return value
  }
  return undefined
}

const hasHeader = (headers: IncomingHttpHeaders, name: string): boolean => {
  const value = headers[name]
  if (typeof value === "string") {
    return value !== ""
  }
  if (Array.isArray(value)) {
    return value.some((item) => item !== "")
  }
  return false
}

/**
 * Wayback canonicalizes some replay URLs before serving the capture.
 * Follow only a redirect that stays on web.archive.org, keeps `id_`, and
 * keeps this capture's timestamp. Identity mode does not rewrite Location,
 * so any other redirect is the archived response and its body is the digest.
 */
const sameCaptureLocation = (
  timestamp: string,
  current: string,
  location: string,
): string | null => {
  let next: URL
  try {
    next = new URL(location, current)
  } catch {
    return null
  }
  if (next.protocol !== "http:" && next.protocol !== "https:") {
    return null
  }
  if (next.hostname !== "web.archive.org") {
    return null
  }
  const path = `${next.pathname}${next.search}${next.hash}`
  const marker = `/web/${timestamp}id_/`
  if (!path.startsWith(marker) || path.length === marker.length) {
    return null
  }
  if (next.href === current) {
    return null
  }
  return next.href
}

const requestOnce = (url: string): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const request = url.startsWith("https:") ? httpsRequest : httpRequest
    const req = request(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": USER_AGENT,
          "accept-encoding": "identity",
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk)
        })
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    req.on("error", reject)
    req.end()
  })

const toCaptureBody = (
  capture: WaybackCapture,
  requestedUrl: string,
  finalUrl: string,
  response: RawResponse,
): WaybackCaptureBody => ({
  timestamp: capture.timestamp,
  url: capture.url,
  requestedUrl,
  finalUrl,
  status: response.status,
  headers: response.headers,
  body: response.body,
})

/**
 * Fetch one Wayback capture as stored.
 *
 * Uses the `id_` replay URL and does not decode `Content-Encoding`. Node's
 * `fetch` would gunzip a stored gzip member, and that decoded body would not
 * match the CDX digest. Chunked transfer framing is removed by the HTTP
 * client; that framing is not part of the stored payload.
 *
 * A response with `Memento-Datetime` is the capture, whatever its status: an
 * archived 404 or 302 is hashed as stored. A redirect is followed only when
 * it stays on the same `id_` capture. A 429 or 503 without that header is
 * Wayback failing the fetch, and is retried.
 */
export const fetchCapture = async (
  capture: WaybackCapture,
): Promise<WaybackCaptureBody> => {
  const requestedUrl = captureUrl(capture.timestamp, capture.url)
  let current = requestedUrl
  let followed = 0
  let attempt = 1
  while (true) {
    let response: RawResponse
    try {
      response = await requestOnce(current)
    } catch (err: unknown) {
      if (attempt >= ATTEMPTS) {
        throw err
      }
      await sleep(2 ** (attempt - 1) * 1000)
      attempt += 1
      continue
    }
    if (hasHeader(response.headers, "memento-datetime")) {
      return toCaptureBody(capture, requestedUrl, current, response)
    }
    const location = headerString(response.headers, "location")
    if (
      response.status >= 300 &&
      response.status < 400 &&
      location !== undefined
    ) {
      const next = sameCaptureLocation(capture.timestamp, current, location)
      if (next !== null) {
        if (followed >= MAX_REDIRECTS) {
          throw new Error(`too many redirects (${requestedUrl})`)
        }
        followed += 1
        current = next
        continue
      }
      return toCaptureBody(capture, requestedUrl, current, response)
    }
    if (RETRY_STATUSES.has(response.status) && attempt < ATTEMPTS) {
      await sleep(2 ** (attempt - 1) * 1000)
      attempt += 1
      continue
    }
    throw new Error(
      `capture fetch failed: ${response.status} (${requestedUrl})`,
    )
  }
}
