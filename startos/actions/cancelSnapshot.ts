import { writeFile } from 'fs/promises'
import { i18n } from '../i18n'
import { sdk } from '../sdk'
import {
  cancelImport,
  importCancel,
  importDir,
  importInProgress,
} from '../snapshot'
import { restartForAction } from './restart'
import { existsSync } from 'fs'

export const cancelSnapshot = sdk.Action.withoutInput(
  'cancel-snapshot-import',

  async () => ({
    name: i18n('Cancel Snapshot Import'),
    description: i18n(
      'Stop a snapshot import and delete what it downloaded or unpacked. If the new index is already in place but Fulcrum has not indexed a block from it yet, the previous index is put back.',
    ),
    warning: null,
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),

  async ({ effects }) => {
    if (!importInProgress())
      return {
        version: '1',
        title: i18n('Cancel Snapshot Import'),
        message: i18n('There is no snapshot import to cancel.'),
        result: null,
      }

    // While Fulcrum runs, the download or the new index is in use: main cancels on the restart.
    if (existsSync(importDir)) await writeFile(importCancel, '')
    if (await restartForAction(effects))
      return {
        version: '1',
        title: i18n('Cancel Snapshot Import'),
        message: i18n('Fulcrum is restarting to cancel the snapshot import.'),
        result: null,
      }

    await cancelImport()
    return {
      version: '1',
      title: i18n('Cancel Snapshot Import'),
      message: i18n('The snapshot import was cancelled and its files deleted.'),
      result: null,
    }
  },
)
