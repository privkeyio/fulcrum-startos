import { defaultDbMem, fulcrumConf } from '../fileModels/fulcrum.conf'
import { storeJson } from '../fileModels/store.json'
import { sdk } from '../sdk'
import { resetSyncState } from '../utils'

export const seedFiles = sdk.setupOnInit(async (effects, kind) => {
  await fulcrumConf.merge(
    effects,
    kind === 'install' ? { db_mem: defaultDbMem() } : {},
  )
  // Anonymous logs unless the user chose otherwise, on new installs and existing ones alike.
  if ((await fulcrumConf.read((c) => c.anon_logs).once()) === undefined) {
    await fulcrumConf.merge(effects, { anon_logs: true })
  }
  // A new install has no legacy 2048 to lower, so a 2048 set later is the user's.
  await storeJson.merge(
    effects,
    kind === 'install' ? { legacyDbMemChecked: true } : {},
  )
  if (kind === 'restore') await resetSyncState(effects)
})
