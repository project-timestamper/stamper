import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DEFAULT_SERVERS, ElectrumClient } from "./electrum.ts"
import { errorMessage } from "./util.ts"

export const HEADER_SIZE = 80
export const RETARGET_INTERVAL = 2016
export const TARGET_TIMESPAN = 14 * 24 * 60 * 60
export const MAX_BITS = 0x1d00ffff
export const GENESIS_HASH =
  "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f"

export type Checkpoint = {
  height: number;
  hash: string;
}

/** Last difficulty retarget before September 2024. */
export const CHECKPOINT: Checkpoint = {
  height: 858816,
  hash: "00000000000000000000fcddd3a12dff20bb1a246e073b3d7caccb0453e24ac2",
}

export type BlockHeader = {
  raw: Buffer;
  version: number;
  prevHash: Buffer;
  merkleRoot: Buffer;
  time: number;
  bits: number;
  nonce: number;
  hash: Buffer;
  id: string;
}

export type LogFn = (message: string) => void

export const compactToTarget = (bits: number): bigint => {
  const exp = bits >>> 24
  const mant = bits & 0x007fffff
  if (exp <= 3) {
    return BigInt(mant) >> BigInt(8 * (3 - exp))
  }
  return BigInt(mant) << BigInt(8 * (exp - 3))
}

const MAX_TARGET = compactToTarget(MAX_BITS)

export const doubleSha256 = (buf: Buffer): Buffer =>
  createHash("sha256")
    .update(createHash("sha256").update(buf).digest())
    .digest()

export const hashToId = (hashLe: Buffer): string =>
  Buffer.from(hashLe).reverse().toString("hex")

export const targetToCompact = (target: bigint): number => {
  if (target === 0n) {
    return 0
  }
  let hex = target.toString(16)
  if (hex.length % 2) {
    hex = `0${hex}`
  }
  let size = hex.length / 2
  let compact: number
  if (size <= 3) {
    compact = Number(target) << (8 * (3 - size))
  } else {
    compact = Number(target >> BigInt(8 * (size - 3)))
  }
  if (compact & 0x00800000) {
    compact >>= 8
    size += 1
  }
  return (size << 24) | compact
}

export const parseHeader = (buf: Buffer, offset = 0): BlockHeader => {
  const raw = buf.subarray(offset, offset + HEADER_SIZE)
  if (raw.length !== HEADER_SIZE) {
    throw new Error("truncated header")
  }
  const hash = doubleSha256(raw)
  return {
    raw: Buffer.from(raw),
    version: raw.readUInt32LE(0),
    prevHash: Buffer.from(raw.subarray(4, 36)),
    merkleRoot: Buffer.from(raw.subarray(36, 68)),
    time: raw.readUInt32LE(68),
    bits: raw.readUInt32LE(72),
    nonce: raw.readUInt32LE(76),
    hash,
    id: hashToId(hash),
  }
}

const hashAsInt = (hashLe: Buffer): bigint => BigInt("0x" + hashToId(hashLe))

const retargetBits = (first: BlockHeader, last: BlockHeader): number => {
  let timespan = last.time - first.time
  const min = Math.floor(TARGET_TIMESPAN / 4)
  const max = TARGET_TIMESPAN * 4
  if (timespan < min) {
    timespan = min
  }
  if (timespan > max) {
    timespan = max
  }
  let next =
    (compactToTarget(first.bits) * BigInt(timespan)) / BigInt(TARGET_TIMESPAN)
  if (next > MAX_TARGET) {
    next = MAX_TARGET
  }
  return targetToCompact(next)
}

type HeaderLookup = (height: number) => BlockHeader | null

export const verifyHeader = (
  header: BlockHeader,
  height: number,
  prev: BlockHeader | null,
  lookup: HeaderLookup
): void => {
  if (hashAsInt(header.hash) > compactToTarget(header.bits)) {
    throw new Error(`insufficient proof of work at height ${height}`)
  }
  if (height === 0) {
    if (header.id !== GENESIS_HASH) {
      throw new Error(`bad genesis hash ${header.id}`)
    }
    return
  }
  if (prev === null) {
    if (height === CHECKPOINT.height) {
      if (header.id !== CHECKPOINT.hash) {
        throw new Error(
          `checkpoint mismatch: ${header.id} != ${CHECKPOINT.hash}`
        )
      }
      return
    }
    throw new Error(`missing previous header at height ${height}`)
  }
  if (!header.prevHash.equals(prev.hash)) {
    throw new Error(`prev-hash mismatch at height ${height}`)
  }
  if (height % RETARGET_INTERVAL !== 0) {
    if (header.bits !== prev.bits) {
      throw new Error(`difficulty mismatch at height ${height}`)
    }
    return
  }
  const first = lookup(height - RETARGET_INTERVAL)
  if (first === null) {
    return
  }
  const want = retargetBits(first, prev)
  if (compactToTarget(header.bits) !== compactToTarget(want)) {
    throw new Error(`difficulty mismatch at height ${height}`)
  }
}

export class HeaderChain {
  buf: Buffer
  readonly startHeight: number

  constructor(buf: Buffer, startHeight: number) {
    this.buf = buf
    this.startHeight = startHeight
  }

  get count(): number {
    return this.buf.length / HEADER_SIZE
  }

  get tipHeight(): number {
    return this.count === 0
      ? this.startHeight - 1
      : this.startHeight + this.count - 1
  }

  at(height: number): BlockHeader {
    const index = height - this.startHeight
    const offset = index * HEADER_SIZE
    if (index < 0 || offset + HEADER_SIZE > this.buf.length) {
      throw new Error(`header ${height} not in local chain`)
    }
    return parseHeader(this.buf, offset)
  }

  verifyRange(fromHeight: number, toHeight: number): void {
    if (!Number.isInteger(this.count)) {
      throw new Error("header cache is not a multiple of 80 bytes")
    }
    for (let height = fromHeight; height <= toHeight; height++) {
      const header = this.at(height)
      const prev = height > this.startHeight ? this.at(height - 1) : null
      verifyHeader(header, height, prev, (h) => {
        if (h < this.startHeight) {
          return null
        }
        return this.at(h)
      })
      if (height === CHECKPOINT.height && header.id !== CHECKPOINT.hash) {
        throw new Error(
          `checkpoint mismatch at ${height}: ${header.id} != ${CHECKPOINT.hash}`
        )
      }
    }
  }
}

export const headerAt = (
  chain: HeaderChain | Buffer,
  height: number,
  startHeight = CHECKPOINT.height
): BlockHeader => {
  if (chain instanceof HeaderChain) {
    return chain.at(height)
  }
  return new HeaderChain(chain, startHeight).at(height)
}

const headersFromRaw = (raw: Buffer, count: number): Buffer => {
  const got = Math.min(count, Math.floor(raw.length / HEADER_SIZE))
  if (got <= 0) {
    throw new Error("server returned no headers")
  }
  return raw.subarray(0, got * HEADER_SIZE)
}

export class HeaderStore {
  readonly dir: string
  readonly binPath: string
  readonly metaPath: string

  constructor(dir: string) {
    this.dir = dir
    this.binPath = path.join(dir, "headers.bin")
    this.metaPath = path.join(dir, "meta.json")
  }

  load(): HeaderChain {
    if (!fs.existsSync(this.binPath)) {
      return new HeaderChain(Buffer.alloc(0), CHECKPOINT.height)
    }
    let buf = fs.readFileSync(this.binPath)
    const first = parseHeader(buf, 0)
    if (first.id === CHECKPOINT.hash) {
      return new HeaderChain(buf, CHECKPOINT.height)
    }
    if (first.id === GENESIS_HASH) {
      const offset = CHECKPOINT.height * HEADER_SIZE
      if (buf.length < offset + HEADER_SIZE) {
        throw new Error(
          "cache looks like a genesis chain but does not reach the checkpoint"
        )
      }
      const cp = parseHeader(buf, offset)
      if (cp.id !== CHECKPOINT.hash) {
        throw new Error("genesis cache does not contain the expected checkpoint")
      }
      buf = Buffer.from(buf.subarray(offset))
      fs.writeFileSync(this.binPath, buf)
      return new HeaderChain(buf, CHECKPOINT.height)
    }
    throw new Error(
      `unexpected first header ${first.id}; delete ${this.binPath} and re-sync`
    )
  }

  append(piece: Buffer): void {
    fs.mkdirSync(this.dir, { recursive: true })
    fs.appendFileSync(this.binPath, piece)
  }

  writeMeta(chain: HeaderChain): void {
    fs.mkdirSync(this.dir, { recursive: true })
    const tip = chain.count > 0 ? chain.at(chain.tipHeight) : null
    fs.writeFileSync(
      this.metaPath,
      JSON.stringify(
        {
          startHeight: chain.startHeight,
          count: chain.count,
          checkpoint: CHECKPOINT,
          tipHash: tip?.id ?? null,
          tipTime: tip?.time ?? null,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      )
    )
  }
}

type DownloadOptions = {
  log: LogFn;
}

const downloadRange = async (
  client: ElectrumClient,
  fromHeight: number,
  toHeight: number,
  onHeaders: (piece: Buffer, startHeight: number, got: number) => void,
  { log }: DownloadOptions
): Promise<void> => {
  let height = fromHeight
  let chunkSize = 2016
  while (height <= toHeight) {
    const remaining = toHeight - height + 1
    const { raw, count, max } = await client.getHeaders(
      height,
      Math.min(chunkSize, remaining)
    )
    const piece = headersFromRaw(raw, count)
    const got = piece.length / HEADER_SIZE
    onHeaders(piece, height, got)
    height += got
    chunkSize = max || chunkSize
    if (height % (chunkSize * 10) < got || height > toHeight) {
      log(`verified ${height} / ${toHeight + 1} headers`)
    }
  }
}

export type CheckpointProof = {
  height: number;
  hash: string;
  time: number;
}

export const verifyCheckpoint = async (
  clients: ElectrumClient[],
  { log = console.error }: { log?: LogFn } = {}
): Promise<CheckpointProof> => {
  const downloader = clients[0]
  if (downloader === undefined) {
    throw new Error("no Electrum servers")
  }
  log(
    `walking headers from genesis to checkpoint ${CHECKPOINT.height} via ${downloader.label()}`
  )
  log("(this downloads ~70MB once and does not store it)")

  const recent = new Map<number, BlockHeader>()
  const state: { prev: BlockHeader | null; seen: number } = {
    prev: null,
    seen: -1,
  }

  await downloadRange(
    downloader,
    0,
    CHECKPOINT.height,
    (piece, start, got) => {
      for (let i = 0; i < got; i++) {
        const height = start + i
        const header = parseHeader(piece, i * HEADER_SIZE)
        verifyHeader(header, height, state.prev, (h) => recent.get(h) ?? null)
        recent.set(height, header)
        recent.delete(height - RETARGET_INTERVAL - 1)
        state.prev = header
        state.seen = height
      }
    },
    { log }
  )

  const checkpointHeader = state.prev
  if (checkpointHeader === null || state.seen !== CHECKPOINT.height) {
    throw new Error(`stopped at ${state.seen}, expected ${CHECKPOINT.height}`)
  }
  if (checkpointHeader.id !== CHECKPOINT.hash) {
    throw new Error(
      `checkpoint hash mismatch: got ${checkpointHeader.id}, expected ${CHECKPOINT.hash}`
    )
  }

  for (let i = 1; i < clients.length; i++) {
    const peer = clients[i]
    if (peer === undefined) {
      continue
    }
    try {
      const { raw } = await peer.getHeaders(CHECKPOINT.height, 1)
      const remote = parseHeader(raw, 0)
      if (remote.id !== CHECKPOINT.hash) {
        throw new Error(`${peer.label()} has ${remote.id}`)
      }
      log(`cross-check OK ${peer.label()} @ ${CHECKPOINT.height}`)
    } catch (err) {
      log(`cross-check ${peer.label()}: ${errorMessage(err)}`)
      throw err
    }
  }

  return {
    height: CHECKPOINT.height,
    hash: checkpointHeader.id,
    time: checkpointHeader.time,
  }
}

const QUORUM = 3
const RECENT_SECONDS = 24 * 60 * 60

type TipProbe = {
  client: ElectrumClient;
  height: number;
  tipHeader: BlockHeader;
}

type HeaderQuorum = {
  height: number;
  header: BlockHeader;
  downloader: TipProbe;
  matches: number;
}

const headerIsRecent = (header: BlockHeader, nowSec: number): boolean =>
  header.time >= nowSec - RECENT_SECONDS

/** True when the cached tip was mined within the last 24 hours. */
export const headerCacheIsFresh = (
  chain: HeaderChain,
  nowSec = Math.floor(Date.now() / 1000)
): boolean => {
  if (chain.count === 0) {
    return false
  }
  return headerIsRecent(chain.at(chain.tipHeight), nowSec)
}

const findRecentQuorum = async (
  { timeoutMs, log }: { timeoutMs: number; log: LogFn }
): Promise<HeaderQuorum> => {
  const freshTips: TipProbe[] = []
  const clients: ElectrumClient[] = []
  const quorum = await new Promise<HeaderQuorum | null>((resolve, reject) => {
    let open = DEFAULT_SERVERS.length
    let chain: Promise<void> = Promise.resolve()
    let finished = false
    const finish = (value: HeaderQuorum | null) => {
      if (finished) {
        return
      }
      finished = true
      resolve(value)
    }
    const agree = async (fresh: TipProbe[]): Promise<HeaderQuorum | null> => {
      const nowSec = Math.floor(Date.now() / 1000)
      const ranked = [...fresh].sort((a, b) => a.height - b.height)
      const anchor = ranked[ranked.length - QUORUM]
      if (anchor === undefined) {
        return null
      }
      const height = anchor.height
      const reachable = fresh.filter((probe) => probe.height >= height)
      const groups = new Map<string, { header: BlockHeader; members: TipProbe[] }>()
      await Promise.all(reachable.map(async (probe) => {
        try {
          const { raw } = await probe.client.getHeaders(height, 1)
          const header = parseHeader(raw, 0)
          if (!headerIsRecent(header, nowSec)) {
            return
          }
          const group = groups.get(header.id) ?? { header, members: [] }
          group.members.push(probe)
          groups.set(header.id, group)
        } catch (err) {
          if (!probe.client.isClosed()) {
            log(`header ${height} failed ${probe.client.label()}: ${errorMessage(err)}`)
          }
        }
      }))
      let best: { header: BlockHeader; members: TipProbe[] } | null = null
      for (const group of groups.values()) {
        if (group.members.length < QUORUM) {
          continue
        }
        if (best === null || group.members.length > best.members.length) {
          best = group
        }
      }
      if (best === null) {
        return null
      }
      const downloader = best.members.reduce((chosen, probe) =>
        probe.height > chosen.height ? probe : chosen
      )
      return {
        height,
        header: best.header,
        downloader,
        matches: best.members.length,
      }
    }
    const enqueue = () => {
      chain = chain.then(async () => {
        if (finished) {
          return
        }
        const nowSec = Math.floor(Date.now() / 1000)
        const fresh = freshTips.filter((probe) => headerIsRecent(probe.tipHeader, nowSec))
        if (fresh.length >= QUORUM) {
          const found = await agree(fresh)
          if (found) {
            const keep = new Set([found.downloader.client])
            for (const client of clients) {
              if (!keep.has(client)) {
                client.close()
              }
            }
            log(
              `${found.matches} servers agree on block ${found.height} (${found.header.id}) at ${new Date(found.header.time * 1000).toISOString()}`
            )
            finish(found)
            return
          }
        }
        if (open === 0) {
          finish(null)
        }
      }).catch((err: unknown) => {
        if (!finished) {
          finished = true
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    }
    for (const server of DEFAULT_SERVERS) {
      const client = new ElectrumClient({ ...server, timeoutMs })
      clients.push(client)
      void (async () => {
        try {
          await client.connect()
          await client.handshake()
          if (finished || client.isClosed()) {
            client.close()
            return
          }
          const tip = await client.getTip()
          if (finished || client.isClosed()) {
            client.close()
            return
          }
          const tipHeader = parseHeader(Buffer.from(tip.hex, "hex"), 0)
          log(`tip ${client.label()} height=${tip.height}`)
          freshTips.push({ client, height: tip.height, tipHeader })
        } catch (err) {
          if (!client.isClosed()) {
            log(`tip failed ${client.label()}: ${errorMessage(err)}`)
            client.close()
          }
        } finally {
          open--
          enqueue()
        }
      })()
    }
  })
  if (quorum === null) {
    for (const client of clients) {
      client.close()
    }
    throw new Error(
      `need ${QUORUM} Electrum servers to agree on a header from the last 24 hours`
    )
  }
  return quorum
}

export const syncHeaders = async (
  store: HeaderStore,
  { log = console.error, timeoutMs = 120_000 }: { log?: LogFn; timeoutMs?: number } = {}
): Promise<HeaderChain> => {
  const quorum = await findRecentQuorum({ timeoutMs, log })
  const downloader = quorum.downloader.client
  const targetHeight = quorum.downloader.height
  if (targetHeight < CHECKPOINT.height) {
    downloader.close()
    throw new Error("server tip is below the checkpoint")
  }

  try {
    let chain = store.load()
    if (chain.count > 0) {
      log(`cache has ${chain.count} headers from ${chain.startHeight}`)
      chain.verifyRange(chain.tipHeight, chain.tipHeight)
    }

    let have = chain.tipHeight + 1
    if (have < CHECKPOINT.height) {
      have = CHECKPOINT.height
    }
    if (have > targetHeight + 1) {
      const keep = (targetHeight - chain.startHeight + 1) * HEADER_SIZE
      chain = new HeaderChain(
        Buffer.from(chain.buf.subarray(0, keep)),
        chain.startHeight
      )
      fs.writeFileSync(store.binPath, chain.buf)
      have = targetHeight + 1
    }

    log(`downloading headers ${have}..${targetHeight} from ${downloader.label()}`)

    let buf = chain.buf
    let len = chain.buf.length
    const view = (): HeaderChain =>
      new HeaderChain(buf.subarray(0, len), CHECKPOINT.height)
    const grow = (piece: Buffer): void => {
      if (len + piece.length > buf.length) {
        const n = Buffer.allocUnsafe(
          Math.max(buf.length * 2, len + piece.length, 1024 * 1024)
        )
        buf.copy(n, 0, 0, len)
        buf = n
      }
      piece.copy(buf, len)
      len += piece.length
    }

    if (have <= targetHeight) {
      await downloadRange(
        downloader,
        have,
        targetHeight,
        (piece, start, got) => {
          grow(piece)
          view().verifyRange(start, start + got - 1)
          store.append(piece)
        },
        { log }
      )
    }

    chain = new HeaderChain(Buffer.from(view().buf), CHECKPOINT.height)
    store.writeMeta(chain)

    const agreed = chain.at(quorum.height)
    if (agreed.id !== quorum.header.id) {
      throw new Error(
        `header at ${quorum.height} is ${agreed.id}, but the servers agreed on ${quorum.header.id}`
      )
    }
    return chain
  } finally {
    downloader.close()
  }
}
