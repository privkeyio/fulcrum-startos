import { existsSync } from 'fs'
import { readdir, readFile, rm, stat } from 'fs/promises'
import { sdk } from './sdk'

// Import Index Snapshot: the action leaves a request in `snapshot-import/` and restarts Fulcrum.
// Before Fulcrum starts, the `import` oneshot downloads the archive in the tools image, checks it
// against the SHA-256 the user gave, unpacks it in place of the index and records the outcome;
// the `import-done` oneshot reports it. The script never exits with an error, so a failed import
// leaves the service running on its current index.

export const importDir = sdk.volumes.main.subpath('snapshot-import')
export const importRequest = `${importDir}/.request`
export const importSource = `${importDir}/.source`
export const importSha256 = `${importDir}/.sha256`
const importPhase = `${importDir}/.phase`
const importError = `${importDir}/.error`
const importDone = `${importDir}/.imported`
const downloadDir = `${importDir}/dl`

/** The script run in the tools image, with the main volume at /data. */
export const importScript = `set -u -o pipefail
D=/data/snapshot-import
phase() { printf '%s' "$1" > "$D/.phase"; echo "snapshot import: $1"; }
fail() { echo "snapshot import failed: $1"; printf '%s' "$1" > "$D/.error"; exit 0; }
SRC=$(cat "$D/.source")
SUM=$(tr 'A-F' 'a-f' < "$D/.sha256")
# A partial download is resumed only for the same source.
if [ "$(cat "$D/dl/.src" 2>/dev/null)" != "$SRC" ]; then
  rm -rf "$D/dl" "$D/.downloaded"
fi
mkdir -p "$D/dl"
printf '%s' "$SRC" > "$D/dl/.src"
if [ ! -f "$D/.downloaded" ]; then
  phase downloading
  case "$SRC" in
    magnet:*|*.torrent|*.torrent\\?*)
      aria2c --dir="$D/dl" --seed-time=0 --follow-torrent=mem --file-allocation=none \\
        --auto-file-renaming=false --allow-overwrite=true --bt-stop-timeout=1800 \\
        --summary-interval=300 --console-log-level=warn --max-upload-limit=1M "$SRC" \\
        || fail "the BitTorrent download did not complete"
      ;;
    *)
      curl -fsSL --connect-timeout 30 --speed-limit 1024 --speed-time 300 --retry 5 \\
        --retry-delay 10 --continue-at - -o "$D/dl/snapshot" "$SRC" \\
        || fail "the https download did not complete"
      ;;
  esac
  touch "$D/.downloaded"
fi
F=$(find "$D/dl" -type f ! -name '*.aria2' ! -name '*.torrent' ! -name '.src' -printf '%s %p\\n' | sort -n | tail -1 | cut -d' ' -f2-)
[ -n "$F" ] || fail "the download left no file"
phase verifying
GOT=$(sha256sum "$F" | cut -d' ' -f1)
if [ "$GOT" != "$SUM" ]; then
  rm -rf "$D/dl" "$D/.downloaded"
  fail "its SHA-256 is $GOT, not $SUM. The download was deleted."
fi
phase extracting
rm -rf "$D/x"
mkdir -p "$D/x"
case "$(head -c 4 "$F" | od -An -tx1 | tr -d ' \\n')" in
  28b52ffd) zstd -d -c "$F" | tar -x -C "$D/x" ;;
  1f8b*) tar -xzf "$F" -C "$D/x" ;;
  *) tar -xf "$F" -C "$D/x" ;;
esac || { rm -rf "$D/x"; fail "the archive could not be unpacked (zstd, gzip or plain tar)"; }
DB=$(find "$D/x" -maxdepth 4 -type d -name fulc2_db | head -1)
[ -n "$DB" ] || { rm -rf "$D/x"; fail "the archive holds no fulc2_db directory"; }
rm -rf /data/fulc2_db /data/latch
mv "$DB" /data/fulc2_db
if [ -e "$(dirname "$DB")/latch" ]; then mv "$(dirname "$DB")/latch" /data/latch; fi
rm -rf "$D/x" "$D/dl" "$D/.downloaded"
phase done
touch "$D/.imported"
`

export type ImportState =
  | { phase: 'downloading'; bytes: number }
  | { phase: 'verifying' | 'extracting' | 'done' }
  | null

/** Bytes on disk under the download directory: a torrent writes a sparse file. */
async function bytesOnDisk(dir: string): Promise<number> {
  let total = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.endsWith('.aria2')) continue
    const st = await stat(`${dir}/${name}`).catch(() => null)
    if (st?.isFile()) total += st.blocks * 512
  }
  return total
}

/** The import under way, for Sync Progress, or null. */
export async function importState(): Promise<ImportState> {
  if (!existsSync(importRequest)) return null
  const phase = (await readFile(importPhase, 'utf8').catch(() => '')).trim()
  if (phase === 'verifying' || phase === 'extracting' || phase === 'done')
    return { phase }
  return { phase: 'downloading', bytes: await bytesOnDisk(downloadDir) }
}

/** What the last import ended with: 'imported', an error, or null if none ended. */
export async function importOutcome(): Promise<
  { ok: true } | { ok: false; error: string } | null
> {
  if (!existsSync(importRequest)) return null
  if (existsSync(importDone)) return { ok: true }
  if (existsSync(importError))
    return {
      ok: false,
      error: (await readFile(importError, 'utf8').catch(() => '')).trim(),
    }
  return null
}

/** Clears the request; a failed download is kept for a retry with the same source. */
export async function clearImport(ok: boolean) {
  if (ok) {
    await rm(importDir, { recursive: true, force: true })
    return
  }
  for (const f of [importRequest, importError, importPhase, importDone])
    await rm(f, { force: true })
}

export const formatBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${(n / 1e6).toFixed(0)} MB`
