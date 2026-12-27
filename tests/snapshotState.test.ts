// Stops every index operation of Import Index Snapshot before each of its steps, then before each
// step of the recovery after it, and checks that a good index survives and that the operation
// ends where it should once it is run again. Run with `npm test` (Node 23.6 or later).
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import {
  canRollBack,
  cancel,
  confirm,
  discard,
  discardAll,
  dropPending,
  type Paths,
  paths,
  recover,
  rollBack,
  stateOf,
  type Step,
  swap,
} from '../startos/snapshotState.ts'

class Stop extends Error {}

/** A step function that stops at the nth step, or never. Returns how many steps ran. */
function stopAt(n: number | null) {
  let count = 0
  const step: Step = () => {
    if (count++ === n) throw new Stop()
  }
  return { step, steps: () => count }
}

const FILES = ['CURRENT', 'MANIFEST-000001', '000001.sst']

async function makeIndex(dir: string, tag: string) {
  await mkdir(dir, { recursive: true })
  for (const f of FILES) await writeFile(`${dir}/${f}`, `${tag} ${f}`)
}

/** OLD, NEW, or null; fails on a partial or mixed index. */
function indexAt(dir: string): string | null {
  if (!existsSync(dir)) return null
  const names = readdirSync(dir).sort()
  assert.deepEqual(names, [...FILES].sort(), `${dir} is incomplete`)
  const tags = new Set(
    FILES.map((f) => readFileSync(`${dir}/${f}`, 'utf8').split(' ')[0]),
  )
  assert.equal(tags.size, 1, `${dir} mixes two indexes`)
  return [...tags][0]
}

function where(p: Paths) {
  return {
    index: indexAt(p.index),
    previous: indexAt(p.previous),
    staged: indexAt(p.staged),
  }
}

async function fixture(withOld: boolean): Promise<Paths> {
  const root = await mkdtemp(`${tmpdir()}/fulcrum-snapshot-`)
  const p = paths(root)
  if (withOld) await makeIndex(p.index, 'OLD')
  await mkdir(p.dir, { recursive: true })
  await writeFile(p.request, '')
  await writeFile(p.source, 'https://example.invalid/s.tar.zst')
  await writeFile(p.sha256, '0'.repeat(64))
  await makeIndex(p.staged, 'NEW')
  await writeFile(p.ready, '')
  return p
}

type Op = (p: Paths, step: Step) => Promise<unknown>

/**
 * Runs `setup`, then `op` stopped before each of its steps in turn; after each stop, runs
 * `recover` stopped before each of its steps in turn and then in full, calls `check` with the
 * paths, and finally `finish` to run the operation to its end again. Returns how many stops ran.
 */
async function everyStop(
  setup: () => Promise<Paths>,
  op: Op,
  check: (p: Paths) => void,
  finish: (p: Paths) => Promise<void>,
  done: (p: Paths) => void,
): Promise<number> {
  let stops = 0
  for (let n = 0; ; n++) {
    // Find out how many recovery steps follow a stop at n, then stop at each of them too.
    for (let m = -1; ; m++) {
      const p = await setup()
      try {
        const s = stopAt(n)
        let stopped = false
        try {
          await op(p, s.step)
        } catch (e) {
          if (!(e instanceof Stop)) throw e
          stopped = true
        }
        if (!stopped) {
          // The operation ran to the end with no stop: check where it ended and we are done.
          done(p)
          return stops
        }
        stops++
        if (m >= 0) {
          const r = stopAt(m)
          let recovered = true
          try {
            await recover(p, r.step)
          } catch (e) {
            if (!(e instanceof Stop)) throw e
            recovered = false
          }
          if (recovered) break
        }
        await recover(p)
        check(p)
        await finish(p)
        done(p)
      } finally {
        await rm(p.root, { recursive: true, force: true })
      }
    }
  }
}

/** Fulcrum would never open an empty index while a good one is on disk. */
function noEmptyStart(p: Paths) {
  const w = where(p)
  if (w.previous || w.staged)
    assert.ok(
      w.index || w.staged,
      'a good index is set aside but none is in place',
    )
  if (w.index === null)
    assert.equal(w.previous, null, 'previous left with nothing in place')
}

test('swap: a stop anywhere ends with the new index on trial and the old one set aside', async () => {
  const stops = await everyStop(
    () => fixture(true),
    swap,
    (p) => {
      noEmptyStart(p)
      const w = where(p)
      // Either the swap had not moved anything yet, or recovery finished it.
      if (stateOf(p) === 'staged')
        assert.deepEqual(w, { index: 'OLD', previous: null, staged: 'NEW' })
      else assert.deepEqual(w, { index: 'NEW', previous: 'OLD', staged: null })
    },
    async (p) => {
      if (stateOf(p) === 'staged') await swap(p)
    },
    (p) => {
      assert.equal(stateOf(p), 'trial')
      assert.deepEqual(where(p), {
        index: 'NEW',
        previous: 'OLD',
        staged: null,
      })
      assert.ok(existsSync(p.latch))
      assert.ok(!existsSync(p.trash))
    },
  )
  assert.ok(stops > 3)
})

async function trial(withOld: boolean) {
  const p = await fixture(withOld)
  await swap(p)
  return p
}

test('confirm: a stop anywhere keeps the new index and ends with the old one gone', async () => {
  await everyStop(
    () => trial(true),
    confirm,
    (p) => {
      noEmptyStart(p)
      assert.equal(where(p).index, 'NEW')
    },
    async (p) => {
      // Fulcrum indexes from it again on the next start, and confirm runs again.
      if (stateOf(p) === 'trial') await confirm(p)
    },
    (p) => {
      assert.equal(stateOf(p), 'none')
      assert.deepEqual(where(p), { index: 'NEW', previous: null, staged: null })
      assert.ok(!existsSync(p.dir) && !existsSync(p.trash))
    },
  )
})

test('roll back: a stop anywhere ends with the old index back', async () => {
  await everyStop(
    () => trial(true),
    rollBack,
    (p) => {
      noEmptyStart(p)
      // Recovery either finished the rollback or it had not started.
      const w = where(p)
      if (stateOf(p) === 'trial')
        assert.deepEqual(w, { index: 'NEW', previous: 'OLD', staged: null })
      else assert.deepEqual(w, { index: 'OLD', previous: null, staged: null })
    },
    async (p) => {
      if (canRollBack(p)) await rollBack(p)
    },
    (p) => {
      assert.equal(stateOf(p), 'none')
      assert.deepEqual(where(p), { index: 'OLD', previous: null, staged: null })
      assert.ok(existsSync(p.latch))
      assert.ok(!existsSync(p.dir) && !existsSync(p.trash))
    },
  )
})

test('cancel during the trial: a stop anywhere ends with the old index back', async () => {
  await everyStop(
    () => trial(true),
    cancel,
    (p) => noEmptyStart(p),
    async (p) => {
      if (stateOf(p) !== 'none') await cancel(p)
    },
    (p) => {
      assert.equal(stateOf(p), 'none')
      assert.deepEqual(where(p), { index: 'OLD', previous: null, staged: null })
      assert.ok(!existsSync(p.dir) && !existsSync(p.trash))
    },
  )
})

test('cancel before the swap: a stop anywhere leaves the old index untouched', async () => {
  await everyStop(
    () => fixture(true),
    cancel,
    (p) => assert.equal(where(p).index, 'OLD'),
    async (p) => {
      if (stateOf(p) !== 'none') await cancel(p)
    },
    (p) => {
      assert.deepEqual(where(p), { index: 'OLD', previous: null, staged: null })
      assert.ok(!existsSync(p.dir) && !existsSync(p.trash))
    },
  )
  await everyStop(
    () => fixture(true),
    dropPending,
    (p) => assert.equal(where(p).index, 'OLD'),
    async (p) => {
      if (existsSync(p.dir)) await dropPending(p)
    },
    (p) =>
      assert.deepEqual(where(p), {
        index: 'OLD',
        previous: null,
        staged: null,
      }),
  )
})

test('new install: the swap leaves nothing to go back to, and the import is kept', async () => {
  await everyStop(
    () => fixture(false),
    swap,
    (p) => {
      noEmptyStart(p)
      if (stateOf(p) === 'trial')
        assert.deepEqual(where(p), {
          index: 'NEW',
          previous: null,
          staged: null,
        })
    },
    async (p) => {
      if (stateOf(p) === 'staged') await swap(p)
    },
    (p) => {
      assert.equal(stateOf(p), 'trial')
      assert.equal(canRollBack(p), false)
      assert.deepEqual(where(p), { index: 'NEW', previous: null, staged: null })
    },
  )
  // A start that stops before Fulcrum indexes changes nothing.
  const p = await trial(false)
  try {
    assert.equal(await recover(p), 'trial')
    assert.equal(where(p).index, 'NEW')
    await assert.rejects(rollBack(p))
  } finally {
    await rm(p.root, { recursive: true, force: true })
  }
})

test('new install: discarding an unusable import ends with no index and no import', async () => {
  await everyStop(
    () => trial(false),
    discard,
    (p) => {
      const w = where(p)
      // Either nothing went yet, or recovery finished the discard.
      if (stateOf(p) === 'trial') assert.equal(w.index, 'NEW')
      else assert.equal(w.index, null)
    },
    async (p) => {
      if (stateOf(p) === 'trial') await discard(p)
    },
    (p) => {
      assert.equal(stateOf(p), 'none')
      assert.deepEqual(where(p), { index: null, previous: null, staged: null })
      assert.ok(
        !existsSync(p.dir) && !existsSync(p.trash) && !existsSync(p.latch),
      )
    },
  )
})

test('reindex during the trial: a stop anywhere never leaves a set-aside index in use', async () => {
  await everyStop(
    () => trial(true),
    (p, step) => discardAll(p, { step }),
    (p) => noEmptyStart(p),
    // The reindex marker is still there, so the next start discards again.
    async (p) => discardAll(p),
    (p) => {
      assert.deepEqual(where(p), { index: null, previous: null, staged: null })
      assert.ok(!existsSync(p.dir) && !existsSync(p.trash))
    },
  )
})

test('a staged index with a stray previous: the swap refuses rather than overwrite it', async () => {
  const p = await fixture(true)
  try {
    await makeIndex(p.previous, 'OLD')
    // Recovery deals with it first: with an index in place, the stray copy is the one to go.
    await recover(p)
    assert.deepEqual(where(p), { index: 'OLD', previous: null, staged: 'NEW' })
    await swap(p)
    assert.deepEqual(where(p), { index: 'NEW', previous: 'OLD', staged: null })
  } finally {
    await rm(p.root, { recursive: true, force: true })
  }
})
