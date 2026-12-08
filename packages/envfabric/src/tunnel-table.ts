/**
 * tunnel-table.ts: node passthrough tunnel registration table backed by `StreamTable`.
 */
import type { Duplex } from 'node:stream'
import type { HelmxError } from '@helmx/protocol'
import { StreamTable, type StreamFinalizeErrors } from './stream-table.js'

/** In-flight tunnel registration (created by `openTunnel`, awaiting dedicated gateway first-frame auth). */
export interface PendingTunnel {
  tunnelId: string
  nodeId: string
  /** Undo epoch at creation; invalidated immediately if the node is evicted or replaced. */
  epoch: number
  timeoutMs: number
  timer: NodeJS.Timeout
  /** Called by gateway after auth succeeds to hand off the Duplex (fills stream and settles pending). */
  grant: (duplex: Duplex) => void
  reject: (error: HelmxError) => void
  settled: boolean
}

/** Established tunnel: Duplex held by the registry and actively destroyed on node replacement or shutdown. */
interface ActiveTunnel {
  tunnelId: string
  nodeId: string
  duplex: Duplex
}

/**
 * Normalize explicit failure from node-side tunnel RPC: maps `result.error.code` -> HelmxError
 * code/status (`timeout` 504 / `aborted` 499 / `node_draining` 503 / all others 502).
 */
export function tunnelRpcFailureOf(errorCode: string): { code: string; status: number } {
  switch (errorCode) {
    case 'timeout':
      return { code: 'node_tunnel_timeout', status: 504 }
    case 'aborted':
      return { code: 'aborted', status: 499 }
    case 'node_draining':
      return { code: 'node_draining', status: 503 }
    default:
      return { code: 'node_tunnel_connect_failed', status: 502 }
  }
}

export class TunnelTable {
  readonly #table = new StreamTable<PendingTunnel, ActiveTunnel>()

  addPending(pending: PendingTunnel): void {
    this.#table.addPending(pending.tunnelId, pending)
  }

  getPending(tunnelId: string): PendingTunnel | undefined {
    return this.#table.getPending(tunnelId)
  }

  /** Remove an in-flight entry (pending settlement failure path; unconditional delete). */
  dropPending(tunnelId: string): void {
    this.#table.dropPending(tunnelId)
  }

  /** Reject an in-flight entry explicitly (gateway lost its socket after auth); no-op when absent or already settled. */
  rejectPending(tunnelId: string, error: HelmxError): void {
    this.#table.rejectPending(tunnelId, error)
  }

  /** Success settlement path: remove from pending, register active, and unregister on duplex close. */
  activate(tunnelId: string, nodeId: string, duplex: Duplex): void {
    this.#table.activate(tunnelId, { tunnelId, nodeId, duplex })
  }

  /** Gateway Duplex handoff after `acceptTunnel` returned true; destroys orphan duplex if already settled. */
  grant(tunnelId: string, duplex: Duplex): void {
    this.#table.grant(tunnelId, duplex)
  }

  /** Bulk settle matching entries: reject pending first, then destroy active duplexes with an explicit error. */
  finalize(match: (nodeId: string) => boolean, errors: StreamFinalizeErrors): void {
    this.#table.finalize(match, errors)
  }

  /** Whether the node currently owns any pending or active passthrough tunnels. */
  hasForNode(nodeId: string): boolean {
    return this.#table.some((entry) => entry.nodeId === nodeId)
  }

  /** Test-only helper: in-flight and active tunnel counts. */
  counts(): { pending: number; active: number } {
    return this.#table.size()
  }
}
