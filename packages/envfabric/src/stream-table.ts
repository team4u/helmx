/**
 * Parameterized pending/active reverse-WS Duplex stream registration table and RPC error
 * mapper shared by passthrough tunnels and bidirectional pipe processes.
 */
import type { Duplex } from 'node:stream'
import type { HelmxError } from '@helmx/protocol'

export interface PendingStreamEntry {
  readonly id: string
  readonly nodeId: string
  readonly epoch: number
  readonly timeoutMs: number
  readonly timer: NodeJS.Timeout
  readonly grant: (duplex: Duplex) => void
  readonly reject: (error: HelmxError) => void
  settled: boolean
  readonly detachable?: boolean
}

export interface ActiveStreamEntry {
  readonly id: string
  readonly nodeId: string
  readonly duplex: Duplex
  readonly detachable?: boolean
}

export interface StreamFinalizeErrors {
  readonly pending: (nodeId: string, id: string) => HelmxError
  readonly active: (nodeId: string, id: string) => HelmxError
}

const STREAM_RPC_ERRORS: Record<'tunnel' | 'pipe', Record<string, { code: string; status: number }>> = {
  tunnel: {
    timeout: { code: 'node_tunnel_timeout', status: 504 },
    aborted: { code: 'aborted', status: 499 },
    node_draining: { code: 'node_draining', status: 503 },
  },
  pipe: {
    timeout: { code: 'node_pipe_timeout', status: 504 },
    aborted: { code: 'aborted', status: 499 },
    node_draining: { code: 'node_draining', status: 503 },
    invalid: { code: 'validation_error', status: 400 },
    not_supported: { code: 'node_capability_unsupported', status: 501 },
    spawn_error: { code: 'node_pipe_spawn_failed', status: 502 },
  },
}

export function streamRpcFailureOf(kind: 'tunnel' | 'pipe', errorCode: string): { code: string; status: number } {
  return STREAM_RPC_ERRORS[kind][errorCode] ?? {
    code: kind === 'tunnel' ? 'node_tunnel_connect_failed' : 'node_pipe_open_failed',
    status: 502,
  }
}

export class StreamTable {
  readonly #pending = new Map<string, PendingStreamEntry>()
  readonly #active = new Map<string, ActiveStreamEntry>()

  addPending(pending: PendingStreamEntry): void {
    this.#pending.set(pending.id, pending)
  }

  getPending(id: string): PendingStreamEntry | undefined {
    return this.#pending.get(id)
  }

  dropPending(id: string): void {
    this.#pending.delete(id)
  }

  rejectPending(id: string, error: HelmxError): void {
    this.#pending.get(id)?.reject(error)
  }

  activate(id: string, nodeId: string, duplex: Duplex, detachable = false): void {
    this.#pending.delete(id)
    const entry: ActiveStreamEntry = { id, nodeId, duplex, detachable }
    this.#active.set(id, entry)
    duplex.once('close', () => {
      if (this.#active.get(id)?.duplex === duplex) this.#active.delete(id)
    })
  }

  grant(id: string, duplex: Duplex): void {
    const pending = this.#pending.get(id)
    if (pending === undefined) {
      duplex.destroy()
      return
    }
    pending.grant(duplex)
  }

  finalize(match: (nodeId: string) => boolean, errors: StreamFinalizeErrors): void {
    for (const [id, pending] of [...this.#pending]) {
      if (!match(pending.nodeId)) continue
      this.#pending.delete(id)
      pending.reject(errors.pending(pending.nodeId, id))
    }
    for (const [id, active] of [...this.#active]) {
      if (!match(active.nodeId)) continue
      this.#active.delete(id)
      active.duplex.destroy(errors.active(active.nodeId, id))
    }
  }

  some(predicate: (entry: PendingStreamEntry | ActiveStreamEntry) => boolean): boolean {
    for (const entry of this.#pending.values()) if (predicate(entry)) return true
    for (const entry of this.#active.values()) if (predicate(entry)) return true
    return false
  }

  countMatching(predicate: (entry: PendingStreamEntry | ActiveStreamEntry) => boolean): number {
    let n = 0
    for (const entry of this.#pending.values()) if (predicate(entry)) n += 1
    for (const entry of this.#active.values()) if (predicate(entry)) n += 1
    return n
  }

  size(): { pending: number; active: number } {
    return { pending: this.#pending.size, active: this.#active.size }
  }
}

export class TunnelTable extends StreamTable {}

export class PipeTable extends StreamTable {
  override activate(id: string, nodeId: string, duplex: Duplex, detachable?: boolean): void
  activate(id: string, nodeId: string, detachable: boolean, duplex: Duplex): void
  activate(id: string, nodeId: string, a: Duplex | boolean, b?: Duplex | boolean): void {
    if (typeof a === 'boolean') super.activate(id, nodeId, b as Duplex, a)
    else super.activate(id, nodeId, a, b as boolean | undefined)
  }

  hasBlockingForNode(nodeId: string): boolean {
    return this.some((e) => e.nodeId === nodeId && !e.detachable)
  }

  counts(): { pending: number; active: number; blocking: number } {
    const { pending, active } = this.size()
    return { pending, active, blocking: this.countMatching((e) => !e.detachable) }
  }
}
