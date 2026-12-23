import { T } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

/**
 * Restarts Fulcrum so main picks up what an action left on the volume. Returns false when the
 * service is stopped, in which case it is picked up on the next start.
 */
export async function restartForAction(effects: T.Effects): Promise<boolean> {
  let status = await sdk.getStatus(effects).once()
  for (
    let i = 0;
    i < 60 && status?.desired.main === 'running' && !status.started;
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    status = await sdk.getStatus(effects).once()
  }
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
