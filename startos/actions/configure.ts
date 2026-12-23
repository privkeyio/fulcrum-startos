import { utils } from '@start9labs/start-sdk'
import { rm } from 'fs/promises'
import { sdk } from '../sdk'
import { i18n } from '../i18n'
import { defaultDbMem, fulcrumConf } from '../fileModels/fulcrum.conf'
import { bannerTxt } from '../fileModels/banner.txt'

const { InputSpec, Value } = sdk

const inputSpec = InputSpec.of({
  banner: Value.textarea({
    name: i18n('Server Banner'),
    description: i18n(
      'Custom banner text displayed to connecting Electrum clients. Leave empty to use the Fulcrum default banner.',
    ),
    required: false,
    default: null,
    placeholder: i18n(
      'ASCII art welcome! Variables like $SERVER_VERSION are supported.',
    ),
    maxLength: 2000,
  }),
  anon_logs: Value.toggle({
    name: i18n('Anonymize Logs'),
    description: i18n(
      "Keep client IP addresses, Bitcoin addresses and transaction IDs out of Fulcrum's logs. On by default; turn it off only while debugging a client.",
    ),
    default: true,
  }),
  bitcoind_timeout: Value.number({
    name: i18n('Bitcoin RPC Timeout (seconds)'),
    description: i18n(
      'Raise this if the logs show "bitcoind request timed out", which can happen while Bitcoin is still syncing or under heavy load.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 30,
    footnote: `${i18n('Default')}: 30`,
  }),
  bitcoind_clients: Value.number({
    name: i18n('Bitcoin RPC Clients'),
    description: i18n(
      'More clients can speed up the index build, but only if Bitcoin accepts as many concurrent RPC requests (its rpcthreads setting). Keep it at or below the number of CPU cores.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 1,
    footnote: `${i18n('Default')}: 3`,
  }),
  worker_threads: Value.number({
    name: i18n('Worker Threads (0 for auto)'),
    description: i18n(
      '0 uses every CPU core, which keeps Fulcrum most responsive. Set a number to cap how much of the CPU Fulcrum can take.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 0,
    footnote: `${i18n('Default')}: 0 (auto)`,
  }),
  db_mem: Value.number({
    name: i18n('Database Memory (MB)'),
    description: i18n(
      'Upper bound on memory used by the RocksDB cache. Set at install for the index build and lowered automatically once the index is complete. Raise it for faster queries at the cost of RAM.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 50,
    footnote: `${i18n('Default')}: ${defaultDbMem()} MiB`,
  }),
  db_max_open_files: Value.number({
    name: i18n('Database Max Open Files'),
    description: i18n(
      'Raise this if Fulcrum logs complaints about too many open files.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 20,
    footnote: `${i18n('Default')}: 1000`,
  }),
  max_history: Value.number({
    name: i18n('Max Address History'),
    description: i18n(
      'Largest number of transactions Fulcrum will report for a single address. An address busier than this returns an empty or partial history, balance and coin list rather than an error, so a wallet holding one shows the funds as missing. Raise this if an address you use has a very long history; the limit exists to bound the memory and time a single request can cost.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 1000,
    max: 25_000_000,
  }),
  max_clients_per_ip: Value.number({
    name: i18n('Max Clients per IP'),
    description: i18n(
      'Simultaneous connections allowed from one IP address; 0 removes the limit. Connections from Tor, from other services on this server and from the server itself are exempt.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 0,
    footnote: `${i18n('Default')}: 12`,
  }),
  max_subs_per_ip: Value.number({
    name: i18n('Max Subscriptions per IP'),
    description: i18n(
      'Address and header subscriptions one IP address may hold at once. A server open to the public may want it lower; a wallet with very many addresses may need it higher.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 500,
    max: 1_073_741_823,
    footnote: `${i18n('Default')}: 75000`,
  }),
  max_subs: Value.number({
    name: i18n('Max Subscriptions (all clients)'),
    description: i18n(
      'Address and header subscriptions all clients together may hold, which bounds the memory they can take.',
    ),
    required: false,
    default: null,
    integer: true,
    min: 5000,
    max: 2_147_483_647,
    footnote: `${i18n('Default')}: 10000000`,
  }),
  history_lookup_threads: Value.number({
    name: i18n('History Lookup Threads'),
    description: i18n(
      "Threads that read an address's history from the database. More can help wallets with long histories on a fast drive.",
    ),
    required: false,
    default: null,
    integer: true,
    min: 1,
    max: 64,
    footnote: `${i18n('Default')}: 8`,
  }),
  polltime: Value.number({
    name: i18n('Bitcoin Poll Interval (seconds)'),
    description: i18n(
      'How often Fulcrum asks Bitcoin for a new block when no ZMQ notification arrives.',
    ),
    required: false,
    default: null,
    integer: false,
    min: 0.5,
    max: 30,
    footnote: `${i18n('Default')}: 2`,
  }),
})

export const configure = sdk.Action.withInput(
  'configure',
  async () => ({
    name: i18n('Configure'),
    description: i18n('Configure Fulcrum banner and performance settings.'),
    warning: null,
    allowedStatuses: 'any',
    group: i18n('Configuration'),
    visibility: 'enabled',
  }),
  inputSpec,
  // Only the keys this spec declares. Spreading the whole config prefilled the
  // banner field with `fulcrum.conf`'s own `banner` key — the path to
  // `banner.txt` rather than its contents — which any subsequent save then
  // wrote into `banner.txt` and served to connecting clients.
  async () => {
    const conf = await fulcrumConf.read().once()
    return {
      banner: (await bannerTxt.read().once()) || undefined,
      anon_logs: conf?.anon_logs ?? true,
      bitcoind_timeout: conf?.bitcoind_timeout,
      bitcoind_clients: conf?.bitcoind_clients,
      worker_threads: conf?.worker_threads,
      db_mem: conf?.db_mem,
      db_max_open_files: conf?.db_max_open_files,
      max_history: conf?.max_history,
      max_clients_per_ip: conf?.max_clients_per_ip,
      max_subs_per_ip: conf?.max_subs_per_ip,
      max_subs: conf?.max_subs,
      history_lookup_threads: conf?.history_lookup_threads,
      polltime: conf?.polltime,
    }
  },
  async ({ effects, input }) => {
    const { banner, ...conf } = input
    // Fulcrum re-reads banner.txt on every `server.banner` call and falls back
    // to its built-in banner when the file is absent, so an empty field means
    // removing the file — writing it empty would serve an empty banner.
    if (banner) {
      await bannerTxt.write(effects, banner)
    } else {
      await rm(bannerTxt.path, { force: true })
    }
    await fulcrumConf.merge(effects, utils.nullToUndefined(conf))
  },
)
