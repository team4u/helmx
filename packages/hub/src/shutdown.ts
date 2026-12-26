/**
 * Fault-tolerant sequential Hub shutdown coordinator (shared by signal and control-channel stop paths).
 */
type ShutdownAction = () => Promise<void> | void
export interface HubShutdownTargets {
  stopHeartbeat: ShutdownAction
  closeIngress: ShutdownAction
  closeApp: ShutdownAction
  closeHub: ShutdownAction
  stopUpdater?: ShutdownAction
  closeControl?: ShutdownAction
  onError?: (error: unknown, stepName: string) => void
  onFailure?: () => void
}

export async function runSequentialShutdownSteps(
  steps: readonly (readonly [name: string, run: ShutdownAction | undefined])[],
  onStepError?: (error: unknown, stepName: string) => void,
): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const [name, run] of steps) {
    try { if (run) await run() } catch (error) {
      errors.push(error)
      onStepError?.(error, name)
    }
  }
  return errors
}

type ShutdownSource = 'signal' | 'control' | 'startup-failure'

export function createHubShutdownCoordinator(
  targets: HubShutdownTargets,
): (source: ShutdownSource) => Promise<void> {
  let active: Promise<void> | undefined
  // Publish the promise before a shutdown step can re-enter via another source.
  return source => active ??= Promise.resolve().then(async () => {
    const startup = source === 'startup-failure'
    const errors = await runSequentialShutdownSteps([
      ['heartbeat', targets.stopHeartbeat],
      ['http-ingress', targets.closeIngress],
      ['app', targets.closeApp],
      ['http-hub', targets.closeHub],
      ['updater', targets.stopUpdater],
      ['control', source === 'signal' ? targets.closeControl : undefined],
    ], startup ? undefined : targets.onError)
    // Startup propagates the original boot failure after best-effort teardown.
    if (!startup && errors.length) targets.onFailure?.()
  })
}
