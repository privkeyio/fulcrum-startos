import { FileHelper, z } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

export const shape = z.looseObject({
  syncNotified: z.boolean().catch(false),
  // Whether the one-time lowering of the legacy 2048 db_mem has run (see versions/current.ts).
  legacyDbMemChecked: z.boolean().catch(false),
})

export const storeJson = FileHelper.json(
  {
    base: sdk.volumes.main,
    subpath: '/store.json',
  },
  shape,
)
