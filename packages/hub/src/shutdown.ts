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

export function createHubShutdownCoordinator(
  targets: HubShutdownTargets,
): (source: 'signal' | 'control') => Promise<void> {
  let activeShutdown: Promise<void> | undefined
  return (source: 'signal' | 'control'): Promise<void> => {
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
      if ((await runSequentialShutdownSteps(steps, targets.onError)).length > 0) targets.onFailure?.()
    })()
    return activeShutdown
  }
}
