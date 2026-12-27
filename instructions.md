# Fulcrum

## Documentation

- [Start9 Bitcoin Guides](https://docs.start9.com/bitcoin-guides/) — pointing a wallet at your own Electrum server — certificates, SSL and Tor — which wallets work, and archival versus pruned Bitcoin nodes.
- [Fulcrum documentation](https://github.com/cculianu/Fulcrum/tree/master/doc) — the upstream documentation covering configuration, operation, and tuning.
- [Example configuration](https://github.com/cculianu/Fulcrum/blob/master/doc/fulcrum-example-config.conf) — every setting, with its default and what it does.

## Requirements

- **Fulcrum is resource-intensive.** It reserves up to a quarter of the memory StartOS shares out among your services (never more than 2 GB) while building its address index, drops to 512 MB once the index is complete, and needs more on top of that for its own working memory — all while sharing the machine with the Bitcoin node it depends on. The indexes need 180 GB+; combined with a full Bitcoin node (~800 GB), total storage requirements exceed 1 TB, so a 2 TB drive is strongly recommended. Insufficient resources may cause system instability or failure.
- **Fulcrum needs an SSD.** Building its index is sustained heavy writing alongside Bitcoin. Fulcrum's author expects a mainnet sync on a hard drive to take days at best, and the whole time it competes with Bitcoin for the same disk.

## What you get on StartOS

- A high-performance **Electrum server** indexing your own Bitcoin node, exposed as the **Electrum (SSL)** interface for wallets to connect to.
- Automatic wiring to Bitcoin: the RPC endpoint and cookie authentication are configured for you, so no manual node setup is required.

## Getting set up

Fulcrum requires the Knots flavor of Bitcoin, with `prune=0`, `txindex=true`, and ZMQ enabled. StartOS posts a critical task on Bitcoin to apply these settings if they are not already in place.

1. Install the Knots flavor of Bitcoin if you have not already. A standard Bitcoin node does not satisfy this package.
2. Install Fulcrum. Resolve any critical task that appears on Bitcoin to enforce the required settings.
3. Start Fulcrum. The initial index build takes many hours and pulls roughly 180 GB of data on top of the Bitcoin volume — plan for at least 1 TB of disk, ideally 2 TB.
4. Watch the **Sync Progress** health check on the service dashboard. It shows Fulcrum's current indexing progress and reports **Fulcrum is synced** once the Electrum interface is ready to serve clients.

## Using Fulcrum

### Connecting a wallet

Open the **Electrum (SSL)** interface and copy an address into your wallet. It is shown as an `ssl://` URL, and the host and port in it are what your wallet needs — **take the port from that address rather than assuming one**, since StartOS assigns it and it is not always the same number on every server.

Only the encrypted endpoint is reachable from off this server, so your wallet's SSL option has to be on, and it has to be told to trust the certificate StartOS serves. The one exception is a Tor address you add with its **SSL** toggle turned off: that address alone is plain TCP, so turn SSL **off** in your wallet when you connect over it. Both steps, and where the settings live in each wallet, are in the [Start9 guide to connecting a wallet](https://docs.start9.com/bitcoin-guides/connecting-wallets). The Electrum desktop wallet needs a file placed by hand and is covered there too.

If your wallet connected over Tor before StartOS 0.4, that .onion address no longer reaches Fulcrum. Add an .onion address to the **Electrum (SSL)** interface and point your wallet at it.

### Configure

Run the **Configure** action to set:

- **Server Banner** — custom text shown to connecting Electrum clients.
- **Bitcoin RPC Timeout**, **Bitcoin RPC Clients** — how Fulcrum talks to Bitcoin.
- **Worker Threads** — leave at `0` to let Fulcrum auto-detect, or pin a specific number.
- **Database Memory** — the RocksDB cache size in MiB. StartOS sets this for you at install and lowers it to 512 once the index is built, so you should not need to touch it; raise it to trade RAM for faster queries. Once you set it yourself, StartOS stops adjusting it — except around a **Reindex** or restore from backup, where two values look like StartOS's own: 512 is raised for the rebuild and lowered back afterwards, and the default shown here is lowered to 512 when the rebuild finishes.
- **Database Max Open Files** — raise this if the logs complain about too many open files.
- **Max Address History** — the most transactions Fulcrum will report for one address. An address busier than the limit comes back with an empty or partial history, balance and coin list instead of an error, so a wallet holding that address shows the funds as missing even though they are still on chain. Raise this if you use an address with a very long history; the limit is there to cap what a single request can cost in memory and time.
- **Anonymize Logs** — on by default: client IP addresses, Bitcoin addresses and transaction IDs stay out of the logs. Turn it off only while debugging a client.
- **Max Clients per IP**, **Max Subscriptions per IP**, **Max Subscriptions (all clients)**, **History Lookup Threads**, **Bitcoin Poll Interval** — Fulcrum's anti-abuse and performance limits. Empty fields keep Fulcrum's own defaults, shown under each field. Connections from Tor, from other services on this server and from the server itself never count against the per-IP limits, so they only apply to clients that connect directly.

Saving Configure restarts Fulcrum, because it only reads its configuration at startup. Changing only the banner is the exception — it applies right away, with no restart. Leave the banner field empty to go back to Fulcrum's own default banner.

### Reindex

Run the **Reindex** action if Fulcrum keeps crashing and its logs report a corrupted database — a `Corruption` error, or a message to delete the datadir and resync. It deletes the address index and rebuilds it from Bitcoin, without uninstalling Fulcrum or losing your settings.

- Check that Bitcoin is fully synced and try a restart first — neither needs a reindex.
- The rebuild takes as long as the first one did, which can be several days, and Fulcrum and anything that uses it are unavailable until it finishes. Database Memory is handled as on a fresh install: StartOS's own setting is raised for the rebuild and drops back to 512 when it is done. A value you set is kept, apart from the two exceptions under Database Memory above.
- If the logs show input/output errors, check your drive before reindexing: a rebuild on a failing drive fails the same way.

### Health checks

- **Index Tip** compares the height Fulcrum serves with Bitcoin's. It turns to failure when the index is 3 or more blocks behind and has not indexed a block for 10 minutes, which means Fulcrum is stuck: restart it. While the index keeps moving it shows how far behind it is.
- When Fulcrum keeps stopping, **Electrum (SSL)** and **Sync Progress** show its last fatal error instead of "starting".
- If the Bitcoin node behind the `bitcoind` id is now on another chain than the one the index was built on (the other side of the SHA256/BLAKE2b split at block 961640, or another network), you get a notification and both checks say so. Fulcrum cannot use that index; run **Reindex** to build one from this node.

### Import Index Snapshot

Building the index takes days. **Import Index Snapshot** replaces it with a ready-made one instead: give it a magnet link, the https URL of a `.torrent`, or the https URL of a `.tar.zst`, `.tar.gz` or `.tar` archive, together with the archive's SHA-256. While Fulcrum keeps serving from its current index, the archive is downloaded (Sync Progress shows how much is on disk), checked against the SHA-256, unpacked and checked. Once Bitcoin is synced, Fulcrum restarts, sets the current index aside and starts on the new one. Once Fulcrum has indexed a block from it, the old index is deleted and you get a notification. If Fulcrum cannot open the new index, the old one is put back; if it stops for another reason (a setting, memory), it starts on the new index again, and Cancel Snapshot Import takes you back. If anything fails before the switch you get a notification and the current index is kept; an unfinished download resumes if you run the action again with the same source.

- **Downtime:** Fulcrum is offline only from the switch until it has synced the blocks since the snapshot.
- **Privacy:** over BitTorrent, every peer and tracker the snapshot comes from sees this server's IP address; over https, that server does.
- **A mistyped SHA-256** does not cost the download: it is kept, and running the action again with the same source and the right SHA-256 checks it again without downloading it.

- **Trust:** Fulcrum does not re-verify an imported index. A tampered one could show wrong balances and history to every wallet that uses this server. Only import a snapshot from a publisher you trust, take the SHA-256 from a list they signed, and check that signature yourself.
- **Compatibility:** the archive must hold a `fulc2_db` directory written by this Fulcrum (BLAKE2b) build or an earlier release of it; an earlier header format is converted on the first start. Links and other special files in it are refused.
- **Disk:** the archive, the unpacked index and, until Fulcrum has opened the new one, the current index all need room at the same time. When the archive's size is known the import checks there is room before it starts, and it always stops, deleting its files, if less than 10 GB would be left.
- **One at a time:** while an import is under way, a second one is refused until you cancel the first.
- **Cancel Snapshot Import** stops an import and deletes what it downloaded or unpacked. If the new index is already in place but Fulcrum has not indexed a block from it yet, it puts the previous index back; on a new install with no previous index it deletes the imported one, and Fulcrum builds its index from Bitcoin.
- Pending imports and their downloads are not included in backups. Nothing is imported by default and the package has no built-in source.

## Limitations

- Peer discovery and network announcement are disabled; this server does not advertise itself to the Electrum peer-to-peer network.
- The administrative RPC interface is not exposed.

## BLAKE2b proof of work

This build of Fulcrum understands the 164-byte block headers Bitcoin uses since its change of proof of work to BLAKE2b as well as the original 80-byte ones, so it keeps indexing across the activation height instead of stopping there. The chain's history is continuous: blocks mined before the activation keep their original 80-byte headers, and both forms sit in the same index. Until your node reaches that height, nothing changes for you.

Switching from the standard build keeps the existing index, with no resync. An index written by an early release of this package, which stored headers in a form neither build reads, is converted in place on the first start, which takes seconds. If that conversion cannot complete, the index is rebuilt from scratch, which takes as long as the original sync did.

Note that your wallet needs its own support for the new header format. This server will hand it the post-activation headers correctly, but a wallet that has not been updated will reject them.
