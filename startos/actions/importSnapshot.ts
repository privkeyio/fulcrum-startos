import { mkdir, writeFile } from 'fs/promises'
import { i18n } from '../i18n'
import { sdk } from '../sdk'
import {
  importDir,
  importRequest,
  importSha256,
  importSource,
} from '../snapshot'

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
      'Replace the address index with a ready-made one instead of building it from Bitcoin, which can take days. The snapshot (a .tar.zst, .tar.gz or .tar archive, over BitTorrent or https) is downloaded, checked against the SHA-256 you give, and unpacked in place of the current index; Fulcrum then syncs only the blocks since it. Nothing is imported by default and there is no built-in source.',
    ),
    warning: i18n(
      'Fulcrum does not re-verify an imported index: a tampered one could show wrong balances and history to every wallet using this server. Only import a snapshot from a publisher you trust, and take its SHA-256 from a signed source. You need free disk space for the archive and the unpacked index at the same time; the current index is deleted only once the new one is unpacked.',
    ),
    allowedStatuses: 'any',
    group: null,
    visibility: 'enabled',
  }),

  inputSpec,

  async () => ({}),

  async ({ effects, input }) => {
    await mkdir(importDir, { recursive: true })
    await writeFile(importSource, input.source.trim())
    await writeFile(importSha256, input.sha256.trim().toLowerCase())
    // Last, so a half-written request is never picked up.
    await writeFile(importRequest, '')

    let status = await sdk.getStatus(effects).once()
    for (
      let i = 0;
      i < 60 && status?.desired.main === 'running' && !status.started;
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      status = await sdk.getStatus(effects).once()
    }

    if (
      status?.desired.main === 'running' ||
      status?.desired.main === 'restarting'
    ) {
      await sdk.restart(effects)
      // A single restart requested mid-start is dropped; a second one is kept.
      if (!status.started) await sdk.restart(effects)
      return {
        version: '1',
        title: i18n('Import Index Snapshot'),
        message: i18n(
          'Fulcrum is restarting to import the snapshot. Sync Progress shows the download, which can take hours.',
        ),
        result: null,
      }
    }

    return {
      version: '1',
      title: i18n('Import Index Snapshot'),
      message: i18n(
        'Fulcrum imports the snapshot the next time it starts. Sync Progress shows the download, which can take hours.',
      ),
      result: null,
    }
  },
)
