import { writeFile } from 'fs/promises'
import { i18n } from '../i18n'
import { forgetChain } from '../node'
import { sdk } from '../sdk'
import { importInProgress, snapshot } from '../snapshot'
import { cancel, stateOf } from '../snapshotState'
import { restartForAction, serviceRunning } from './restart'

export const cancelSnapshot = sdk.Action.withoutInput(
  'cancel-snapshot-import',

  async () => ({
    name: i18n('Cancel Snapshot Import'),
    description: i18n(
      'Stop a snapshot import and delete what it downloaded or unpacked. If the new index is already in place but Fulcrum has not indexed a block from it yet, the previous index is put back; on a new install with no previous index, the imported one is deleted and Fulcrum builds its index from Bitcoin.',
    ),
    warning: null,
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),

  async ({ effects }) => {
    const title = i18n('Cancel Snapshot Import')
    if (!importInProgress())
      return {
        version: '1',
        title,
        message: i18n('There is no snapshot import to cancel.'),
        result: null,
      }

    if (await serviceRunning(effects)) {
      // Before the swap, the importer stops the download or the unpack and deletes its files
      // while Fulcrum keeps serving. After it, the new index is in use: main cancels on restart.
      await writeFile(snapshot.cancel, '')
      if (stateOf(snapshot) !== 'trial')
        return {
          version: '1',
          title,
          message: i18n(
            'The snapshot import is stopping and its files are being deleted.',
          ),
          result: null,
        }
      await restartForAction(effects)
      return {
        version: '1',
        title,
        message: i18n('Fulcrum is restarting to cancel the snapshot import.'),
        result: null,
      }
    }

    const done = await cancel(snapshot)
    if (done !== 'dropped') await forgetChain()
    return {
      version: '1',
      title,
      message:
        done === 'rolled-back'
          ? i18n(
              'The snapshot import was cancelled and the previous index put back.',
            )
          : done === 'discarded'
            ? i18n(
                'The snapshot import was cancelled and the imported index deleted. Fulcrum builds its index from Bitcoin.',
              )
            : i18n('The snapshot import was cancelled and its files deleted.'),
      result: null,
    }
  },
)
