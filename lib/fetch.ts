export const PAGES_BASE = "https://project-timestamper.github.io/timestamper"

/** HTTP failure from {@link download}. The message stays stable for logs. */
export class DownloadError extends Error {
  readonly status: number

  constructor(status: number, statusText: string, url: string) {
    super(`download failed: ${status} ${statusText} (${url})`)
    this.name = "DownloadError"
    this.status = status
  }
}

export type ByteRange = {
  offset: number;
  length: number;
}

export async function download(
  url: string,
  opts: { missingOk: true; range?: ByteRange }
): Promise<Buffer | null>
export async function download(
  url: string,
  opts?: { range?: ByteRange }
): Promise<Buffer>
export async function download(
  url: string,
  opts?: { range?: ByteRange; missingOk?: boolean }
): Promise<Buffer | null> {
  const headers: Record<string, string> = {
    "user-agent": "stamper/0.1 (Project Timestamper verifier)",
  }
  const range = opts?.range
  if (range !== undefined) {
    if (!Number.isInteger(range.offset) || range.offset < 0) {
      throw new Error(`invalid range offset ${range.offset}`)
    }
    if (!Number.isInteger(range.length) || range.length <= 0) {
      throw new Error(`invalid range length ${range.length}`)
    }
    const end = range.offset + range.length - 1
    headers.range = `bytes=${range.offset}-${end}`
    // The stored object is already a gzip member. Ask for those exact bytes
    // so a transfer encoding cannot change the digest.
    headers["accept-encoding"] = "identity"
  }
  const response = await fetch(url, {
    headers,
    redirect: "follow",
  })
  if (opts?.missingOk === true && response.status === 404) {
    return null
  }
  if (range !== undefined) {
    if (response.status !== 206) {
      throw new Error(
        `expected 206 Partial Content, got ${response.status} ${response.statusText} (${url})`
      )
    }
  } else if (!response.ok) {
    throw new DownloadError(response.status, response.statusText, url)
  }
  const body = Buffer.from(await response.arrayBuffer())
  if (range !== undefined && body.length !== range.length) {
    throw new Error(
      `range download length ${body.length} != ${range.length} (${url})`
    )
  }
  return body
}
