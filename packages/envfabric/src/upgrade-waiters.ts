/**
 * Node upgrade waiter set: at most one in-flight waiter per node, settled only by a matching
 * commit heartbeat, timeout, cancel, or registry shutdown.
 */
import type { NodeUpgradeResult } from '@helmx/protocol'

interface UpgradeWaiter {
  attemptId: string
  targetVersion: string
  previousVersion: string
  resolve: (result: NodeUpgradeResult) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface UpgradeWaiterHandle {
  result: Promise<NodeUpgradeResult>
  cancel(reason?: Error): void
}

export class HelmxUpgradeBusyError extends Error {}
export class HelmxUpgradeTimeoutError extends Error {}
export class HelmxUpgradeCancelledError extends Error {}

export class UpgradeWaiterSet {
  readonly #waiters = new Map<string, UpgradeWaiter>()

  begin(nodeId: string, params: { attemptId: string; targetVersion: string; previousVersion: string; timeoutMs: number }): UpgradeWaiterHandle {
    if (this.#waiters.has(nodeId)) throw new HelmxUpgradeBusyError(`node ${nodeId} already has an in-flight upgrade waiter`)
    let resolve!: UpgradeWaiter['resolve']
    let reject!: UpgradeWaiter['reject']
    const result = new Promise<NodeUpgradeResult>((onResolve, onReject) => {
      resolve = onResolve
      reject = onReject
    })
    const cancel = (reason?: Error) => {
      if (this.#remove(nodeId, waiter)) {
        reject(reason ?? new HelmxUpgradeCancelledError(`node ${nodeId} upgrade wait cancelled`))
      }
    }
    const waiter: UpgradeWaiter = {
      attemptId: params.attemptId, targetVersion: params.targetVersion, previousVersion: params.previousVersion,
      resolve, reject,
      timer: setTimeout(() => cancel(new HelmxUpgradeTimeoutError(
        `node ${nodeId} upgrade to ${params.targetVersion} was not confirmed within ${params.timeoutMs}ms`,
      )), params.timeoutMs),
    }
    waiter.timer.unref()
    this.#waiters.set(nodeId, waiter)
    result.catch(() => undefined)
    return { result, cancel }
  }

  #remove(nodeId: string, waiter: UpgradeWaiter): boolean {
    if (this.#waiters.get(nodeId) !== waiter) return false
    clearTimeout(waiter.timer)
    return this.#waiters.delete(nodeId)
  }

  has(nodeId: string): boolean { return this.#waiters.has(nodeId) }

  applyCommit(nodeId: string, conn: { upgradeAttemptId?: string; version?: string }, commit: unknown): boolean {
    if (commit === null || typeof commit !== 'object' || Array.isArray(commit)) return false
    const { attemptId, version, previousVersion, pid } = commit as Record<string, unknown>
    if (
      typeof attemptId !== 'string' || !attemptId ||
      typeof version !== 'string' || !version ||
      typeof previousVersion !== 'string' || !previousVersion ||
      typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0
    ) return false
    if (conn.upgradeAttemptId !== attemptId || conn.version !== version) return false
    const waiter = this.#waiters.get(nodeId)
    if (!waiter) return true
    if (waiter.attemptId !== attemptId || waiter.targetVersion !== version || waiter.previousVersion !== previousVersion) return false
    this.#remove(nodeId, waiter)
    waiter.resolve({ ok: true, previousVersion, targetVersion: version, upgraded: true, pid })
    return true
  }

  rejectAll(reason: Error): void {
    for (const [nodeId, waiter] of this.#waiters) {
      this.#remove(nodeId, waiter)
      waiter.reject(reason)
    }
  }
}
