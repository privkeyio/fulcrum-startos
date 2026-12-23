import { sdk } from '../sdk'
import { cancelSnapshot } from './cancelSnapshot'
import { configure } from './configure'
import { importSnapshot } from './importSnapshot'
import { reindex } from './reindex'

export const actions = sdk.Actions.of()
  .addAction(configure)
  .addAction(reindex)
  .addAction(importSnapshot)
  .addAction(cancelSnapshot)
