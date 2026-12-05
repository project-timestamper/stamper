import { createHash } from "node:crypto"
import { once } from "node:events"
import { createWriteStream, type WriteStream } from "node:fs"
import { copyFile, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGunzip } from "node:zlib"
import {
  lookupCollection,
  type CollectionMeta,
} from "./collections.ts"
import { download, PAGES_BASE } from "./fetch.ts"
import { hashListContains } from "./hashlist.ts"
import {
  downloadTorrent,
  isHttpUrl,
  isMagnetUri,
  verifyTorrentContent,
} from "./torrent.ts"
import { log } from "./util.ts"
import {
  verifyDetachedOts,
  type OtsVerifySuccess,
} from "./verify-ots.ts"

export type DigestHttpWorkResult = {
  kind: "http";
  digest: Buffer;
  downloadedBytes: number;
  hashedBytes: number;
  gunzipped: boolean;
}

export type DigestTorrentWorkResult = {
  kind: "torrent";
  digest: Buffer;
  downloadDir: string;
  filePaths: string[];
}

export type DigestWorkResult = DigestHttpWorkResult | DigestTorrentWorkResult

export const isTorrentCollection = (meta: CollectionMeta): boolean =>
  meta.hashName === "sha1" && meta.hashBytes === 20

export const isWorkTarget = (value: string): boolean =>
  isHttpUrl(value) || isMagnetUri(value)

/** True when the target should be digested as a torrent (magnet or .torrent URL). */
export const isTorrentWorkTarget = (
  target: string,
  meta: CollectionMeta
): boolean =>
  isMagnetUri(target) || (isTorrentCollection(meta) && isHttpUrl(target))

/**
 * Download an HTTP(S) work and hash it per collection rules.
 * Streams the body (and optional gunzip) so large genomes are not held as one
 * Buffer — Node's Hash.update rejects a single chunk larger than ~2 GiB
 * ("data is too long").
 */
export const digestHttpWork = async (
  url: string,
  meta: CollectionMeta,
  opts?: { outputPath?: string }
): Promise<DigestHttpWorkResult> => {
  const response = await fetch(url, {
    headers: { "user-agent": "stamper/0.1 (Project Timestamper verifier)" },
    redirect: "follow",
  })
  if (!response.ok) {
    throw new Error(
      `download failed: ${response.status} ${response.statusText} (${url})`
    )
  }
  if (response.body === null) {
    throw new Error(`download failed: empty body (${url})`)
  }

  const hash = createHash(meta.hashName)
  let downloadedBytes = 0
  let hashedBytes = 0
  const gunzipped = Boolean(meta.gunzipBeforeHash)
  const outputPath = opts?.outputPath
  let output: WriteStream | null = null
  if (outputPath !== undefined) {
    await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true })
    output = createWriteStream(outputPath)
  }

  const source = Readable.fromWeb(response.body)
  const countDownload = async function* (
    chunks: AsyncIterable<Buffer | Uint8Array>
  ): AsyncGenerator<Buffer | Uint8Array> {
    for await (const chunk of chunks) {
      downloadedBytes += chunk.byteLength
      yield chunk
    }
  }
  const sinkHash = async function* (
    chunks: AsyncIterable<Buffer | Uint8Array>
  ): AsyncGenerator<never> {
    for await (const chunk of chunks) {
      hashedBytes += chunk.byteLength
      hash.update(chunk)
      if (output !== null && !output.write(chunk)) {
        await once(output, "drain")
      }
    }
  }

  const removeOutput = async (): Promise<void> => {
    if (output !== null) {
      output.destroy()
      output = null
    }
    if (outputPath !== undefined) {
      await rm(outputPath, { force: true })
    }
  }

  try {
    if (gunzipped) {
      await pipeline(source, countDownload, createGunzip(), sinkHash)
    } else {
      await pipeline(source, countDownload, sinkHash)
    }
    if (output !== null) {
      const stream = output
      await new Promise<void>((resolve, reject) => {
        stream.once("error", reject)
        stream.end(() => {
          resolve()
        })
      })
    }
  } catch (err) {
    await removeOutput()
    throw err
  }

  return {
    kind: "http",
    digest: hash.digest(),
    downloadedBytes,
    hashedBytes,
    gunzipped,
  }
}

/**
 * Download torrent content via WebTorrent, verify infohash + piece hashes,
 * and return the infohash as the work digest.
 */
export const digestTorrentWork = async (
  source: string,
  meta: CollectionMeta,
  opts: { downloadDir: string; collectionName?: string }
): Promise<DigestTorrentWorkResult> => {
  if (!isTorrentCollection(meta)) {
    const label = opts.collectionName ?? "collection"
    throw new Error(
      `magnet/.torrent URLs require a torrent infohash collection (sha1, 20 bytes); got ${label} (${meta.hashName}, ${meta.hashBytes} bytes)`
    )
  }
  const downloaded = await downloadTorrent(source, {
    downloadDir: opts.downloadDir,
  })
  const { infoHash } = await verifyTorrentContent({
    info: downloaded.info,
    expectedInfoHash: downloaded.expectedInfoHash,
    filePaths: downloaded.filePaths,
  })
  return {
    kind: "torrent",
    digest: infoHash,
    downloadDir: opts.downloadDir,
    filePaths: downloaded.filePaths,
  }
}

/** Copy verified torrent files to dest. One file is copied as dest; several files land inside dest. */
export const saveTorrentFiles = async (
  filePaths: string[],
  downloadDir: string,
  dest: string
): Promise<void> => {
  const only = filePaths[0]
  if (filePaths.length === 1 && only !== undefined) {
    await mkdir(path.dirname(path.resolve(dest)), { recursive: true })
    await copyFile(only, dest)
    return
  }
  await mkdir(dest, { recursive: true })
  for (const filePath of filePaths) {
    const rel = path.relative(downloadDir, filePath)
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`torrent file ${filePath} is outside ${downloadDir}`)
    }
    const target = path.join(dest, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(filePath, target)
  }
}

/**
 * Digest a work target: magnet / .torrent URL for torrent collections,
 * otherwise an HTTP(S) file URL.
 */
export const digestWork = async (
  target: string,
  meta: CollectionMeta,
  opts: { cacheDir: string; collectionName?: string; outputPath?: string }
): Promise<DigestWorkResult> => {
  if (isTorrentWorkTarget(target, meta)) {
    return digestTorrentWork(target, meta, {
      downloadDir: path.join(opts.cacheDir, "torrents"),
      collectionName: opts.collectionName,
    })
  }

  return digestHttpWork(target, meta, { outputPath: opts.outputPath })
}

/** Resolve collection name (for metadata) and fetch base URL. */
export const resolveCollection = (
  collection: string
): { name: string; baseUrl: string; meta: CollectionMeta } => {
  if (isHttpUrl(collection)) {
    const baseUrl = collection.replace(/\/$/, "")
    const name = baseUrl.split("/").pop()
    if (name === undefined || name === "") {
      throw new Error(`could not derive collection name from URL: ${collection}`)
    }
    return { name, baseUrl, meta: lookupCollection(name) }
  }
  return {
    name: collection,
    baseUrl: `${PAGES_BASE}/${collection}`,
    meta: lookupCollection(collection),
  }
}

export type AttestDigestResult = {
  prefix: string;
  attestation: OtsVerifySuccess;
}

/** Find digest in the remote hash list and verify the detached OTS proof. */
export const attestDigest = async (opts: {
  digest: Buffer;
  baseUrl: string;
  meta: CollectionMeta;
  cacheDir: string;
}): Promise<AttestDigestResult> => {
  const { digest, baseUrl, meta, cacheDir } = opts
  if (digest.length !== meta.hashBytes) {
    throw new Error(
      `digest length ${digest.length} does not match collection ${meta.hashBytes}`
    )
  }
  const hex = digest.toString("hex")
  const prefix = hex.slice(0, meta.prefixHexDigits).toUpperCase()
  log(`prefix = ${prefix}`)
  const listUrl = `${baseUrl}/${prefix}`
  const list = await download(listUrl)
  if (!hashListContains(list, digest, meta.hashBytes)) {
    throw new Error(`digest not found in ${listUrl}`)
  }
  const hashCount = list.length / meta.hashBytes
  log(
    `digest found in ${listUrl} (found among ${hashCount} hashes)`
  )
  log("verifying OTS proof...")
  const otsUrl = `${listUrl}.ots`
  const otsBytes = await download(otsUrl)
  const attestation = await verifyDetachedOts({
    fileBytes: list,
    otsBytes,
    label: prefix,
    cacheDir,
  })
  return {
    prefix,
    attestation,
  }
}
