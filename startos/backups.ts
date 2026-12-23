import { sdk } from './sdk'

export const { createBackup, restoreInit } = sdk.setupBackups(async () =>
  sdk.Backups.ofVolumes('main').setOptions({
    // snapshot-import holds a pending import and its partial download: a restore must not start
    // it again by itself. The .previous entries are an index set aside during an import.
    exclude: [
      '/fulc2_db',
      '/fulc2_db.mainnet',
      '/latch',
      '/snapshot-import',
      '/fulc2_db.previous',
      '/latch.previous',
      '*.unparseable-*',
    ],
  }),
)
