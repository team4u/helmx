/**
 * Parameterized pending/active reverse-WS Duplex stream registration table and RPC error
 * mapper shared by passthrough tunnels and bidirectional pipe processes.
 */
import type { Duplex } from 'node:stream'
import type { HelmxError } from '@helmx/protocol'

interface StreamOwner {
  readonly nodeId: string
  readonly detachable?: boolean
}

export interface PendingStreamEntry extends StreamOwner {
  readonly epoch: number
  readonly grant: (duplex: Duplex) => void
  readonly reject: (error: HelmxError) => void
}

type StreamEntry = PendingStreamEntry | (StreamOwner & { readonly duplex: Duplex })

export interface StreamFinalizeErrors {
  readonly pending: (nodeId: string, id: string) => HelmxError
  readonly active: (nodeId: string, id: string) => HelmxError
}

export function streamRpcFailureOf(kind: 'tunnel' | 'pipe', errorCode: string): { code: string; status: number } {
  switch (errorCode) {
    case 'timeout': return { code: `node_${kind}_timeout`, status: 504 }
    case 'aborted': return { code: errorCode, status: 499 }
    case 'node_draining': return { code: errorCode, status: 503 }
  }
  if (kind === 'tunnel') return { code: 'node_tunnel_connect_failed', status: 502 }
  switch (errorCode) {
    case 'invalid': return { code: 'validation_error', status: 400 }
    case 'not_supported': return { code: 'node_capability_unsupported', status: 501 }
    case 'spawn_error': return { code: 'node_pipe_spawn_failed', status: 502 }
    default: return { code: 'node_pipe_open_failed', status: 502 }
  }
}

export class StreamTable {
  readonly #entries = new Map<string, StreamEntry>()

  addPending(id: string, pending: PendingStreamEntry): void {
    this.#entries.set(id, pending)
  }

  getPending(id: string): PendingStreamEntry | undefined {
    const entry = this.#entries.get(id)
    return entry && 'grant' in entry ? entry : undefined
  }

  dropPending(id: string, pending: PendingStreamEntry): boolean {
    return this.#entries.get(id) === pending && this.#entries.delete(id)
  }

  rejectPending(id: string, error: HelmxError): void {
    this.getPending(id)?.reject(error)
  }

  activate(id: string, nodeId: string, duplex: Duplex, detachable = false): void {
    const entry = { nodeId, duplex, detachable }
    this.#entries.set(id, entry)
    duplex.once('close', () => {
      if (this.#entries.get(id) === entry) this.#entries.delete(id)
    })
  }

  grant(id: string, duplex: Duplex): void {
    const pending = this.getPending(id)
    if (pending) pending.grant(duplex)
    else duplex.destroy()
  }

  finalize(match: (nodeId: string) => boolean, errors: StreamFinalizeErrors): void {
    for (const [id, entry] of [...this.#entries]) {
      if (!match(entry.nodeId)) continue
      if ('duplex' in entry) {
        this.#entries.delete(id)
        entry.duplex.destroy(errors.active(entry.nodeId, id))
      } else {
        entry.reject(errors.pending(entry.nodeId, id))
      }
    }
  }

  some(predicate: (entry: StreamOwner) => boolean): boolean {
    for (const entry of this.#entries.values()) if (predicate(entry)) return true
    return false
  }

  countMatching(predicate: (entry: StreamOwner) => boolean): number {
    let count = 0
    for (const entry of this.#entries.values()) if (predicate(entry)) count += 1
    return count
  }

  size(): { pending: number; active: number } {
    const pending = this.countMatching((entry) => 'grant' in entry)
    return { pending, active: this.#entries.size - pending }
  }
}
