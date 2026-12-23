export const DEFAULT_LANG = 'en_US'

const dict = {
  // main.ts
  'Starting Fulcrum': 0,
  'Electrum (SSL)': 1,
  'The Electrum interface is ready': 2,
  'The Electrum interface is not ready': 3,
  'Electrum interface not ready while syncing...': 4,
  'Converting the block headers to the current format...': 38,
  'Sync Progress': 5,
  'Fulcrum is synced': 6,
  'Unknown status': 7,
  'Sync Complete': 27,
  'Fulcrum has finished building its address index. The Electrum server is ready.': 28,
  'Fulcrum has finished building its address index. It is restarting once to apply a lower database memory setting, after which the Electrum server is ready.': 29,
  'Waiting for Bitcoin to provide historical blocks': 37,
  // interfaces.ts
  'The main interface for accessing Fulcrum via Electrum protocol through SSL': 8,
  // actions/configure.ts
  Configure: 9,
  'Configure Fulcrum banner and performance settings.': 10,
  'Server Banner': 11,
  'Custom banner text displayed to connecting Electrum clients. Leave empty to use the Fulcrum default banner.': 12,
  'ASCII art welcome! Variables like $SERVER_VERSION are supported.': 13,
  'Bitcoin RPC Timeout (seconds)': 14,
  'Raise this if the logs show "bitcoind request timed out", which can happen while Bitcoin is still syncing or under heavy load.': 15,
  'Bitcoin RPC Clients': 16,
  'More clients can speed up the index build, but only if Bitcoin accepts as many concurrent RPC requests (its rpcthreads setting). Keep it at or below the number of CPU cores.': 17,
  'Worker Threads (0 for auto)': 18,
  '0 uses every CPU core, which keeps Fulcrum most responsive. Set a number to cap how much of the CPU Fulcrum can take.': 19,
  'Database Memory (MB)': 20,
  'Upper bound on memory used by the RocksDB cache. Set at install for the index build and lowered automatically once the index is complete. Raise it for faster queries at the cost of RAM.': 21,
  'Database Max Open Files': 22,
  'Raise this if Fulcrum logs complaints about too many open files.': 23,
  'Max Address History': 30,
  'Largest number of transactions Fulcrum will report for a single address. An address busier than this returns an empty or partial history, balance and coin list rather than an error, so a wallet holding one shows the funds as missing. Raise this if an address you use has a very long history; the limit exists to bound the memory and time a single request can cost.': 31,
  Configuration: 24,
  // dependencies.ts
  'Pruning must be disabled, txindex and ZMQ must be enabled for Fulcrum to function properly.': 25,
  Default: 26,
  // actions/reindex.ts
  Reindex: 32,
  'Delete the address index and rebuild it from Bitcoin. Use this only if the index is corrupted: Fulcrum keeps crashing and its logs report a corrupted database, either a "Corruption" error or a message to delete the datadir and resync. If Bitcoin is still syncing, or a restart has not been tried, do that first.': 33,
  'Fulcrum and every service that uses it are unavailable for as long as the first index build took, which can be several days. If the logs show input/output errors, check your drive first: a rebuild on a failing drive fails the same way.': 34,
  'Fulcrum is restarting. It deletes its index and rebuilds it from Bitcoin, which can take several days.': 35,
  'Fulcrum deletes its index and rebuilds it from Bitcoin the next time it starts.': 36,
  'Anonymize Logs': 39,
  "Keep client IP addresses, Bitcoin addresses and transaction IDs out of Fulcrum's logs. On by default; turn it off only while debugging a client.": 40,
  'Max Clients per IP': 41,
  'Simultaneous connections allowed from one IP address; 0 removes the limit. Connections from Tor, from other services on this server and from the server itself are exempt.': 42,
  'Max Subscriptions per IP': 43,
  'Address and header subscriptions one IP address may hold at once. A server open to the public may want it lower; a wallet with very many addresses may need it higher.': 44,
  'Max Subscriptions (all clients)': 45,
  'Address and header subscriptions all clients together may hold, which bounds the memory they can take.': 46,
  'History Lookup Threads': 47,
  "Threads that read an address's history from the database. More can help wallets with long histories on a fast drive.": 48,
  'Bitcoin Poll Interval (seconds)': 49,
  'How often Fulcrum asks Bitcoin for a new block when no ZMQ notification arrives.': 50,
} as const

export type I18nKey = keyof typeof dict
export type LangDict = Record<(typeof dict)[I18nKey], string>
export default dict
