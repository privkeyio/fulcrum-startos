import { sdk } from './sdk'

export const { createBackup, restoreInit } = sdk.setupBackups(async () =>
  sdk.Backups.ofVolumes('main').setOptions({
    // snapshot-import holds a pending import, its partial download and its staged index: a
    // restore must not start it again by itself. fulc2_db.previous is an index set aside during
    // an import, and index-trash what is waiting to be deleted.
    exclude: [
      '/fulc2_db',
      '/fulc2_db.mainnet',
      '/latch',
      '/snapshot-import',
      '/fulc2_db.previous',
      '/index-trash',
      '*.unparseable-*',
    ],
  }),
)
