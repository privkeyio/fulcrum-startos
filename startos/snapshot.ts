import { existsSync } from 'fs'
import { readdir, readFile, rm, stat } from 'fs/promises'
import { sdk } from './sdk'
import { rest } from './node'
import { paths } from './snapshotState'

// Import Index Snapshot: the action leaves a request in `snapshot-import/`. While Fulcrum keeps
// serving from its current index, the `importer` daemon runs the script below in the tools image:
// it downloads the archive, checks it against the SHA-256 the user gave, unpacks and checks it,
// and leaves the index in `snapshot-import/staged` with a `.ready` marker. Once Bitcoin is synced,
// the service restarts, and before Fulcrum starts the swap puts the staged index in place and
// keeps the one in use as `fulc2_db.previous` (snapshotState.ts). Fulcrum is offline only for that
// restart and while it catches up from the snapshot. Once it indexes a block from the new index,
// the previous one is deleted; if it cannot open the new index, the previous one goes back.

export const snapshot = paths(sdk.volumes.main.path)

/** Free space the import always leaves on the volume, in bytes. */
export const RESERVE_BYTES = 10_000_000_000
/** The largest .torrent file accepted: a 200 GB archive in 16 MiB pieces needs about 250 kB. */
const MAX_TORRENT_BYTES = 10_000_000

/** The script run in the tools image, with the main volume at /data. It always exits 0. */
export const importScript = `set -u -o pipefail
D=/data/snapshot-import
RESERVE=${RESERVE_BYTES}
CHILD=
# The download and the unpack run in their own process group (see guarded), which a SIGTERM to
# this shell does not reach: stop it here, and leave the files for the next start to resume.
trap '[ -n "$CHILD" ] && kill -TERM -- "-$CHILD" 2>/dev/null; exit 0' TERM INT
phase() { printf '%s' "$1" > "$D/.phase"; echo "snapshot import: $1"; }
fail() { echo "snapshot import failed: $1"; rm -rf "$D/x"; printf '%s' "$1" > "$D/.error"; exit 0; }
cancelled() { echo "snapshot import: cancelled"; rm -rf "$D/x"; exit 0; }
avail() { df -B1 --output=avail /data | tail -1 | tr -d ' '; }
gb() { awk -v b="$1" 'BEGIN { printf "%.1f GB", b / 1e9 }'; }
# A size from the network is only used if it is plain digits, and never reaches $(( )) otherwise:
# bash runs command substitutions inside arithmetic. Anything else counts as unknown.
size() { [[ "$1" =~ ^[0-9]{1,15}$ ]] && printf '%s' "$((10#$1))"; }
# https only, also after a redirect.
CURL=(curl --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 30)
# Runs a command in its own process group and stops the whole group if free space drops below the
# reserve (returns 99) or the import is cancelled (returns 98).
guarded() {
  setsid "$@" &
  CHILD=$!
  local rc
  while kill -0 "$CHILD" 2>/dev/null; do
    if [ -e "$D/.cancel" ]; then rc=98; elif [ "$(avail)" -lt "$RESERVE" ]; then rc=99; else rc=; fi
    if [ -n "$rc" ]; then
      kill -TERM -- "-$CHILD" 2>/dev/null
      wait "$CHILD"
      CHILD=
      return "$rc"
    fi
    sleep 2
  done
  wait "$CHILD"
  rc=$?
  CHILD=
  # Filled up between two looks: the same as being stopped for it.
  if [ "$rc" != 0 ] && [ "$(avail)" -lt "$RESERVE" ]; then return 99; fi
  return "$rc"
}
nospace() {
  rm -rf "$D/x" "$D/dl" "$D/.downloaded" "$D/.total" "$D/.checked"
  fail "free space fell below $(gb "$RESERVE") while $1, so it was stopped and its files were deleted. Free some space and run the action again."
}
stopped() {
  [ "$1" = 98 ] && cancelled
  [ "$1" = 99 ] && nospace "$2"
}
[ -e "$D/.cancel" ] && cancelled
[ -e "$D/.ready" ] && exit 0
SRC=$(cat "$D/.source")
SUM=$(tr 'A-F' 'a-f' < "$D/.sha256")
# A download is kept for the same source only. The files that describe it stay outside dl/, where a
# torrent cannot write a file of the same name.
if [ "$(cat "$D/.src" 2>/dev/null)" != "$SRC" ]; then
  rm -rf "$D/dl" "$D/.downloaded" "$D/.total" "$D/.checked" "$D/meta.torrent"
fi
F=$(cat "$D/.downloaded" 2>/dev/null)
# A finished download whose archive has since gone: start it again rather than fail every time.
if [ -n "$F" ] && [ ! -f "$F" ]; then
  echo "snapshot import: the downloaded archive is missing, downloading it again"
  rm -rf "$D/dl" "$D/.downloaded" "$D/.total" "$D/.checked"
  F=
fi
mkdir -p "$D/dl"
printf '%s' "$SRC" > "$D/.src"
if [ -z "$F" ]; then
  phase downloading
  TOTAL=
  RANGES=
  case "$SRC" in
    magnet:*) ;;
    *.torrent|*.torrent\\?*)
      rm -f "$D/meta.torrent"
      guarded "\${CURL[@]}" --max-time 300 --max-filesize ${MAX_TORRENT_BYTES} -o "$D/meta.torrent" "$SRC"
      rc=$?
      stopped "$rc" "downloading the .torrent"
      [ "$rc" = 0 ] || fail "the .torrent file could not be downloaded (curl exit code $rc)"
      # A bencoded dictionary with an info key, and nothing aria2 would take for a metalink.
      [ "$(stat -c %s "$D/meta.torrent")" -le ${MAX_TORRENT_BYTES} ] && [ "$(head -c 1 "$D/meta.torrent")" = d ] \\
        && grep -qa '4:infod' "$D/meta.torrent" || fail "the file at that URL is not a .torrent"
      LEN=$(aria2c -S "$D/meta.torrent" 2>/dev/null | sed -n 's/^Total Length: .*(\\([0-9,]*\\)).*/\\1/p' | tr -d ',' | head -1)
      [ -n "$LEN" ] || fail "the file at that URL is not a .torrent"
      TOTAL=$(size "$LEN")
      ;;
    *)
      HEAD=$("\${CURL[@]}" -I --max-time 60 "$SRC" | tr -d '\\r')
      TOTAL=$(size "$(printf '%s\\n' "$HEAD" | awk 'tolower($1) == "content-length:" { v = $2 } END { print v }')")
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
      # -T reads the file as a torrent only; aria2 would otherwise also accept a metalink.
      if [ -f "$D/meta.torrent" ]; then T=(-T "$D/meta.torrent"); else T=("$SRC"); fi
      guarded aria2c --dir="$D/dl" --seed-time=0 --follow-torrent=mem --follow-metalink=false \\
        --file-allocation=none --auto-file-renaming=false --allow-overwrite=true --bt-stop-timeout=1800 \\
        --summary-interval=300 --console-log-level=warn --max-upload-limit=1M "\${T[@]}"
      rc=$?
      stopped "$rc" "downloading"
      [ "$rc" = 0 ] || fail "the BitTorrent download did not complete"
      ;;
    *)
      rc=1
      for try in 1 2 3 4 5 6; do
        # Without range support a resume would append the whole file again, so start over.
        if [ "$RANGES" = bytes ]; then RESUME=(--continue-at -); else RESUME=(); rm -f "$D/dl/snapshot"; fi
        guarded "\${CURL[@]}" --speed-limit 1024 --speed-time 300 "\${RESUME[@]}" -o "$D/dl/snapshot" "$SRC"
        rc=$?
        stopped "$rc" "downloading"
        [ "$rc" = 0 ] && break
        # 1: a redirect away from https. 3: a malformed URL. Neither gets better with a retry.
        if [ "$rc" = 1 ] || [ "$rc" = 3 ]; then break; fi
        # 33: the server refused the range after all. Drop the partial file and download it whole.
        if [ "$rc" = 33 ]; then RANGES=none; fi
        echo "snapshot import: the download stopped (curl $rc), retrying"
        sleep 10
      done
      [ "$rc" = 0 ] || fail "the https download did not complete (curl exit code $rc)"
      ;;
  esac
  F=$(find "$D/dl" -type f ! -name '*.aria2' -printf '%s %p\\n' | sort -n | tail -1 | cut -d' ' -f2-)
  [ -n "$F" ] || fail "the download left no file"
  printf '%s' "$F" > "$D/.downloaded"
fi
phase verifying
# The hash of an unchanged archive is not computed twice: a mistyped SHA-256 costs one more run of
# the action, not the download or another pass over it.
KEY="$(stat -c '%s %Y' "$F") $F"
GOT=
if [ "$(sed -n 1p "$D/.checked" 2>/dev/null)" = "$KEY" ]; then GOT=$(sed -n 2p "$D/.checked"); fi
if ! [[ "$GOT" =~ ^[0-9a-f]{64}$ ]]; then
  rm -f "$D/.checked" "$D/.sum"
  guarded bash -c 'sha256sum "$1" > "$2"' _ "$F" "$D/.sum"
  rc=$?
  stopped "$rc" "checking the SHA-256"
  [ "$rc" = 0 ] || fail "the downloaded archive could not be read"
  GOT=$(cut -d' ' -f1 "$D/.sum")
  rm -f "$D/.sum"
  printf '%s\\n%s\\n' "$KEY" "$GOT" > "$D/.checked"
fi
if [ "$GOT" != "$SUM" ]; then
  fail "its SHA-256 is $GOT, not $SUM. The download is kept: if the SHA-256 was mistyped, run Import Index Snapshot again with the same source and the right one, and nothing is downloaded again. Cancel Snapshot Import deletes it."
fi
phase extracting
rm -rf "$D/x" "$D/staged"
mkdir -p "$D/x"
case "$(head -c 4 "$F" | od -An -tx1 | tr -d ' \\n')" in
  28b52ffd) guarded bash -c 'zstd -d -c "$1" | tar -x --no-same-owner -C "$2"' _ "$F" "$D/x" ;;
  1f8b*) guarded tar -xz --no-same-owner -f "$F" -C "$D/x" ;;
  *) guarded tar -x --no-same-owner -f "$F" -C "$D/x" ;;
esac
rc=$?
stopped "$rc" "unpacking"
[ "$rc" = 0 ] || fail "the archive could not be unpacked (zstd, gzip or plain tar)"
DB=$(find "$D/x" -maxdepth 4 -type d -name fulc2_db | head -1)
[ -n "$DB" ] || fail "the archive holds no fulc2_db directory"
# Only plain files and directories: a link or a device in the index could reach outside it.
BAD=$(find "$DB" ! -type f ! -type d -print -quit)
[ -z "$BAD" ] || fail "the archive's fulc2_db holds something other than files and directories (\${BAD#"$D/x/"})"
# A RocksDB database: CURRENT names a manifest that is there. An empty directory is not an index.
M=$(head -c 64 "$DB/CURRENT" 2>/dev/null | tr -d '\\n')
case "$M" in MANIFEST-[0-9]*) ;; *) M= ;; esac
[ -n "$M" ] && [ -f "$DB/$M" ] || fail "the archive's fulc2_db is not a Fulcrum database (no CURRENT and manifest)"
mv "$DB" "$D/staged" || fail "the unpacked index could not be moved into place"
sync
printf '' > "$D/.ready"
rm -rf "$D/x" "$D/dl" "$D/.downloaded" "$D/.total" "$D/.checked" "$D/.src" "$D/meta.torrent"
phase ready
`

export type ImportState =
  | { phase: 'downloading'; bytes: number; total: number | null }
  | { phase: 'verifying' | 'extracting' | 'ready' | 'opening' }
  | null

/** Bytes on disk under the download directory: a torrent writes a sparse file. */
async function bytesOnDisk(dir: string): Promise<number> {
  let total = 0
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (name.endsWith('.aria2')) continue
    const st = await stat(`${dir}/${name}`).catch(() => null)
    if (st?.isFile()) total += st.blocks * 512
    else if (st?.isDirectory()) total += await bytesOnDisk(`${dir}/${name}`)
  }
  return total
}

/** The import under way, for Sync Progress, or null. */
export async function importState(): Promise<ImportState> {
  if (existsSync(snapshot.trial)) return { phase: 'opening' }
  if (existsSync(snapshot.ready)) return { phase: 'ready' }
  if (
    !existsSync(snapshot.request) ||
    existsSync(snapshot.error) ||
    existsSync(snapshot.cancel)
  )
    return null
  const phase = (await readFile(snapshot.phase, 'utf8').catch(() => '')).trim()
  if (phase === 'verifying' || phase === 'extracting') return { phase }
  const total = Number(await readFile(snapshot.total, 'utf8').catch(() => ''))
  // Blocks on disk round up, so a finished download can show a little over its size.
  const bytes = await bytesOnDisk(snapshot.download)
  return {
    phase: 'downloading',
    bytes: total > 0 ? Math.min(bytes, total) : bytes,
    total: total > 0 ? total : null,
  }
}

/** Whether the script has work to do: requested, not finished, failed or cancelled. */
export const importPending = () =>
  existsSync(snapshot.request) &&
  !existsSync(snapshot.ready) &&
  !existsSync(snapshot.trial) &&
  !existsSync(snapshot.swapping) &&
  !existsSync(snapshot.rollingBack) &&
  !existsSync(snapshot.error) &&
  !existsSync(snapshot.cancel)

/** The error the script stopped on, if it did. */
export const importError = async () =>
  existsSync(snapshot.error)
    ? (await readFile(snapshot.error, 'utf8').catch(() => '')).trim()
    : null

/** Clears a failed request; the download is kept for a retry with the same source. */
export async function clearFailedImport() {
  for (const f of [snapshot.request, snapshot.error, snapshot.phase])
    await rm(f, { force: true })
}

/** Whether an import has been asked for and not finished, failed or been cancelled. */
export const importUnderWay = () =>
  existsSync(snapshot.request) ||
  existsSync(snapshot.ready) ||
  existsSync(snapshot.trial) ||
  existsSync(snapshot.swapping) ||
  existsSync(snapshot.rollingBack) ||
  existsSync(snapshot.previous)

/** Whether there is anything a cancel would remove. */
export const importInProgress = () =>
  existsSync(snapshot.dir) || existsSync(snapshot.previous)

/**
 * Whether Bitcoin has validated every block it knows of. The swap waits for it: on a node still
 * below the snapshot's height, Fulcrum would take the difference for a reorg and undo blocks of
 * the imported index. The usual initialblockdownload flag stays set on a chain with slow blocks,
 * so it is not used.
 */
export async function nodeSynced(address: string | null): Promise<boolean> {
  if (!address) return false
  try {
    const { blocks, headers } = await rest<{
      blocks?: unknown
      headers?: unknown
    }>(address, 'chaininfo.json')
    return (
      typeof blocks === 'number' &&
      typeof headers === 'number' &&
      blocks > 0 &&
      blocks >= headers
    )
  } catch {
    return false
  }
}

export const formatBytes = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(0)} MB`
      : `${Math.ceil(n / 1e3)} kB`
