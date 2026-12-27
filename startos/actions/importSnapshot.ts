import { mkdir, rm, writeFile } from 'fs/promises'
import { i18n } from '../i18n'
import { sdk } from '../sdk'
import { importUnderWay, snapshot } from '../snapshot'
import { serviceRunning } from './restart'

const { InputSpec, Value } = sdk

const inputSpec = InputSpec.of({
  source: Value.text({
    name: i18n('Snapshot source'),
    description: i18n(
      'A magnet link, the https URL of a .torrent, or the https URL of the archive',
    ),
    required: true,
    default: null,
    placeholder: 'magnet:?xt=urn:btih:…',
    inputmode: 'url',
    patterns: [
      {
        regex: '^(magnet:\\?\\S*xt=urn:btih:\\S+|https://\\S+)$',
        description: i18n('Must be a magnet link or an https URL'),
      },
    ],
  }),
  sha256: Value.text({
    name: i18n('SHA-256 of the archive'),
    description: i18n(
      "64 hexadecimal characters, from the publisher's signed checksum list",
    ),
    required: true,
    default: null,
    patterns: [
      {
        regex: '^[0-9a-fA-F]{64}$',
        description: i18n('Must be 64 hexadecimal characters'),
      },
    ],
  }),
})

export const importSnapshot = sdk.Action.withInput(
  'import-snapshot',

  async () => ({
    name: i18n('Import Index Snapshot'),
    description: i18n(
      'Replace the address index with a ready-made one instead of building it from Bitcoin, which can take days. The snapshot (a .tar.zst, .tar.gz or .tar archive, over BitTorrent or https) is downloaded, checked against the SHA-256 you give and unpacked while Fulcrum keeps serving from its current index; once Bitcoin is synced, Fulcrum restarts on the new index and syncs only the blocks since it. Nothing is imported by default and there is no built-in source.',
    ),
    warning: i18n(
      "Fulcrum does not re-verify an imported index: a tampered one could show wrong balances and history to every wallet using this server. Only import a snapshot from a publisher you trust, and take its SHA-256 from a signed source. Over BitTorrent, every peer and tracker the snapshot comes from sees this server's IP address. Fulcrum keeps serving during the download, but is offline from the switch to the new index until it has synced the blocks since the snapshot. You need free disk space for the archive and the unpacked index at the same time, and the import stops if less than 10 GB would be left. The current index is set aside and deleted only once Fulcrum has indexed a block from the new one; Cancel Snapshot Import stops it and deletes its files.",
    ),
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),

  inputSpec,

  async () => ({}),

  async ({ effects, input }) => {
    const title = i18n('Import Index Snapshot')
    // One import at a time: a second request would replace the first's files under it.
    if (importUnderWay())
      return {
        version: '1',
        title,
        message: i18n(
          'An import is already under way. Cancel it with Cancel Snapshot Import before starting another.',
        ),
        result: null,
      }

    await mkdir(snapshot.dir, { recursive: true })
    await rm(snapshot.cancel, { force: true })
    await writeFile(snapshot.source, input.source.trim())
    await writeFile(snapshot.sha256, input.sha256.trim().toLowerCase())
    // Last, so a half-written request is never picked up.
    await writeFile(snapshot.request, '')

    return {
      version: '1',
      title,
      message: (await serviceRunning(effects))
        ? i18n(
            'The snapshot downloads while Fulcrum keeps serving. Sync Progress shows the download, which can take hours; Fulcrum restarts on the new index once it is unpacked and Bitcoin is synced.',
          )
        : i18n(
            'Fulcrum is stopped: the snapshot downloads once it is started. Sync Progress shows the download, which can take hours.',
          ),
      result: null,
    }
  },
)
