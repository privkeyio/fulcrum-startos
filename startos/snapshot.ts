import { existsSync } from 'fs'
import { readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import { sdk } from './sdk'

// Import Index Snapshot: the action leaves a request in `snapshot-import/` and restarts Fulcrum.
// Before Fulcrum starts, the `import` oneshot downloads the archive in the tools image, checks it
// against the SHA-256 the user gave, unpacks and checks it, moves the current index aside and the
// new one in, and writes `.imported` right after the move. Fulcrum then starts on the new index:
// once it indexes a block from it, the previous index is deleted; if it stops before that, the
// previous index is put back. The script never exits with an error, so a failed import leaves the
// service running on its current index.

export const importDir = sdk.volumes.main.subpath('snapshot-import')
export const importRequest = `${importDir}/.request`
export const importSource = `${importDir}/.source`
export const importSha256 = `${importDir}/.sha256`
export const importCancel = `${importDir}/.cancel`
const importPhase = `${importDir}/.phase`
const importTotal = `${importDir}/.total`
const importError = `${importDir}/.error`
const importDone = `${importDir}/.imported`
const downloadDir = `${importDir}/dl`

const index = sdk.volumes.main.subpath('fulc2_db')
const latch = sdk.volumes.main.subpath('latch')
/** Where the index in use goes while the imported one is tried. Excluded from backups. */
export const previousIndex = sdk.volumes.main.subpath('fulc2_db.previous')
export const previousLatch = sdk.volumes.main.subpath('latch.previous')

/** Free space the import always leaves on the volume, in bytes. */
export const RESERVE_BYTES = 10_000_000_000

/** The script run in the tools image, with the main volume at /data. */
export const importScript = `set -u -o pipefail
D=/data/snapshot-import
RESERVE=${RESERVE_BYTES}
phase() { printf '%s' "$1" > "$D/.phase"; echo "snapshot import: $1"; }
fail() { echo "snapshot import failed: $1"; rm -rf "$D/x"; printf '%s' "$1" > "$D/.error"; exit 0; }
avail() { df -B1 --output=avail /data | tail -1 | tr -d ' '; }
gb() { awk -v b="$1" 'BEGIN { printf "%.1f GB", b / 1e9 }'; }
# Runs a command in its own process group and stops the whole group if free space drops below the
# reserve, so a download or an unpack never fills the disk. Returns 99 when it did that.
guarded() {
  setsid "$@" &
  local pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$(avail)" -lt "$RESERVE" ]; then
      kill -TERM -- "-$pid" 2>/dev/null
      wait "$pid"
      return 99
    fi
    sleep 2
  done
  wait "$pid"
  local rc=$?
  # Filled up between two looks: the same as being stopped for it.
  if [ "$rc" != 0 ] && [ "$(avail)" -lt "$RESERVE" ]; then return 99; fi
  return "$rc"
}
nospace() {
  rm -rf "$D/x" "$D/dl" "$D/.downloaded" "$D/.total"
  fail "free space fell below $(gb "$RESERVE") while $1, so it was stopped and its files were deleted. Free some space and run the action again."
}
[ -e "$D/.imported" ] && exit 0
SRC=$(cat "$D/.source")
SUM=$(tr 'A-F' 'a-f' < "$D/.sha256")
# A partial download is resumed only for the same source.
if [ "$(cat "$D/dl/.src" 2>/dev/null)" != "$SRC" ]; then
  rm -rf "$D/dl" "$D/.downloaded" "$D/.total"
fi
F=$(cat "$D/.downloaded" 2>/dev/null)
# A finished download whose archive has since gone: start it again rather than fail every time.
if [ -n "$F" ] && [ ! -f "$F" ]; then
  echo "snapshot import: the downloaded archive is missing, downloading it again"
  rm -rf "$D/dl" "$D/.downloaded" "$D/.total"
  F=
fi
mkdir -p "$D/dl"
printf '%s' "$SRC" > "$D/dl/.src"
if [ -z "$F" ]; then
  phase downloading
  TOTAL=
  case "$SRC" in
    magnet:*) ;;
    *.torrent|*.torrent\\?*)
      curl -fsSL --connect-timeout 30 --max-time 300 -o "$D/dl/.meta.torrent" "$SRC" \\
        || fail "the .torrent file could not be downloaded"
      TOTAL=$(aria2c -S "$D/dl/.meta.torrent" | sed -n 's/^Total Length: .*(\\([0-9,]*\\)).*/\\1/p' | tr -d ',')
      ;;
    *)
      HEAD=$(curl -fsSIL --connect-timeout 30 --max-time 60 "$SRC" | tr -d '\\r')
      TOTAL=$(printf '%s\\n' "$HEAD" | awk 'tolower($1) == "content-length:" { v = $2 } END { print v }')
      RANGES=$(printf '%s\\n' "$HEAD" | awk 'tolower($1) == "accept-ranges:" { v = tolower($2) } END { print v }')
      ;;
  esac
  if [ -n "$TOTAL" ]; then
    printf '%s' "$TOTAL" > "$D/.total"
    HAVE=$(du -sB1 "$D/dl" | cut -f1)
    NEED=$((TOTAL - HAVE + RESERVE))
    [ "$(avail)" -ge "$NEED" ] || fail "the archive is $(gb "$TOTAL") and needs $(gb "$NEED") more free space, counting the $(gb "$RESERVE") kept free, but only $(gb "$(avail)") is free. The unpacked index needs about as much again."
  fi
  case "$SRC" in
    magnet:*|*.torrent|*.torrent\\?*)
      if [ -f "$D/dl/.meta.torrent" ]; then T="$D/dl/.meta.torrent"; else T="$SRC"; fi
      guarded aria2c --dir="$D/dl" --seed-time=0 --follow-torrent=mem --file-allocation=none \\
        --auto-file-renaming=false --allow-overwrite=true --bt-stop-timeout=1800 \\
        --summary-interval=300 --console-log-level=warn --max-upload-limit=1M "$T"
      rc=$?
      [ "$rc" = 99 ] && nospace "downloading"
      [ "$rc" = 0 ] || fail "the BitTorrent download did not complete"
      ;;
    *)
      rc=1
      for try in 1 2 3 4 5 6; do
        # Without range support a resume would append the whole file again, so start over.
        if [ "$RANGES" = bytes ]; then RESUME="--continue-at -"; else RESUME=; rm -f "$D/dl/snapshot"; fi
        guarded curl -fsSL --connect-timeout 30 --speed-limit 1024 --speed-time 300 \\
          $RESUME -o "$D/dl/snapshot" "$SRC"
        rc=$?
        [ "$rc" = 99 ] && nospace "downloading"
        [ "$rc" = 0 ] && break
        # 33: the server refused the range after all. Drop the partial file and download it whole.
        if [ "$rc" = 33 ]; then RANGES=none; fi
        echo "snapshot import: the download stopped (curl $rc), retrying"
        sleep 10
      done
      [ "$rc" = 0 ] || fail "the https download did not complete (curl exit code $rc)"
      ;;
  esac
  F=$(find "$D/dl" -type f ! -name '*.aria2' ! -name '.meta.torrent' ! -name '.src' -printf '%s %p\\n' | sort -n | tail -1 | cut -d' ' -f2-)
  [ -n "$F" ] || fail "the download left no file"
  printf '%s' "$F" > "$D/.downloaded"
fi
phase verifying
GOT=$(sha256sum "$F" | cut -d' ' -f1)
if [ "$GOT" != "$SUM" ]; then
  rm -rf "$D/dl" "$D/.downloaded" "$D/.total"
  fail "its SHA-256 is $GOT, not $SUM. The download was deleted."
fi
phase extracting
rm -rf "$D/x"
mkdir -p "$D/x"
case "$(head -c 4 "$F" | od -An -tx1 | tr -d ' \\n')" in
  28b52ffd) guarded bash -c 'zstd -d -c "$1" | tar -x --no-same-owner -C "$2"' _ "$F" "$D/x" ;;
  1f8b*) guarded tar -xz --no-same-owner -f "$F" -C "$D/x" ;;
  *) guarded tar -x --no-same-owner -f "$F" -C "$D/x" ;;
esac
rc=$?
[ "$rc" = 99 ] && nospace "unpacking"
[ "$rc" = 0 ] || fail "the archive could not be unpacked (zstd, gzip or plain tar)"
DB=$(find "$D/x" -maxdepth 4 -type d -name fulc2_db | head -1)
[ -n "$DB" ] || fail "the archive holds no fulc2_db directory"
# Only plain files and directories: a link or a device in the index could reach outside it.
BAD=$(find "$DB" ! -type f ! -type d -print -quit)
[ -z "$BAD" ] || fail "the archive's fulc2_db holds something other than files and directories (\${BAD#"$D/x/"})"
L="$(dirname "$DB")/latch"
if [ -e "$L" ] || [ -L "$L" ]; then
  [ -f "$L" ] && [ ! -L "$L" ] || fail "the archive's latch is not a plain file"
fi
# A RocksDB database: CURRENT names a manifest that is there. An empty directory is not an index.
M=$(head -c 64 "$DB/CURRENT" 2>/dev/null | tr -d '\\n')
case "$M" in MANIFEST-[0-9]*) ;; *) M= ;; esac
[ -n "$M" ] && [ -f "$DB/$M" ] || fail "the archive's fulc2_db is not a Fulcrum database (no CURRENT and manifest)"
phase swapping
rm -rf /data/fulc2_db.previous /data/latch.previous
if [ -e /data/fulc2_db ]; then
  mv /data/fulc2_db /data/fulc2_db.previous || fail "the current index could not be moved aside"
fi
if [ -e /data/latch ]; then
  mv /data/latch /data/latch.previous || {
    mv /data/fulc2_db.previous /data/fulc2_db 2>/dev/null
    fail "the current latch could not be moved aside"
  }
fi
if ! mv "$DB" /data/fulc2_db; then
  rm -rf /data/fulc2_db
  [ -e /data/fulc2_db.previous ] && mv /data/fulc2_db.previous /data/fulc2_db
  [ -e /data/latch.previous ] && mv /data/latch.previous /data/latch
  fail "the new index could not be moved into place; the current one was put back"
fi
if [ -e "$L" ]; then mv "$L" /data/latch; fi
printf '' > "$D/.imported"
sync
rm -rf "$D/x" "$D/dl" "$D/.downloaded" "$D/.total"
phase opening
`

export type ImportState =
  | { phase: 'downloading'; bytes: number; total: number | null }
  | { phase: 'verifying' | 'extracting' | 'swapping' | 'opening' }
  | null

/** Bytes on disk under the download directory: a torrent writes a sparse file. */
async function bytesOnDisk(dir: string): Promise<number> {
  let total = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.endsWith('.aria2') || name.startsWith('.')) continue
    const st = await stat(`${dir}/${name}`).catch(() => null)
    if (st?.isFile()) total += st.blocks * 512
  }
  return total
}

/** The import under way, for Sync Progress, or null. */
export async function importState(): Promise<ImportState> {
  if (existsSync(importDone)) return { phase: 'opening' }
  if (!existsSync(importRequest)) return null
  const phase = (await readFile(importPhase, 'utf8').catch(() => '')).trim()
  if (
    phase === 'verifying' ||
    phase === 'extracting' ||
    phase === 'swapping' ||
    phase === 'opening'
  )
    return { phase }
  const total = Number(await readFile(importTotal, 'utf8').catch(() => ''))
  return {
    phase: 'downloading',
    bytes: await bytesOnDisk(downloadDir),
    total: total > 0 ? total : null,
  }
}

/**
 * What the last import run ended with: 'swapped' once the new index is in place (and until
 * Fulcrum has opened it), an error, or null if no run ended.
 */
export async function importOutcome(): Promise<
  { ok: true } | { ok: false; error: string } | null
> {
  if (existsSync(importDone)) return { ok: true }
  if (!existsSync(importRequest)) return null
  if (existsSync(importError))
    return {
      ok: false,
      error: (await readFile(importError, 'utf8').catch(() => '')).trim(),
    }
  return null
}

/** Whether the run should be skipped: nothing requested, already swapped, or cancelled. */
export const importPending = () =>
  existsSync(importRequest) &&
  !existsSync(importDone) &&
  !existsSync(importCancel)

/** Clears a failed request; the download is kept for a retry with the same source. */
export async function clearFailedImport() {
  for (const f of [importRequest, importError, importPhase])
    await rm(f, { force: true })
}

/**
 * Repairs a swap that stopped halfway, before anything else looks at the index. The script
 * moves the index aside, moves the new one in and then writes `.imported`: with the index
 * gone, the previous one goes back; with a new one in place, the swap is marked done.
 */
export async function recoverSwap() {
  if (!existsSync(previousIndex) || existsSync(importDone)) return
  if (existsSync(index)) {
    await writeFile(importDone, '')
    return
  }
  await rename(previousIndex, index)
  if (existsSync(previousLatch)) await rename(previousLatch, latch)
}

/** Fulcrum has indexed from the new index: the previous one and the import's files go. */
export async function confirmImport() {
  await rm(previousIndex, { recursive: true, force: true })
  await rm(previousLatch, { force: true })
  await rm(importDir, { recursive: true, force: true })
}

/**
 * Undoes a swap Fulcrum could not use: the new index goes and the previous one comes back.
 * Returns whether there was a previous index to put back.
 */
export async function rollBackImport(): Promise<boolean> {
  await rm(index, { recursive: true, force: true })
  await rm(latch, { force: true })
  const restored = existsSync(previousIndex)
  if (restored) {
    await rename(previousIndex, index)
    if (existsSync(previousLatch)) await rename(previousLatch, latch)
  }
  await rm(importDir, { recursive: true, force: true })
  return restored
}

/** Whether there is anything a cancel would remove. */
export const importInProgress = () =>
  existsSync(importDir) || existsSync(previousIndex)

/**
 * Cancels the import while Fulcrum is not running: before the swap, its files are deleted;
 * after it, the previous index is put back. Returns whether the index changed.
 */
export async function cancelImport(): Promise<boolean> {
  await recoverSwap()
  if (existsSync(importDone)) {
    await rollBackImport()
    return true
  }
  await rm(importDir, { recursive: true, force: true })
  return false
}

export const formatBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${(n / 1e6).toFixed(0)} MB`
