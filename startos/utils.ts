import { T, healthFns } from '@start9labs/start-sdk'
import { sdk } from './sdk'
import {
  defaultDbMem,
  fulcrumConf,
  syncedDbMem,
} from './fileModels/fulcrum.conf'
import { storeJson } from './fileModels/store.json'
import { i18n } from './i18n'

export const electrumPort = 50001
export const mainHostId = 'main'
export const reindexRequest = sdk.volumes.main.subpath('reindex.request')

export const resetSyncState = async (effects: T.Effects) => {
  if (
    (await fulcrumConf.read((c) => c.db_mem).once()) === syncedDbMem() &&
    syncedDbMem() < defaultDbMem()
  ) {
    await fulcrumConf.merge(effects, { db_mem: defaultDbMem() })
  }
  await storeJson.merge(effects, { syncNotified: false })
}

// ---- Bounded health checks ----
// Ported from Paul Lamb's Fulcrum Pruned package (paulscode/fulcrum-pruned 8d8f84d, 1ab8316).

type Result = healthFns.HealthCheckResult

/** How long one run of a health check may take before it is treated as unanswered. */
export const CHECK_TIMEOUT_MS = 60_000

/** How many runs in a row may go unanswered while the check keeps showing its last real result. */
export const STALE_REPEATS = 2

/**
 * Wraps a health check's `fn` so a run that never returns cannot wedge it.
 *
 * start-sdk awaits `fn()` with no limit and only looks at its abort signal once `fn()` returns,
 * and a stop terms every check before the daemon it requires. One `fn()` that never returns
 * therefore freezes its check and later blocks every stop, update and restart. At most one run is
 * outstanding; a run that finishes after it was given up on keeps its result for the next call.
 */
export function bounded(
  fn: () => Result | Promise<Result>,
  onTimeout: () => Result,
  ms: number = CHECK_TIMEOUT_MS,
): () => Promise<Result> {
  let inFlight: Promise<Result> | null = null
  let abandoned: Promise<Result> | null = null
  let late: Result | null = null
  let last: Result | null = null
  let misses = 0

  return async () => {
    if (!inFlight && late) {
      const res = late
      late = null
      misses = 0
      last = res
      return res
    }
    if (!inFlight) {
      const run = Promise.resolve()
        .then(fn)
        .finally(() => {
          if (inFlight === run) inFlight = null
        })
      inFlight = run
      run.then(
        (res) => {
          if (abandoned === run) late = res
        },
        () => {},
      )
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    })
    const current = inFlight
    try {
      const res = await Promise.race([current, timedOut])
      if (res !== null) {
        if (abandoned === current) abandoned = late = null
        misses = 0
        last = res
        return res
      }
    } catch (e) {
      misses = 0
      last = null
      throw e
    } finally {
      clearTimeout(timer)
    }

    abandoned = current
    misses += 1
    console.warn(
      `health check run unanswered after ${ms / 1000}s (${misses} in a row)`,
    )
    if (last && misses <= STALE_REPEATS) return last
    return onTimeout()
  }
}

/** What a check shows when a run has not finished in time: starting, never failure. */
export const unanswered = (): Result => ({
  result: 'starting',
  message: i18n('This check has not finished after a minute'),
})
