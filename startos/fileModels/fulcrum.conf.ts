import { FileHelper, z } from '@start9labs/start-sdk'
import { totalmem } from 'os'
import { sdk } from '../sdk'
import { rpcCookieName } from 'bitcoin-core-startos/startos/utils'

export const bitcoindMountpoint = '/mnt/bitcoind'
const bitcoindCookie = `${bitcoindMountpoint}/${rpcCookieName}`

// The post-sync reduction only reclaims db_mem while it still equals this, so a
// value the user chose in Configure stays theirs.
export const defaultDbMem = () =>
  Math.min(Math.floor((totalmem() * 0.25) / (1024 * 1024)), 2048)

export const syncedDbMem = () => Math.min(512, defaultDbMem())

// The union's transform output is not revalidated, so without the pipe
// Number('abc') succeeds as NaN and is written back into the file.
const iniNumber = z
  .union([z.string().transform(Number), z.number()])
  .pipe(z.number())
  .optional()
  .catch(undefined)

// ini values come back as strings; Fulcrum reads true/false.
const iniBool = z
  .union([
    z.boolean(),
    z.enum(['true', 'false']).transform((v) => v === 'true'),
  ])
  .optional()
  .catch(undefined)

export const shape = z.looseObject({
  datadir: z.literal('/data').catch('/data'),
  bitcoind: z.string().optional().catch(undefined),
  rpcuser: z.literal('').catch(''),
  rpcpassword: z.literal('').catch(''),
  rpccookie: z.literal(bitcoindCookie).catch(bitcoindCookie),
  // One line per family: Fulcrum binds IPv6 IPv6-only, and reads ini's quoted `[::]` literally.
  tcp: z
    .tuple([z.literal('0.0.0.0:50001'), z.literal(':::50001')])
    .catch(['0.0.0.0:50001', ':::50001']),
  peering: z.literal(false).catch(false),
  announce: z.literal(false).catch(false),
  // 10.0.3.1 is the host's bridge address, the source of every connection from the box, another service or Tor.
  subnets_to_exclude_from_per_ip_limits: z
    .literal('127.0.0.1/32, ::1/128, 10.0.3.1/32')
    .catch('127.0.0.1/32, ::1/128, 10.0.3.1/32'),
  bitcoind_timeout: iniNumber,
  bitcoind_clients: iniNumber,
  worker_threads: iniNumber,
  db_mem: iniNumber,
  db_max_open_files: iniNumber,
  max_history: iniNumber,
  max_clients_per_ip: iniNumber,
  max_subs_per_ip: iniNumber,
  max_subs: iniNumber,
  history_lookup_threads: iniNumber,
  polltime: iniNumber,
  // On unless the user turns it off: Fulcrum's own default logs client IPs, addresses and txids.
  anon_logs: iniBool,
  banner: z.literal('/data/banner.txt').catch('/data/banner.txt'),
})

export const fulcrumConf = FileHelper.ini(
  {
    base: sdk.volumes.main,
    subpath: 'fulcrum.conf',
  },
  shape,
  { bracketedArray: false },
)
