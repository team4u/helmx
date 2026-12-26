/**
 * Fault-tolerant sequential Hub shutdown coordinator (shared by signal and control-channel stop paths).
 */
export interface ShutdownStep {
  readonly name: string
  readonly run: () => Promise<void> | void
}

export interface HubShutdownTargets {
  stopHeartbeat(): Promise<void> | void
  closeIngress(): Promise<void> | void
  closeApp(): Promise<void> | void
  closeHub(): Promise<void> | void
  stopUpdater?: () => Promise<void> | void
  closeControl?: () => Promise<void> | void
  onError?: (error: unknown, stepName: string) => void
  onFailure?: () => void
}

export async function runSequentialShutdownSteps(
  steps: readonly ShutdownStep[],
  onStepError?: (error: unknown, stepName: string) => void,
): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const step of steps) {
    try { await step.run() } catch (error) {
      errors.push(error)
      onStepError?.(error, step.name)
    }
  }
  return errors
}

type ShutdownSource = 'signal' | 'control' | 'startup-failure'

export function createHubShutdownCoordinator(
  targets: HubShutdownTargets,
): (source: ShutdownSource) => Promise<void> {
  let activeShutdown: Promise<void> | undefined
  return (source: ShutdownSource): Promise<void> => {
    if (activeShutdown !== undefined) return activeShutdown
    const steps: ShutdownStep[] = [
      { name: 'heartbeat', run: () => targets.stopHeartbeat() },
      { name: 'http-ingress', run: () => targets.closeIngress() },
      { name: 'app', run: () => targets.closeApp() },
      { name: 'http-hub', run: () => targets.closeHub() },
      ...(targets.stopUpdater ? [{ name: 'updater', run: targets.stopUpdater }] : []),
      ...(source === 'signal' && targets.closeControl ? [{ name: 'control', run: targets.closeControl }] : []),
    ]
    activeShutdown = (async () => {
      // Startup propagates the original boot failure after best-effort teardown.
      const startup = source === 'startup-failure'
      const errors = await runSequentialShutdownSteps(steps, startup ? undefined : targets.onError)
      if (!startup && errors.length) targets.onFailure?.()
    })()
    return activeShutdown
  }
}
