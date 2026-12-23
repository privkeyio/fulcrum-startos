import { Socket } from 'net'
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
    const done = (err: Error | null, height?: number) => {
      socket.destroy()
      if (err) reject(err)
      else resolve(height!)
    }
    socket.setTimeout(timeoutMs, () => done(new Error('timeout')))
    socket.on('error', (e) => done(e))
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
