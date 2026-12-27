import { existsSync } from 'fs'
import { mkdir, readdir, rename, rm, writeFile } from 'fs/promises'

// The index swap of Import Index Snapshot, as steps that can stop anywhere. Every directory that
// holds an index is only ever renamed; one that is no longer wanted is first renamed into the
// trash, and the trash is emptied last. A marker in snapshot-import/ says which operation is under
// way, so `recover` can finish it on the next start. Fulcrum never runs while `swap`, `rollBack`,
// `discard` or `recover` do; `confirm` runs beside it and only touches what Fulcrum no longer uses.
//
// No StartOS imports, so the test in tests/ can run it against a scratch directory.

export type Paths = ReturnType<typeof paths>

export const paths = (root: string) => {
  const dir = `${root}/snapshot-import`
  return {
    root,
    /** The index Fulcrum opens. */
    index: `${root}/fulc2_db`,
    /** Fulcrum's unclean-shutdown latch, beside the index. */
    latch: `${root}/latch`,
    /** The index in use before the swap, kept until Fulcrum indexes from the new one. */
    previous: `${root}/fulc2_db.previous`,
    /** What is waiting to be deleted. Never holds anything in use. */
    trash: `${root}/index-trash`,
    dir,
    /** The checked, unpacked index the import script leaves for the swap. */
    staged: `${dir}/staged`,
    request: `${dir}/.request`,
    source: `${dir}/.source`,
    sha256: `${dir}/.sha256`,
    cancel: `${dir}/.cancel`,
    error: `${dir}/.error`,
    phase: `${dir}/.phase`,
    total: `${dir}/.total`,
    download: `${dir}/dl`,
    /** Written by the script once `staged` is complete. */
    ready: `${dir}/.ready`,
    /** The swap has started. */
    swapping: `${dir}/.swapping`,
    /** The swap is done: Fulcrum is trying the new index. */
    trial: `${dir}/.trial`,
    /** The previous index is being put back. */
    rollingBack: `${dir}/.rollback`,
  }
}

/** Called before each step, so a test can stop the operation there. */
export type Step = (name: string) => void | Promise<void>
const noStep: Step = () => {}

let trashCount = 0
async function toTrash(p: Paths, path: string, step: Step) {
  if (!existsSync(path)) return
  await mkdir(p.trash, { recursive: true })
  await step(`trash ${path.slice(p.root.length + 1)}`)
  const name = `${path.split('/').pop()}.${Date.now()}.${process.pid}.${trashCount++}`
  await rename(path, `${p.trash}/${name}`)
}

/** Deletes what the trash holds. Safe at any time. */
export async function emptyTrash(p: Paths, step: Step = noStep) {
  for (const name of await readdir(p.trash).catch(() => [] as string[])) {
    await step(`delete trash ${name}`)
    await rm(`${p.trash}/${name}`, { recursive: true, force: true })
  }
  await rm(p.trash, { recursive: true, force: true })
}

/**
 * A latch makes Fulcrum treat its last run as unclean and undo the latest block, which it can do
 * on any index that has undo data. Written whenever the index changes under it, so neither the
 * new index nor a restored one is trusted to have been closed cleanly.
 */
async function setLatch(p: Paths, step: Step) {
  await step('latch')
  await writeFile(p.latch, '')
}

export type State =
  /** Nothing to do. */
  | 'none'
  /** Requested: the script downloads, checks and unpacks it. */
  | 'pending'
  /** Unpacked and checked, waiting for the swap. */
  | 'staged'
  /** The new index is in place and Fulcrum has not indexed from it yet. */
  | 'trial'

/** Where things stand, without changing anything. */
export function stateOf(p: Paths): State {
  if (existsSync(p.trial)) return 'trial'
  if (existsSync(p.ready) && existsSync(p.staged)) return 'staged'
  if (existsSync(p.request)) return 'pending'
  return 'none'
}

/**
 * Finishes whatever operation stopped halfway, then empties the trash. Run before Fulcrum
 * starts, and before any other operation.
 */
export async function recover(
  p: Paths,
  step: Step = noStep,
): Promise<State | 'rolled-back'> {
  if (existsSync(p.rollingBack)) {
    await finishRollBack(p, step)
    return 'rolled-back'
  }
  if (existsSync(p.swapping)) await finishSwap(p, step)
  // The last two steps of the swap.
  if (existsSync(p.trial) && existsSync(p.ready)) {
    await step('remove ready')
    await rm(p.ready, { force: true })
  }
  // A discard that stopped after the imported index went: finish it rather than let Fulcrum take
  // the empty index it would create for the import.
  if (
    existsSync(p.trial) &&
    !existsSync(p.index) &&
    !existsSync(p.previous) &&
    !existsSync(p.swapping)
  )
    await discard(p, step)
  // The swap only starts once `previous` is free, and every operation that ends a trial empties
  // it before it removes the trial marker: an index left there with no trial is the only copy of
  // one that was in use, and goes back if nothing else is in place.
  if (!existsSync(p.trial) && existsSync(p.previous)) {
    if (existsSync(p.index)) await toTrash(p, p.previous, step)
    else {
      await step('restore stray previous')
      await rename(p.previous, p.index)
    }
  }
  await emptyTrash(p, step)
  return stateOf(p)
}

/** Puts the staged index in place and keeps the one in use as `previous`. */
export async function swap(p: Paths, step: Step = noStep) {
  if (stateOf(p) !== 'staged') throw new Error('nothing staged to swap in')
  if (existsSync(p.previous)) throw new Error('fulc2_db.previous is in the way')
  await step('mark swapping')
  await writeFile(p.swapping, '')
  await finishSwap(p, step)
  await step('remove ready')
  await rm(p.ready, { force: true })
}

// Each step checks what is already done, so it repeats safely after a stop.
async function finishSwap(p: Paths, step: Step) {
  if (existsSync(p.staged)) {
    if (existsSync(p.index)) {
      // `previous` is free when the swap starts and nothing else fills it, so the index here
      // is the one in use.
      await step('move index aside')
      await rename(p.index, p.previous)
    }
    await step('move staged in')
    await rename(p.staged, p.index)
  }
  await setLatch(p, step)
  await step('mark trial')
  await writeFile(p.trial, '')
  await step('remove swapping')
  await rm(p.swapping, { force: true })
}

/** Fulcrum indexed from the new index: the previous one and the import's files go. */
export async function confirm(p: Paths, step: Step = noStep) {
  if (!existsSync(p.trial)) return
  await toTrash(p, p.previous, step)
  // Removes the trial marker and everything else of the import at once.
  await toTrash(p, p.dir, step)
  await emptyTrash(p, step)
}

/** Whether a trial can go back to the index used before it. */
export const canRollBack = (p: Paths) =>
  existsSync(p.trial) && existsSync(p.previous)

/** The new index goes and the previous one comes back. Only during a trial with a previous index. */
export async function rollBack(p: Paths, step: Step = noStep) {
  if (!canRollBack(p)) throw new Error('no previous index to go back to')
  await step('mark rollback')
  await writeFile(p.rollingBack, '')
  await finishRollBack(p, step)
}

async function finishRollBack(p: Paths, step: Step) {
  if (existsSync(p.previous)) {
    await toTrash(p, p.index, step)
    await step('restore previous')
    await rename(p.previous, p.index)
  }
  await setLatch(p, step)
  await toTrash(p, p.dir, step)
  await emptyTrash(p, step)
}

/**
 * Deletes an imported index that has nothing to go back to: Fulcrum then builds one from Bitcoin.
 * Only during a trial without a previous index.
 */
export async function discard(p: Paths, step: Step = noStep) {
  if (!existsSync(p.trial) || existsSync(p.previous))
    throw new Error('not a trial without a previous index')
  await toTrash(p, p.index, step)
  await toTrash(p, p.latch, step)
  await toTrash(p, p.dir, step)
  await emptyTrash(p, step)
}

/**
 * Reindex: the index, an index set aside and the import go. With `keepPending`, an import not
 * yet swapped in stays, for a discard while the importer may be writing to it.
 */
export async function discardAll(
  p: Paths,
  {
    keepPending = false,
    step = noStep,
  }: { keepPending?: boolean; step?: Step } = {},
) {
  if (!keepPending || existsSync(p.trial)) await toTrash(p, p.dir, step)
  await toTrash(p, p.previous, step)
  await toTrash(p, p.index, step)
  await toTrash(p, p.latch, step)
  await emptyTrash(p, step)
}

/** Drops an import that has not been swapped in: its request, download and staged index. */
export async function dropPending(p: Paths, step: Step = noStep) {
  if (
    existsSync(p.trial) ||
    existsSync(p.swapping) ||
    existsSync(p.rollingBack)
  )
    throw new Error('the import has already been swapped in')
  await toTrash(p, p.dir, step)
  await emptyTrash(p, step)
}

/**
 * Cancels the import while Fulcrum is stopped. Before the swap its files go; during the trial
 * the previous index comes back, or, with none, the imported one is deleted.
 */
export async function cancel(
  p: Paths,
  step: Step = noStep,
): Promise<'dropped' | 'rolled-back' | 'discarded'> {
  const state = await recover(p, step)
  if (state === 'rolled-back') return 'rolled-back'
  if (state === 'trial') {
    if (canRollBack(p)) {
      await rollBack(p, step)
      return 'rolled-back'
    }
    await discard(p, step)
    return 'discarded'
  }
  await dropPending(p, step)
  return 'dropped'
}
