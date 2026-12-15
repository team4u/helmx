/**
 * Node upgrade waiter set: at most one in-flight waiter per node, settled only by a matching
 * commit heartbeat, timeout, cancel, or registry shutdown.
 */
import type { NodeUpgradeResult } from '@helmx/protocol'

interface UpgradeWaiter {
  nodeId: string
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
    const result = new Promise<NodeUpgradeResult>((resolve, reject) => {
      const waiter: UpgradeWaiter = {
        nodeId, attemptId: params.attemptId, targetVersion: params.targetVersion, previousVersion: params.previousVersion,
        resolve, reject,
        timer: setTimeout(() => {
          const w = this.#waiters.get(nodeId)
          if (w && w.attemptId === params.attemptId) {
            this.#waiters.delete(nodeId)
            w.reject(new HelmxUpgradeTimeoutError(`node ${nodeId} upgrade to ${params.targetVersion} was not confirmed within ${params.timeoutMs}ms`))
          }
        }, params.timeoutMs),
      }
      waiter.timer.unref?.()
      this.#waiters.set(nodeId, waiter)
    })
    result.catch(() => undefined)
    return {
      result,
      cancel: (reason?: Error) => {
        const w = this.#waiters.get(nodeId)
        if (!w || w.attemptId !== params.attemptId) return
        clearTimeout(w.timer)
        this.#waiters.delete(nodeId)
        w.reject(reason ?? new HelmxUpgradeCancelledError(`node ${nodeId} upgrade wait cancelled`))
      },
    }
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
    clearTimeout(waiter.timer)
    this.#waiters.delete(nodeId)
    waiter.resolve({ ok: true, previousVersion, targetVersion: version, upgraded: true, pid })
    return true
  }

  rejectAll(reason: Error): void {
    for (const [nodeId, w] of [...this.#waiters]) {
      clearTimeout(w.timer)
      this.#waiters.delete(nodeId)
      w.reject(reason)
    }
  }
}
