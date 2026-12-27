import { IMPOSSIBLE, MigrationOpts, VersionInfo } from '@start9labs/start-sdk'
import { sdk } from '../sdk'
import {
  defaultDbMem,
  fulcrumConf,
  syncedDbMem,
} from '../fileModels/fulcrum.conf'
import { storeJson } from '../fileModels/store.json'

// Start9's 2.1.4:6: the 2048 default of the StartOS 0.3.5 package (and of the standard build before
// 2.1.0:8) drops to the usual value, so the post-sync reduction can reclaim it. Once only: store.json
// records that it ran, so a 2048 chosen in Configure afterwards survives later updates.
const lowerLegacyDbMem = async (effects: MigrationOpts['effects']) => {
  const store = await storeJson.read().once()
  if (store?.legacyDbMemChecked) return
  if ((await fulcrumConf.read((c) => c.db_mem).once()) === 2048) {
    await fulcrumConf.merge(effects, {
      db_mem: store?.syncNotified ? syncedDbMem() : defaultDbMem(),
    })
  }
  await storeJson.merge(effects, { legacyDbMemChecked: true })
}

// The standard build's 2.1.1:13 and 2.1.3:1 steps, which this flavor's earlier releases never ran.
const catchUpWithStandardBuild = async ({ effects }: MigrationOpts) => {
  await sdk.action.clearTask(effects, 'bitcoind:other-config')
  if ((await fulcrumConf.read((c) => c.db_mem).once()) === undefined) {
    await fulcrumConf.merge(effects, {
      db_mem: (await storeJson.read().once())?.syncNotified
        ? syncedDbMem()
        : defaultDbMem(),
    })
  }
  await sdk.MultiHost.of(effects, 'electrum').retire()
}

export const current = VersionInfo.of({
  version: '#blake:2.1.4:1',
  releaseNotes: {
    en_US: `Fulcrum that follows Bitcoin's change of proof-of-work algorithm to BLAKE2b.

The proof of work changes at an activation height: from that block on, block headers are 164 bytes and hashed with BLAKE2b rather than 80 bytes and SHA256d. History is continuous, so blocks below that height keep their original headers and both forms coexist in one index. The standard build cannot parse the new form and stops at the activation block rather than serving wrong data. This one reads both.

## What changed in 2.1.4:1

Catches up with Start9's package (2.1.4:8): StartOS 0.4.3 SDK, Electrum also on IPv6, and connections from Tor, other services or this server no longer share one per-IP limit of 12. On restore, the database memory and the sync notice are reset. Only Bitcoin's public volume (the RPC cookie) is mounted, so this needs Bitcoin Knots #knots:29.5.1:14 or later.

Logs are anonymous by default: client IP addresses, Bitcoin addresses and transaction IDs stay out of them (Configure > Anonymize Logs). Configure also offers Fulcrum's per-IP and global subscription limits, clients per IP, history lookup threads and the Bitcoin poll interval, with Fulcrum's own defaults.

A new Index Tip check fails when the index stays behind Bitcoin without indexing a block for 10 minutes, a crash loop now shows Fulcrum's last fatal error, and a notification warns if the node is now on another chain than the one the index was built on.

Fulcrum now tells clients in \`server.features\` at which block the change to BLAKE2b took place, so a wallet or service can check which proof of work this server follows.

A new Import Index Snapshot action replaces the index with a ready-made one, over BitTorrent or https, checked against a SHA-256 you give. Fulcrum keeps serving while it downloads and is offline only from the switch until it has synced the blocks since the snapshot; the old index is kept until Fulcrum has opened the new one. It has no built-in source; see the instructions before using it.

## What changed in 2.1.4:0

Builds Fulcrum 2.1.4. Address history lookups now read uncached transaction hashes on a small pool of threads rather than one database read at a time, so a wallet with a long history loads faster.

The server identifies itself as \`Fulcrum 2.1.4+blake2b\`.

Adds a Reindex action, which deletes the address index and rebuilds it from Bitcoin when Fulcrum keeps exiting on a corrupted database, without uninstalling.

While Bitcoin is still downloading the blocks beneath a UTXO snapshot, Sync Progress now says so instead of showing Fulcrum's failure lines.

The unused "electrum" host left over from StartOS 0.3.5 is removed, along with any domain attached to it. Attach domains to Electrum (SSL) instead.

Nothing in the index changes, so this is an ordinary update with no resync.

## Requires Bitcoin Knots

Only Knots schedules the change, so only Knots serves the extended headers this build exists to index. It depends on the Knots flavor of Bitcoin specifically; a standard Bitcoin node no longer satisfies it.

## Switching to this build

This is a flavor of the same package rather than a separate one, so it replaces the standard build in place and keeps its index. The on-disk format is unchanged below the activation height: the headers table keeps the same record size and magic, and only the extended header's 84-byte tail is stored separately, in a table created the first time such a header is seen. Switching therefore does not resync.

## Coming from an earlier release of this package

An index written by an early release of this package padded every header out to 164 bytes and stamped the headers table with its own magic, which neither the standard build nor this one can read. Only that table differed, so such an index is converted on the first start rather than being rebuilt: a chain the length of mainnet converts in seconds against the days a rebuild costs, and the address index, the utxo set and everything else are kept untouched. Should the conversion not complete, the index is discarded and rebuilt rather than leaving the service unable to start.

## Switching back is not offered

Past the activation height the index contains extended headers that the standard build cannot read; it would stop on startup with a magic bytes mismatch and could not be recovered from the interface. Returning to the standard build is therefore blocked. To go back, remove this and reinstall the standard build, which rebuilds its index from scratch.`,
  },
  migrations: {
    up: async (opts) => {
      await catchUpWithStandardBuild(opts)
      await lowerLegacyDbMem(opts.effects)
    },
    //Refuse the reverse switch. Past the activation height the index holds extended headers the
    //unflavored build cannot read, so it would fail to start with no way to recover from the UI.
    down: IMPOSSIBLE,
    other: {
      //Arriving from the unflavored build. Its index is readable as-is below the activation height,
      //so there is no resync.
      //No `down`: omitting it leaves the reverse switch unavailable, which is what the index requires
      //past the activation height.
      //The standard build lowered a legacy 2048 itself from 2.1.4:6, so only older ones need it here.
      ['^2 && <2.1.4:6']: {
        up: async (opts) => {
          await catchUpWithStandardBuild(opts)
          await lowerLegacyDbMem(opts.effects)
        },
      },
      ['^2 && >=2.1.4:6']: {
        up: async (opts) => {
          await catchUpWithStandardBuild(opts)
          await storeJson.merge(opts.effects, { legacyDbMemChecked: true })
        },
      },
    },
  },
})
