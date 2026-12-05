/**
 * pipe-table.ts: cross-node bidirectional pipe process registration table (isomorphic to `tunnel-table.ts`).
 *
 * Responsibilities:
 * - Tracks `pending` pipes awaiting `/ws/node-pipe` first-frame hello authentication and `active`
 *   pipes backed by established WS `Duplex` streams;
 * - Tracks per-pipe `epoch` (revocation generation) and `detachable` flag so `hasBlockingForNode`
 *   excludes reconnectable observation/control pipes (`detachable === true`) from blocking upgrades;
 * - Settles matching entries in bulk via `finalize` on node disconnect/replacement or registry shutdown,
 *   calling `duplex.destroy(HelmxError('node_pipe_closed'))` on active streams so disconnects never
 *   masquerade as clean EOF.
 */
import type { Duplex } from 'node:stream'
import { HelmxError } from '@helmx/protocol'

export interface PendingPipe {
  pipeId: string
  nodeId: string
  /** Node revocation epoch at creation; invalidated immediately on eviction/replacement. */
  epoch: number
  /** Reconnectable control/observation pipe: excluded from blocking pipe count for upgrades. */
  detachable: boolean
  timeoutMs: number
  timer: NodeJS.Timeout
  grant: (duplex: Duplex) => void
  reject: (error: HelmxError) => void
  settled: boolean
}

interface ActivePipe {
  pipeId: string
  nodeId: string
  detachable: boolean
  duplex: Duplex
}

/**
 * Normalize explicit failure from node-side `nodePipeOpen` RPC into a Hub `HelmxError` code/status.
 */
export function pipeRpcFailureOf(errorCode: string): { code: string; status: number } {
  switch (errorCode) {
    case 'timeout':
      return { code: 'node_pipe_timeout', status: 504 }
    case 'aborted':
      return { code: 'aborted', status: 499 }
    case 'node_draining':
      return { code: 'node_draining', status: 503 }
    case 'invalid':
      return { code: 'validation_error', status: 400 }
    case 'not_supported':
      return { code: 'node_capability_unsupported', status: 501 }
    case 'spawn_error':
      return { code: 'node_pipe_spawn_failed', status: 502 }
    default:
      return { code: 'node_pipe_open_failed', status: 502 }
  }
}

interface PipeFinalizeErrors {
  pending: (nodeId: string, pipeId: string) => HelmxError
  active: (nodeId: string, pipeId: string) => HelmxError
}

export class PipeTable {
  readonly #pending = new Map<string, PendingPipe>()
  readonly #active = new Map<string, ActivePipe>()

  addPending(pending: PendingPipe): void {
    this.#pending.set(pending.pipeId, pending)
  }

  getPending(pipeId: string): PendingPipe | undefined {
    return this.#pending.get(pipeId)
  }

  dropPending(pipeId: string): void {
    this.#pending.delete(pipeId)
  }

  rejectPending(pipeId: string, error: HelmxError): void {
    this.#pending.get(pipeId)?.reject(error)
  }

  /** Transition a pending pipe to active and unregister automatically on duplex close. */
  activate(pipeId: string, nodeId: string, detachable: boolean, duplex: Duplex): void {
    this.#pending.delete(pipeId)
    this.#active.set(pipeId, { pipeId, nodeId, detachable, duplex })
    duplex.once('close', () => {
      if (this.#active.get(pipeId)?.duplex === duplex) {
        this.#active.delete(pipeId)
      }
    })
  }

  /** Gateway Duplex handoff after `acceptPipe` passed; destroys stream if pending already settled. */
  grant(pipeId: string, duplex: Duplex): void {
    const pending = this.#pending.get(pipeId)
    if (pending === undefined) {
      duplex.destroy()
      return
    }
    pending.grant(duplex)
  }

  /**
   * Bulk settle matching entries: reject pending entries first, then destroy active duplexes with an
   * explicit error (`node_pipe_closed`) so consumers never mistake transport loss for clean EOF.
   */
  finalize(match: (nodeId: string) => boolean, errors: PipeFinalizeErrors): void {
    for (const [pipeId, pending] of [...this.#pending]) {
      if (!match(pending.nodeId)) continue
      this.#pending.delete(pipeId)
      pending.reject(errors.pending(pending.nodeId, pipeId))
    }
    for (const [pipeId, active] of [...this.#active]) {
      if (!match(active.nodeId)) continue
      this.#active.delete(pipeId)
      active.duplex.destroy(errors.active(active.nodeId, pipeId))
    }
  }

  /** Whether the node currently owns any non-detachable (blocking) pending or active pipes. */
  hasBlockingForNode(nodeId: string): boolean {
    for (const pending of this.#pending.values()) {
      if (pending.nodeId === nodeId && !pending.detachable) return true
    }
    for (const active of this.#active.values()) {
      if (active.nodeId === nodeId && !active.detachable) return true
    }
    return false
  }

  /** Whether the node currently owns any pending or active pipes (including detachable). */
  hasAnyForNode(nodeId: string): boolean {
    for (const pending of this.#pending.values()) {
      if (pending.nodeId === nodeId) return true
    }
    for (const active of this.#active.values()) {
      if (active.nodeId === nodeId) return true
    }
    return false
  }

  /** Diagnostic / test-only helper: pending, active, and blocking counts. */
  counts(): { pending: number; active: number; blocking: number } {
    let blocking = 0
    for (const pending of this.#pending.values()) {
      if (!pending.detachable) blocking += 1
    }
    for (const active of this.#active.values()) {
      if (!active.detachable) blocking += 1
    }
    return { pending: this.#pending.size, active: this.#active.size, blocking }
  }
}
