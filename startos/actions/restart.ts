import { T } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

/** Whether Fulcrum is running or on its way to it, once a start under way has settled. */
async function settledStatus(effects: T.Effects) {
  let status = await sdk.getStatus(effects).once()
  for (
    let i = 0;
    i < 60 && status?.desired.main === 'running' && !status.started;
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    status = await sdk.getStatus(effects).once()
  }
  return status
}

/** Whether the service is running (or restarting), so main picks up what an action leaves. */
export async function serviceRunning(effects: T.Effects): Promise<boolean> {
  const status = await settledStatus(effects)
  return (
    status?.desired.main === 'running' || status?.desired.main === 'restarting'
  )
}

/**
 * Restarts Fulcrum so main picks up what an action left on the volume. Returns false when the
 * service is stopped, in which case it is picked up on the next start.
 */
export async function restartForAction(effects: T.Effects): Promise<boolean> {
  const status = await settledStatus(effects)
  if (
    status?.desired.main !== 'running' &&
    status?.desired.main !== 'restarting'
  )
    return false
  await sdk.restart(effects)
  // A single restart requested mid-start is dropped; a second one is kept.
  if (!status.started) await sdk.restart(effects)
  return true
}
