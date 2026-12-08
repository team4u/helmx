/**
 * pipe-table.ts: cross-node bidirectional pipe process registration table backed by `StreamTable`.
 *
 * Tracks `detachable` alongside pending/active entries so `hasBlockingForNode` excludes
 * reconnectable observation/control pipes from blocking node upgrades.
 */
import type { Duplex } from 'node:stream'
import type { HelmxError } from '@helmx/protocol'
import { StreamTable, type StreamFinalizeErrors } from './stream-table.js'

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

/** Normalize explicit failure from node-side `nodePipeOpen` RPC into a Hub `HelmxError` code/status. */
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

export class PipeTable {
  readonly #table = new StreamTable<PendingPipe, ActivePipe>()

  addPending(pending: PendingPipe): void {
    this.#table.addPending(pending.pipeId, pending)
  }

  getPending(pipeId: string): PendingPipe | undefined {
    return this.#table.getPending(pipeId)
  }

  dropPending(pipeId: string): void {
    this.#table.dropPending(pipeId)
  }

  rejectPending(pipeId: string, error: HelmxError): void {
    this.#table.rejectPending(pipeId, error)
  }

  /** Transition a pending pipe to active and unregister automatically on duplex close. */
  activate(pipeId: string, nodeId: string, detachable: boolean, duplex: Duplex): void {
    this.#table.activate(pipeId, { pipeId, nodeId, detachable, duplex })
  }

  /** Gateway Duplex handoff after `acceptPipe` passed; destroys stream if pending already settled. */
  grant(pipeId: string, duplex: Duplex): void {
    this.#table.grant(pipeId, duplex)
  }

  /**
   * Bulk settle matching entries: reject pending entries first, then destroy active duplexes with an
   * explicit error (`node_pipe_closed`) so consumers never mistake transport loss for clean EOF.
   */
  finalize(match: (nodeId: string) => boolean, errors: StreamFinalizeErrors): void {
    this.#table.finalize(match, errors)
  }

  /** Whether the node currently owns any non-detachable (blocking) pending or active pipes. */
  hasBlockingForNode(nodeId: string): boolean {
    return this.#table.some((entry) => entry.nodeId === nodeId && !entry.detachable)
  }

  /** Whether the node currently owns any pending or active pipes (including detachable). */
  hasAnyForNode(nodeId: string): boolean {
    return this.#table.some((entry) => entry.nodeId === nodeId)
  }

  /** Diagnostic / test-only helper: pending, active, and blocking counts. */
  counts(): { pending: number; active: number; blocking: number } {
    return {
      ...this.#table.size(),
      blocking: this.#table.countMatching((entry) => !entry.detachable),
    }
  }
}
