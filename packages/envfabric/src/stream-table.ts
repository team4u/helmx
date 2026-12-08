/**
 * Generic registration table for pending/active reverse-WS Duplex streams (shared by `PipeTable`
 * and `TunnelTable`). Manages single-use pending lookups, automatic unregister on duplex `'close'`,
 * orphan duplex destruction on late `grant`, and bulk settlement on disconnect/shutdown.
 */
import type { Duplex } from 'node:stream'
import type { HelmxError } from '@helmx/protocol'

export interface PendingStreamEntry {
  readonly nodeId: string
  readonly grant: (duplex: Duplex) => void
  readonly reject: (error: HelmxError) => void
}

export interface ActiveStreamEntry {
  readonly nodeId: string
  readonly duplex: Duplex
}

export interface StreamFinalizeErrors {
  readonly pending: (nodeId: string, id: string) => HelmxError
  readonly active: (nodeId: string, id: string) => HelmxError
}

export class StreamTable<
  TPending extends PendingStreamEntry,
  TActive extends ActiveStreamEntry,
> {
  readonly #pending = new Map<string, TPending>()
  readonly #active = new Map<string, TActive>()

  addPending(id: string, pending: TPending): void {
    this.#pending.set(id, pending)
  }

  getPending(id: string): TPending | undefined {
    return this.#pending.get(id)
  }

  dropPending(id: string): void {
    this.#pending.delete(id)
  }

  rejectPending(id: string, error: HelmxError): void {
    this.#pending.get(id)?.reject(error)
  }

  activate(id: string, active: TActive): void {
    this.#pending.delete(id)
    this.#active.set(id, active)
    active.duplex.once('close', () => {
      if (this.#active.get(id)?.duplex === active.duplex) {
        this.#active.delete(id)
      }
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

  some(predicate: (entry: TPending | TActive) => boolean): boolean {
    for (const entry of this.#pending.values()) if (predicate(entry)) return true
    for (const entry of this.#active.values()) if (predicate(entry)) return true
    return false
  }

  countMatching(predicate: (entry: TPending | TActive) => boolean): number {
    let n = 0
    for (const entry of this.#pending.values()) if (predicate(entry)) n += 1
    for (const entry of this.#active.values()) if (predicate(entry)) n += 1
    return n
  }

  size(): { pending: number; active: number } {
    return { pending: this.#pending.size, active: this.#active.size }
  }
}
