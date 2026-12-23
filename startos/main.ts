import { existsSync } from 'fs'
import { rm, writeFile } from 'fs/promises'
import { T } from '@start9labs/start-sdk'
import { StringDecoder } from 'string_decoder'
import { sdk } from './sdk'
import { i18n } from './i18n'
import { bounded, reindexRequest, unanswered } from './utils'
import { electrumPort } from './utils'
import {
  forgetChain,
  fulcrumHeight,
  guardChain,
  nodeHeight,
  stampChain,
} from './node'
import {
  cancelImport,
  clearFailedImport,
  confirmImport,
  formatBytes,
  importCancel,
  importOutcome,
  importPending,
  importScript,
  importState,
  previousIndex,
  previousLatch,
  recoverSwap,
  rollBackImport,
} from './snapshot'
import { manifest as bitcoinManifest } from 'bitcoin-core-startos/startos/manifest'
import {
  rpcHostId,
  rpcLocalHostId,
  rpcPort,
  rpcPortLocal,
  rpcVolumeId,
} from 'bitcoin-core-startos/startos/utils'
import { storeJson } from './fileModels/store.json'
import {
  bitcoindMountpoint,
  defaultDbMem,
  fulcrumConf,
  syncedDbMem,
} from './fileModels/fulcrum.conf'

// The marker goes last, so an interrupted discard repeats on the next start. An index set aside
// by a snapshot import, and the import itself, go too: the rebuild replaces both.
async function discardIndex(effects: T.Effects) {
  for (const entry of ['fulc2_db', 'latch', 'snapshot-import']) {
    await rm(sdk.volumes.main.subpath(entry), {
      recursive: true,
      force: true,
    })
  }
  await rm(previousIndex, { recursive: true, force: true })
  await rm(previousLatch, { force: true })
  await forgetChain()
  if (
    (await fulcrumConf.read((c) => c.db_mem).once()) === syncedDbMem() &&
    syncedDbMem() < defaultDbMem()
  ) {
    await fulcrumConf.merge(
      effects,
      { db_mem: defaultDbMem() },
      { allowWriteAfterConst: true },
    )
  }
  await storeJson.merge(effects, { syncNotified: false })
}

// Index Tip turns to failure when the index stays this many blocks behind the node this long. A new
// block normally takes Fulcrum seconds; a stall (a stuck Controller, a node that stopped answering)
// is what this catches, and a restart is what clears it.
const BEHIND_BLOCKS = 3
const BEHIND_MINUTES = 10

// A <Controller> line that means Fulcrum has opened its index and is indexing from this node.
const indexing = /height: \d+, [\d.]+%|up-to-date/

export const main = sdk.setupMain(async ({ effects }) => {
  console.info(i18n('Starting Fulcrum'))

  if (existsSync(reindexRequest)) {
    await discardIndex(effects)
    await rm(reindexRequest, { force: true })
  }

  // A snapshot import swap that stopped halfway is finished or undone before anything reads the
  // index, and a cancel asked for while Fulcrum ran is carried out now that nothing uses its files.
  await recoverSwap()
  if (existsSync(importCancel)) {
    const changed = await cancelImport()
    if (changed) await forgetChain()
    await sdk.notification.create(effects, {
      level: 'info',
      title: i18n('Snapshot import cancelled'),
      message: i18n('The snapshot import was cancelled and its files deleted.'),
    })
  }

  const store = await storeJson.read().once()
  if (!store) throw new Error('No store')

  // bitcoind's RPC is reached over the LXC bridge, not the deprecated
  // `bitcoind.startos` DNS name. The bridge address only changes when
  // bitcoind's binding does, so this .const() restarts Fulcrum exactly on
  // bitcoind install/uninstall/port-change and never on bitcoind updates.
  // While bitcoind is absent the address resolves null and we omit the
  // `bitcoind` line; the .const() heals (one restart), writing the real
  // address, when bitcoind appears.
  const bitcoindRpc = await sdk.host
    .getBridgeAddress(effects, {
      packageId: 'bitcoind',
      hostId: rpcHostId,
      internalPort: rpcPort,
      ssl: false,
    })
    .const()
  await fulcrumConf.merge(effects, { bitcoind: bitcoindRpc ?? undefined })
  // Bitcoin's REST on its bridge-only binding, for the checks that compare heights and chains.
  const bitcoindRest = await sdk.host
    .getBridgeAddress(effects, {
      packageId: 'bitcoind',
      hostId: rpcLocalHostId,
      internalPort: rpcPortLocal,
      ssl: false,
    })
    .const()

  // Consted *after* the merge above so that write is already part of the
  // captured value — consting first would see its own `bitcoind` write as a
  // change. Fulcrum reads fulcrum.conf only at startup, so every later change
  // (a Configure save, the post-sync db_mem drop below) has to restart the
  // daemon to take effect, which is exactly what this const does.
  const conf = await fulcrumConf.read().const(effects)

  let lastSyncLog: string | null = null
  let missingBlockAt = 0
  // Survives the respawn, which performs the discard before Fulcrum runs again.
  let unreadableIndex = false
  // Set while the block headers are being converted, which is the one startup path that keeps the
  // Electrum port shut for a noticeable stretch without any sync progress to report yet.
  let converting = false
  // Clients can put text in the log once Fulcrum listens, and the index checks all run before that.
  let listening = false
  // Fulcrum's last FATAL line, kept across respawns and cleared only by real progress, so a crash
  // loop shows as a failure with its reason instead of "starting" forever. Ported from Paul Lamb's
  // Fulcrum Pruned package (paulscode/fulcrum-pruned ce491a7).
  let lastFatal: string | null = null
  // The message can start on a later line than the FATAL: tag, so take the first one with text.
  const noteFatal = (text: string) => {
    const at = text.indexOf('FATAL: ')
    if (at < 0) return
    const message = text
      .slice(at + 'FATAL: '.length)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '')
    if (message) lastFatal = message.slice(0, 300)
  }
  const crashLoop = () =>
    wrongChain
      ? ({
          result: 'failure',
          message: i18n(
            'The address index was built on another chain than the Bitcoin node now installed (${detail}), so Fulcrum cannot use it. Run Reindex to build a new index from this node.',
            { detail: wrongChain },
          ),
        } as const)
      : lastFatal
        ? ({
            result: 'failure',
            message: i18n(
              'Fulcrum keeps stopping: ${error} See the logs. If they report a corrupted database, run Reindex.',
              { error: lastFatal },
            ),
          } as const)
        : null
  // Set when the chain guard finds the index was built on another chain than the node's.
  let wrongChain: string | null = null
  // Since when the index has been at least BEHIND_BLOCKS behind the node without moving, for the
  // Index Tip check, and the index height it was last seen at.
  let behindSince: number | null = null
  let lastTip: number | null = null
  // Set while an imported index is in place and Fulcrum has not yet indexed a block from it: the
  // index set aside is deleted once it has, and put back if Fulcrum stops before that.
  let awaitingImport = false
  let spawns = 0
  const importFailed = async (error: string) => {
    awaitingImport = false
    const restored = await rollBackImport()
    await forgetChain()
    await sdk.notification.create(effects, {
      level: 'warning',
      title: i18n('Snapshot import failed'),
      message: restored
        ? i18n(
            'Fulcrum could not open the imported index (${error}). The previous index was put back.',
            { error },
          )
        : i18n(
            'Fulcrum could not open the imported index (${error}). It was deleted, and Fulcrum builds a new index from Bitcoin.',
            { error },
          ),
    })
  }

  return (
    sdk.Daemons.of(effects)
      // Import Index Snapshot, when requested: download, check, unpack and swap before Fulcrum starts.
      .addOneshot('import', {
        subcontainer: sdk.SubContainer.of(
          effects,
          { imageId: 'tools' },
          sdk.Mounts.of().mountVolume({
            volume: sdk.volumes.main,
            subpath: null,
            mountpoint: '/data',
            readonly: false,
          }),
          'import-sub',
        ),
        exec: {
          fn: async () =>
            importPending() ? { command: ['bash', '-c', importScript] } : null,
        },
        requires: [],
      })
      .addOneshot('import-done', {
        subcontainer: null,
        exec: {
          fn: async () => {
            const outcome = await importOutcome()
            if (!outcome) return null
            if (outcome.ok) {
              // A new index, built elsewhere: nothing recorded about the old one holds. Repeated on
              // every start until Fulcrum has opened it, which changes nothing the second time.
              awaitingImport = true
              await forgetChain()
              if (
                conf?.db_mem === syncedDbMem() &&
                syncedDbMem() < defaultDbMem()
              )
                await fulcrumConf.merge(
                  effects,
                  { db_mem: defaultDbMem() },
                  { allowWriteAfterConst: true },
                )
              await storeJson.merge(effects, { syncNotified: false })
              store.syncNotified = false
              return null
            }
            await sdk.notification.create(effects, {
              level: 'warning',
              title: i18n('Snapshot import failed'),
              message: i18n(
                'The index snapshot was not imported: ${error} The current index is unchanged.',
                { error: outcome.error },
              ),
            })
            await clearFailedImport()
            return null
          },
        },
        requires: ['import'],
      })
      .addDaemon('primary', {
        subcontainer: sdk.SubContainer.of(
          effects,
          { imageId: 'main' },
          sdk.Mounts.of()
            .mountVolume({
              volume: sdk.volumes.main,
              subpath: null,
              mountpoint: '/data',
              readonly: false,
            })
            .mountDependency<typeof bitcoinManifest>({
              dependencyId: 'bitcoind',
              volumeId: rpcVolumeId,
              subpath: null,
              mountpoint: bitcoindMountpoint,
              readonly: true,
            }),
          'primary-sub',
        ),
        exec: {
          // The SDK calls fn on every respawn, so a restarted Fulcrum inherits no partial line or progress.
          fn: async (_, signal) => {
            lastSyncLog = null
            missingBlockAt = 0
            converting = false
            listening = false
            spawns += 1
            // Fulcrum stopped before it indexed a block from the imported index: put the old one back.
            if (awaitingImport && (spawns > 1 || unreadableIndex)) {
              unreadableIndex = false
              await importFailed(
                lastFatal ?? i18n('it stopped before indexing a block'),
              )
              lastFatal = null
            }
            if (unreadableIndex) {
              unreadableIndex = false
              await writeFile(reindexRequest, '')
              await discardIndex(effects)
              store.syncNotified = false
              await rm(reindexRequest, { force: true })
            }
            // Is the index still on the node's chain? Waits for the node when there is something to
            // check, and changes nothing if it never answers. A mismatch is reported, not repaired:
            // Fulcrum stops on it by itself, and Reindex builds a new index from this node.
            if (bitcoindRest) {
              const before = wrongChain
              wrongChain = await guardChain(bitcoindRest, signal)
              if (wrongChain && wrongChain !== before)
                await sdk.notification.create(effects, {
                  level: 'warning',
                  title: i18n('Index on another chain'),
                  message: i18n(
                    'The address index was built on another chain than the Bitcoin node now installed (${detail}), so Fulcrum cannot use it. Run Reindex to build a new index from this node.',
                    { detail: wrongChain },
                  ),
                })
            }
            if (signal.aborted) return null
            let pending = ''
            const decoder = new StringDecoder('utf8')
            return {
              command: ['Fulcrum', '--ts-format', 'none', '/data/fulcrum.conf'],
              // Fulcrum logs to stdout; stderr carries signal and loader messages, and its fatal line.
              onStderr: (chunk) => {
                const text = Buffer.isBuffer(chunk)
                  ? chunk.toString('utf8')
                  : String(chunk)
                console.error(text)
                noteFatal(text)
              },
              onStdout: (chunk) => {
                const lines = (pending + decoder.write(chunk)).split('\n')
                pending = lines.pop() ?? ''
                for (const line of lines) {
                  console.log(line)
                  noteFatal(line)

                  if (
                    line.includes('Service started, listening for connections')
                  ) {
                    listening = true
                    lastFatal = null
                  }

                  // This build and the marketplace build can write incompatible header records, and neither
                  // can open the other's index. Fulcrum reports this and exits rather than misreading the
                  // data. Discard the index so the restart rebuilds it, instead of crash-looping with no way
                  // out from the UI. Keyed on the message, so a readable index is never touched.
                  if (
                    !listening &&
                    !unreadableIndex &&
                    (line.includes('Magic bytes mismatch for DB fulc2_db') ||
                      line.includes('header format stopped partway'))
                  ) {
                    unreadableIndex = true
                    console.warn(
                      'Fulcrum cannot read the existing address index, which was written by a build using a different header format. Discarding it; it will be rebuilt from scratch.',
                    )
                  }

                  if (
                    !listening &&
                    line.includes('block headers to the current format')
                  )
                    converting = true
                  // Clear on anything that means the conversion is no longer under way. Reporting it as still
                  // running when it has died would dress a permanently broken service up as a busy one.
                  if (
                    line.includes('block headers in ') || // finished
                    line.includes('Caught exception:') || // died, including any failure inside the conversion
                    line.includes('<Controller>') // got far enough to start indexing, so it is long done
                  ) {
                    converting = false
                  }

                  if (line.startsWith('<Controller>')) {
                    lastSyncLog = line.slice('<Controller>'.length).trim()
                    // Indexing or caught up: whatever stopped it before is behind it.
                    if (indexing.test(line)) lastFatal = null
                    // The imported index works: the one set aside can go.
                    if (awaitingImport && indexing.test(line)) {
                      awaitingImport = false
                      confirmImport()
                        .then(() =>
                          sdk.notification.create(effects, {
                            level: 'success',
                            title: i18n('Snapshot imported'),
                            message: i18n(
                              'The index snapshot was imported. Fulcrum now syncs the blocks since it.',
                            ),
                          }),
                        )
                        .catch((e) => console.error('snapshot import:', e))
                    }
                    // A height Fulcrum has indexed from this node, which the chain record may be
                    // stamped from. Fire and forget; it retries at the next line.
                    const indexed =
                      /height: (\d+), [\d.]+%/.exec(line) ??
                      /Block height (\d+), up-to-date/.exec(line)
                    if (indexed && bitcoindRest)
                      stampChain(bitcoindRest, Number(indexed[1])).catch(
                        () => {},
                      )
                  }
                  // Bitcoin's answer for a block it has not downloaded yet (29.x and later, then 28.x); Fulcrum retries every 2 s.
                  if (
                    line.includes('getblock: error response') &&
                    /Block not available \(not fully downloaded\)|Block not found on disk/.test(
                      line,
                    )
                  ) {
                    missingBlockAt = Date.now()
                  }
                }
              },
            }
          },
        },
        ready: {
          display: i18n('Electrum (SSL)'),
          fn: async () => {
            const result = await sdk.healthCheck.checkPortListening(
              effects,
              electrumPort,
              {
                successMessage: i18n('The Electrum interface is ready'),
                errorMessage: i18n('The Electrum interface is not ready'),
              },
            )

            if (result.result === 'success') return result

            const failing = crashLoop()
            if (failing) return failing

            if (converting) {
              return {
                result: 'loading',
                message: i18n(
                  'Converting the block headers to the current format...',
                ),
              }
            }

            if (lastSyncLog) {
              return {
                result: 'loading',
                message: i18n('Electrum interface not ready while syncing...'),
              }
            }

            return result
          },
        },
        requires: ['import-done'],
      })
      .addHealthCheck('index-tip', {
        ready: {
          display: i18n('Index Tip'),
          // Only once Fulcrum serves: while it builds its index, Sync Progress reports.
          fn: bounded(async () => {
            if (!bitcoindRest)
              return {
                result: 'loading',
                message: i18n(
                  "Could not compare Fulcrum's height with Bitcoin's",
                ),
              }
            let node: number, height: number
            try {
              ;[node, height] = await Promise.all([
                nodeHeight(bitcoindRest),
                fulcrumHeight(),
              ])
            } catch {
              return {
                result: 'loading',
                message: i18n(
                  "Could not compare Fulcrum's height with Bitcoin's",
                ),
              }
            }
            const behind = node - height
            // A block indexed since the last run means Fulcrum is catching up, so the clock restarts.
            if (lastTip !== null && height > lastTip) behindSince = null
            lastTip = height
            if (behind < BEHIND_BLOCKS) {
              behindSince = null
              return {
                result: 'success',
                message: i18n("At Bitcoin's tip, block ${height}", {
                  height: String(height),
                }),
              }
            }
            behindSince ??= Date.now()
            const minutes = Math.floor((Date.now() - behindSince) / 60_000)
            if (minutes < BEHIND_MINUTES)
              return {
                result: 'loading',
                message: i18n(
                  'Catching up with Bitcoin: ${behind} blocks behind',
                  {
                    behind: String(behind),
                  },
                ),
              }
            return {
              result: 'failure',
              message: i18n(
                'Fulcrum is ${behind} blocks behind Bitcoin (index at ${height}, Bitcoin at ${node}) and has not indexed a block for ${minutes} minutes. It may be stuck: restart it.',
                {
                  behind: String(behind),
                  height: String(height),
                  node: String(node),
                  minutes: String(minutes),
                },
              ),
            }
          }, unanswered),
        },
        requires: ['primary'],
      })
      .addHealthCheck('sync-progress', {
        ready: {
          display: i18n('Sync Progress'),
          fn: async () => {
            const fulcrumReady = await sdk.healthCheck.checkPortListening(
              effects,
              electrumPort,
              {
                successMessage: i18n('Fulcrum is synced'),
                errorMessage: '',
              },
            )

            if (fulcrumReady.result === 'success') return fulcrumReady

            const importing = await importState()
            if (importing && (importing.phase !== 'opening' || !lastSyncLog))
              return {
                result: 'loading',
                message:
                  importing.phase === 'downloading'
                    ? importing.total
                      ? i18n(
                          'Importing index snapshot: downloading (${size} of ${total})',
                          {
                            size: formatBytes(importing.bytes),
                            total: formatBytes(importing.total),
                          },
                        )
                      : i18n(
                          'Importing index snapshot: downloading (${size} on disk)',
                          { size: formatBytes(importing.bytes) },
                        )
                    : importing.phase === 'verifying'
                      ? i18n('Importing index snapshot: checking its SHA-256')
                      : importing.phase === 'opening'
                        ? i18n(
                            'Importing index snapshot: waiting for Fulcrum to open the new index',
                          )
                        : i18n('Importing index snapshot: unpacking'),
              }

            const failing = crashLoop()
            if (failing) return failing

            if (Date.now() - missingBlockAt < 30_000)
              return {
                message: i18n(
                  'Waiting for Bitcoin to provide historical blocks',
                ),
                result: 'loading',
              }

            if (!lastSyncLog) {
              return {
                message: i18n('Unknown status'),
                result: 'loading',
              }
            }

            return {
              message: lastSyncLog,
              result: 'loading',
            }
          },
        },
        requires: [],
      })
      .addOneshot('synced-true', {
        subcontainer: null,
        exec: {
          fn: async () => {
            if (!store.syncNotified) {
              // Only reclaim what we ourselves seeded — a value the user picked
              // in Configure is theirs to keep.
              const lowerDbMem =
                conf?.db_mem === defaultDbMem() &&
                syncedDbMem() < defaultDbMem()

              await sdk.notification.create(effects, {
                level: 'success',
                title: i18n('Sync Complete'),
                message: lowerDbMem
                  ? i18n(
                      'Fulcrum has finished building its address index. It is restarting once to apply a lower database memory setting, after which the Electrum server is ready.',
                    )
                  : i18n(
                      'Fulcrum has finished building its address index. The Electrum server is ready.',
                    ),
              })
              await storeJson.merge(effects, { syncNotified: true })
              // Keep the in-memory guard in sync so a sync-progress dip and
              // recovery within this run doesn't re-fire the notification.
              store.syncNotified = true

              // Restarts main via the const above. syncNotified is already
              // persisted, so the rerun skips this block rather than looping.
              if (lowerDbMem) {
                await fulcrumConf.merge(
                  effects,
                  { db_mem: syncedDbMem() },
                  { allowWriteAfterConst: true },
                )
              }
            }
            return null
          },
        },
        requires: ['sync-progress'],
      })
  )
})
