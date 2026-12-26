import { existsSync } from 'fs'
import { readFile, rename, rm, writeFile } from 'fs/promises'
import { Socket } from 'net'
import { sdk } from './sdk'
import { electrumPort } from './utils'

// Bitcoin's REST interface on its bridge-only `rpc-local` binding (Knots publishes it from
// #knots:29.5.1:14). It needs no credentials and never leaves the box, so the package can ask the
// node for its height and block hashes without the RPC cookie.

/** One REST call, or a rejection: a node that is starting or an error page never reads as an answer. */
export async function rest<T>(address: string, path: string): Promise<T> {
  const res = await fetch(`http://${address}/rest/${path}`, {
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
  return (await res.json()) as T
}

/** The node's validated height. */
export async function nodeHeight(address: string): Promise<number> {
  const { blocks } = await rest<{ blocks?: unknown }>(address, 'chaininfo.json')
  if (typeof blocks !== 'number' || !Number.isInteger(blocks) || blocks < 0)
    throw new Error('not a height')
  return blocks
}

const blockHash = /^[0-9a-f]{64}$/

/** The node's block hash at a height. */
export async function nodeHashAt(
  address: string,
  height: number,
): Promise<string> {
  const { blockhash } = await rest<{ blockhash?: unknown }>(
    address,
    `blockhashbyheight/${String(height)}.json`,
  )
  if (typeof blockhash !== 'string' || !blockHash.test(blockhash))
    throw new Error('not a block hash')
  return blockhash
}

/** The height Fulcrum serves, from its own Electrum port: `blockchain.headers.subscribe`. */
export function fulcrumHeight(timeoutMs = 10_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new Socket()
    let buf = ''
    let settled = false
    const done = (err: Error | null, height?: number) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (err) reject(err)
      else resolve(height!)
    }
    socket.setTimeout(timeoutMs, () => done(new Error('timeout')))
    socket.on('error', (e) => done(e))
    // Fulcrum closing the connection without a reply (shutting down, or over its client limit).
    socket.on('close', () => done(new Error('closed without a reply')))
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try {
        const reply = JSON.parse(buf.slice(0, nl)) as {
          result?: { height?: unknown }
        }
        const h = reply.result?.height
        if (typeof h !== 'number' || !Number.isInteger(h))
          return done(new Error('no height'))
        done(null, h)
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)))
      }
    })
    socket.connect(electrumPort, '127.0.0.1', () => {
      socket.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'blockchain.headers.subscribe',
          params: [],
        }) + '\n',
      )
    })
  })
}

// ---- Chain guard ----
// Ported from Paul Lamb's Fulcrum Pruned package (paulscode/fulcrum-pruned 9b91f00, ac32988),
// reduced to this package's single index and reading the node over REST.

/**
 * The first block after the SHA256/BLAKE2b split on mainnet. The two chains share every block
 * below it, and differ at it.
 */
export const splitHeight = 961640

/** What the index was built on. Each field is recorded only once the index itself proves it. */
type ChainRecord = { genesis?: string; hashAtSplit?: string }

const chainRecordPath = sdk.volumes.main.subpath('chain.json')
const indexPath = sdk.volumes.main.subpath('fulc2_db')

async function readRecord(): Promise<ChainRecord> {
  try {
    const parsed = JSON.parse(await readFile(chainRecordPath, 'utf8'))
    const record: ChainRecord = {}
    if (blockHash.test(parsed?.genesis)) record.genesis = parsed.genesis
    if (blockHash.test(parsed?.hashAtSplit))
      record.hashAtSplit = parsed.hashAtSplit
    return record
  } catch {
    return {}
  }
}

async function writeRecord(record: ChainRecord) {
  await writeFile(`${chainRecordPath}.tmp`, JSON.stringify(record) + '\n')
  await rename(`${chainRecordPath}.tmp`, chainRecordPath)
}

/** Forgets the chain record, for when the index is deleted. */
export const forgetChain = () => rm(chainRecordPath, { force: true })

/** Waits `ms`, or less if `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), {
      once: true,
    })
  })

/**
 * Is the index still on the node's chain? Run before each Fulcrum start.
 *
 * The `bitcoind` id is shared by SHA256 and BLAKE2b packages, so the node behind it can change
 * chain under an existing index, or move to another network. Fulcrum cannot follow either: a
 * different network fails its genesis check, and the two mainnet chains differ from block 961640,
 * far past its undo depth, so both end in a fatal exit on every start.
 *
 * Judges only what the record proves: a different genesis, or a different block at 961640 once the
 * node has one. An index with no record, or still below the split, is valid on both chains. Returns
 * what differs, or null. Waits up to five minutes for the node, giving way to a stop; if it never
 * answers, nothing is decided and the check runs again on the next start.
 */
export async function guardChain(
  address: string,
  signal: AbortSignal,
): Promise<string | null> {
  const record = await readRecord()
  if (!record.genesis && !record.hashAtSplit) return null
  // A record without an index (deleted by hand) describes nothing.
  if (!existsSync(indexPath)) {
    await forgetChain()
    return null
  }
  const deadline = Date.now() + 300_000
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const genesis = await nodeHashAt(address, 0)
      if (record.genesis && record.genesis !== genesis)
        return `genesis ${record.genesis}, node ${genesis}`
      if (record.hashAtSplit && (await nodeHeight(address)) >= splitHeight) {
        const atSplit = await nodeHashAt(address, splitHeight)
        if (atSplit !== record.hashAtSplit)
          return `block ${String(splitHeight)} ${record.hashAtSplit}, node ${atSplit}`
      }
      return null
    } catch {
      await pause(5_000, signal)
    }
  }
  if (!signal.aborted)
    console.warn(
      'Could not reach Bitcoin to check which chain the index is on; checking again on the next start.',
    )
  return null
}

/**
 * Records what the index was built on, once Fulcrum has proved it: `indexedHeight` is a height it
 * has just indexed, or caught up to, from this node. The genesis as soon as it indexes at all (it
 * exits on a genesis mismatch); the hash at 961640 once the index has passed that block. Best
 * effort: a failure is tried again at the next progress line.
 */
export async function stampChain(
  address: string,
  indexedHeight: number,
): Promise<void> {
  const record = await readRecord()
  const wantSplit = indexedHeight >= splitHeight && !record.hashAtSplit
  if (record.genesis && !wantSplit) return
  try {
    if (!record.genesis) record.genesis = await nodeHashAt(address, 0)
    if (wantSplit) record.hashAtSplit = await nodeHashAt(address, splitHeight)
    await writeRecord(record)
  } catch {
    // tried again at the next progress line
  }
}
