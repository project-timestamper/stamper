import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  COMMON_CRAWL_COLLECTION,
  verifyNthRecentCapture,
} from "./lib/common_crawl.ts"
import {
  WAYBACK_COLLECTION,
  verifyWaybackCapture,
} from "./lib/wayback.ts"
import {
  DEFAULT_COLLECTION,
  collectionNames,
} from "./lib/collections.ts"
import { verifyCheckpoint } from "./lib/headers.ts"
import { errorMessage } from "./lib/util.ts"
import {
  formatTime,
  verifyDetachedOts,
  withClients,
} from "./lib/verify-ots.ts"
import {
  attestDigest,
  digestWork,
  isTorrentWorkTarget,
  isWorkTarget,
  resolveCollection,
  saveTorrentFiles,
} from "./lib/work.ts"

const here = path.dirname(fileURLToPath(import.meta.url))

type Command = "checkpoint" | "hashlist" | "work" | "capture" | "wayback"

type CliArgs = {
  cache: string;
  collection: string;
  command: Command;
  /** 0-based index into Common Crawl captures, newest first. */
  capture: number | null;
  /** 14-digit Wayback capture time. */
  captureTimestamp: string | null;
  /** Write the verified capture payload here. */
  download: string | null;
  target: string;
  help: boolean;
}

const usage = (): void => {
  console.error(`Usage:
  npx tsx verify.ts [--cache DIR] <hashlist>
  npx tsx verify.ts [--cache DIR] [--collection NAME] [--download=PATH] <url|magnet|.torrent-url>
  npx tsx verify.ts [--cache DIR] --collection ${COMMON_CRAWL_COLLECTION} [--capture N] [--download=PATH] <url>
  npx tsx verify.ts [--cache DIR] --collection ${WAYBACK_COLLECTION} --capture-timestamp YYYYMMDDHHMMSS [--download=PATH] <url>
  npx tsx verify.ts checkpoint

<hashlist>  Verify a Project Timestamper hash list file against <hashlist>.ots.

<url>       Download a work, digest it with the collection hash algorithm,
            find it in project-timestamper.github.io/timestamper/$COLLECTION/$PREFIX,
            then verify PREFIX.ots. Default collection is ${DEFAULT_COLLECTION}.

<magnet> / <.torrent-url>
            For torrent collections (yts_movies, tpb_movies): download via
            WebTorrent from a magnet or an http(s) .torrent URL, verify
            infohash + piece hashes, then look up the infohash in the collection.

            Collections: ${collectionNames().join(", ")}.

--capture N Verify the Nth most recent Common Crawl capture of <url>
            (N is 0-based; the default is 0, the newest). Requires
            --collection ${COMMON_CRAWL_COLLECTION}. Skips revisits, then
            checks that capture's CDX block and WARC payload.

--capture-timestamp YYYYMMDDHHMMSS
            Verify that Wayback capture of <url>. Requires
            --collection ${WAYBACK_COLLECTION}. The time names the row. A
            numeric position changes when a newer capture appears, and the
            CDX API lists rows oldest first.

--download=PATH
            Save the verified content to PATH. HTTP collections write the
            hashed bytes (gunzipped when the collection requires it). A
            one-file torrent is copied to PATH; a multi-file torrent is
            copied into PATH as a directory. A Common Crawl or Wayback
            capture writes its payload.

${WAYBACK_COLLECTION}
            Resolve <url> to its archive.org item, prove that item's
            aggregate CDX SHA-1 in wayback_cdx_map, then check the capture
            payload against the digest in that CDX.

checkpoint  Walk every header from genesis to the SPV checkpoint.
`)
}

const parseArgs = (argv: string[]): CliArgs => {
  const args: CliArgs = {
    cache: path.join(here, "cache"),
    collection: DEFAULT_COLLECTION,
    command: "hashlist",
    capture: null,
    captureTimestamp: null,
    download: null,
    target: "my_file",
    help: false,
  }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === undefined) {
      continue
    }
    if (a === "--cache") {
      const dir = argv[i + 1]
      if (dir === undefined) {
        throw new Error("--cache requires a directory")
      }
      args.cache = dir
      i += 1
    } else if (a === "--collection") {
      const name = argv[i + 1]
      if (name === undefined) {
        throw new Error("--collection requires a name or URL")
      }
      args.collection = name
      i += 1
    } else if (a === "--capture") {
      const raw = argv[i + 1]
      if (raw === undefined) {
        throw new Error("--capture requires a 0-based index")
      }
      const index = Number(raw)
      if (!Number.isInteger(index) || index < 0) {
        throw new Error(`--capture requires a 0-based index, got "${raw}"`)
      }
      args.capture = index
      i += 1
    } else if (a === "--capture-timestamp") {
      const raw = argv[i + 1]
      if (raw === undefined) {
        throw new Error("--capture-timestamp requires a 14-digit timestamp")
      }
      if (!/^\d{14}$/.test(raw)) {
        throw new Error(
          `--capture-timestamp requires a 14-digit timestamp, got "${raw}"`,
        )
      }
      args.captureTimestamp = raw
      i += 1
    } else if (a === "--download" || a.startsWith("--download=")) {
      const raw = a.startsWith("--download=")
        ? a.slice("--download=".length)
        : argv[i + 1]
      if (!a.startsWith("--download=")) {
        i += 1
      }
      if (raw === undefined || raw === "") {
        throw new Error("--download requires a path")
      }
      args.download = raw
    } else if (a === "-h" || a === "--help") {
      args.help = true
    } else {
      rest.push(a)
    }
  }
  const first = rest[0]
  if (args.collection === WAYBACK_COLLECTION) {
    if (args.capture !== null) {
      throw new Error(
        `--capture is for ${COMMON_CRAWL_COLLECTION}; ${WAYBACK_COLLECTION} uses --capture-timestamp`,
      )
    }
    if (!args.help && args.captureTimestamp === null) {
      throw new Error(
        `${WAYBACK_COLLECTION} requires --capture-timestamp YYYYMMDDHHMMSS`,
      )
    }
    if (rest.length > 1) {
      throw new Error(`${WAYBACK_COLLECTION} expects a single URL`)
    }
    if (!args.help && first === undefined) {
      throw new Error(`${WAYBACK_COLLECTION} requires a URL`)
    }
    if (first !== undefined) {
      args.target = first
    }
    args.command = "wayback"
    return args
  }
  if (args.collection === COMMON_CRAWL_COLLECTION) {
    if (args.capture === null) {
      args.capture = 0
    }
    if (rest.length > 1) {
      throw new Error(`${COMMON_CRAWL_COLLECTION} expects a single URL`)
    }
    if (!args.help && first === undefined) {
      throw new Error(`${COMMON_CRAWL_COLLECTION} requires a URL`)
    }
    if (first !== undefined) {
      args.target = first
    }
    args.command = "capture"
    return args
  }
  if (args.captureTimestamp !== null) {
    throw new Error(
      `--capture-timestamp requires --collection ${WAYBACK_COLLECTION}`,
    )
  }
  if (args.capture !== null) {
    throw new Error(
      `--capture requires --collection ${COMMON_CRAWL_COLLECTION}`,
    )
  }
  if (first === "checkpoint") {
    args.command = "checkpoint"
  } else if (first !== undefined) {
    args.target = first
    args.command = isWorkTarget(first) ? "work" : "hashlist"
  }
  if (
    args.download !== null &&
    args.command !== "work" &&
    args.command !== "capture" &&
    args.command !== "wayback"
  ) {
    throw new Error("--download requires a work URL or a capture URL")
  }
  return args
}

const cmdCapture = async (args: CliArgs): Promise<void> => {
  if (args.capture === null) {
    throw new Error("--capture requires a 0-based index")
  }
  const verified = await verifyNthRecentCapture({
    url: args.target,
    index: args.capture,
    cacheDir: args.cache,
  })
  const { capture, attestation } = verified
  if (args.download !== null) {
    const dest = path.resolve(args.download)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, verified.payload)
    console.log(`saved ${verified.payload.length} bytes to ${dest}`)
  }
  console.log(
    `Success! Capture ${args.capture} (${capture.url} at ${capture.timestamp}) is in ${verified.crawl}, its CDX block is attested by Bitcoin block ${attestation.height} (${attestation.hash}) as of ${formatTime(attestation.time)}, and the WARC payload SHA-1 matches ${verified.warcDigest}`
  )
}

const cmdWayback = async (args: CliArgs): Promise<void> => {
  if (args.captureTimestamp === null) {
    throw new Error("--capture-timestamp requires a 14-digit timestamp")
  }
  const verified = await verifyWaybackCapture({
    url: args.target,
    timestamp: args.captureTimestamp,
    cacheDir: args.cache,
  })
  if (args.download !== null) {
    const dest = path.resolve(args.download)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, verified.payload)
    console.log(`saved ${verified.payload.length} bytes to ${dest}`)
  }
  const { capture, attestation } = verified
  console.log(
    `Success! Capture ${capture.timestamp} (${capture.url}) is in ${verified.item}, its CDX SHA-1 is attested by Bitcoin block ${attestation.height} (${attestation.hash}) as of ${formatTime(attestation.time)}, and the payload SHA-1 matches ${verified.contentDigest}`
  )
}

const cmdCheckpoint = async (): Promise<void> => {
  const result = await withClients((clients) => verifyCheckpoint(clients))
  console.log(
    `Checkpoint is real: block ${result.height} ${result.hash} at ${formatTime(result.time)}`
  )
}

const cmdHashlist = async (args: CliArgs): Promise<void> => {
  const filePath = path.resolve(args.target)
  const best = await verifyDetachedOts({
    filePath,
    cacheDir: args.cache,
  })
  console.log(
    `Success! Bitcoin block ${best.height} (${best.hash}) attests the hash list existed as of ${formatTime(best.time)}`
  )
}

const cmdWork = async (args: CliArgs): Promise<void> => {
  const { name, baseUrl, meta } = resolveCollection(args.collection)
  console.log(
    `collection ${name}: ${meta.hashName}, ${meta.hashBytes} bytes/hash, prefix ${meta.prefixHexDigits} hex digits`
  )

  if (isTorrentWorkTarget(args.target, meta)) {
    console.log(
      `downloading torrent content via WebTorrent -> ${path.join(args.cache, "torrents")}`
    )
  } else {
    console.log(`downloading ${args.target}`)
  }

  const downloadPath =
    args.download === null ? undefined : path.resolve(args.download)
  const digested = await digestWork(args.target, meta, {
    cacheDir: args.cache,
    collectionName: name,
    outputPath:
      isTorrentWorkTarget(args.target, meta) ? undefined : downloadPath,
  })
  if (digested.kind === "torrent") {
    console.log(
      `torrent content matches infohash ${digested.digest.toString("hex")}`
    )
  } else if (digested.gunzipped) {
    console.log(
      `gunzipped ${digested.downloadedBytes} -> ${digested.hashedBytes} bytes before hashing`
    )
  }

  const hex = digested.digest.toString("hex")
  console.log(`${meta.hashName} = ${hex}`)

  console.log(`fetching hash list for prefix...`)
  try {
    const { prefix, attestation } = await attestDigest({
      digest: digested.digest,
      baseUrl,
      meta,
      cacheDir: args.cache,
    })
    if (downloadPath !== undefined && digested.kind === "http") {
      console.log(`saved ${digested.hashedBytes} bytes to ${downloadPath}`)
    }
    if (downloadPath !== undefined && digested.kind === "torrent") {
      await saveTorrentFiles(
        digested.filePaths,
        digested.downloadDir,
        downloadPath
      )
      console.log(
        `saved ${digested.filePaths.length} torrent file(s) to ${downloadPath}`
      )
    }
    console.log(
      `Success! The work's ${meta.hashName} is in ${prefix}, and Bitcoin block ${attestation.height} (${attestation.hash}) attests that hash list existed as of ${formatTime(attestation.time)}`
    )
  } catch (err) {
    if (downloadPath !== undefined && digested.kind === "http") {
      await rm(downloadPath, { force: true })
    }
    throw err
  }
}

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    usage()
    process.exit(0)
  }
  if (args.command === "checkpoint") {
    await cmdCheckpoint()
  } else if (args.command === "wayback") {
    await cmdWayback(args)
  } else if (args.command === "capture") {
    await cmdCapture(args)
  } else if (args.command === "work") {
    await cmdWork(args)
  } else {
    await cmdHashlist(args)
  }
}

main()
  .then(() => {
    // WebTorrent/Electrum can leave sockets that keep the event loop alive.
    process.exit(0)
  })
  .catch((err: unknown) => {
    console.error(errorMessage(err))
    process.exit(1)
  })
