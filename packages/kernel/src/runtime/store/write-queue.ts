/**
 * `SqliteMirrorQueue`: shared single-connection FIFO write queue and fail-closed persistence circuit breaker.
 *
 * All helmx-owned table repositories share this queue so SQL runs serially on one `NodeSqliteDatabase`
 * connection alongside `pi_` tables:
 * - First persistence error is latched and reported explicitly (via `onError` or redacted diagnostic channel);
 * - `flushPublic()` drains the FIFO tail chain and throws `HelmxError('store_flush_failed')` on any unsettled failure;
 * - A persistence failure stops the remaining writes. Failed and closed stores reject new writes;
 * - `close()` seals admission, drains accepted writes, and returns the first persistence error.
 * Most mirrors update before enqueueing. A new root with initial membership publishes both mirrors after commit.
 * Backpressure must precede eager updates and any associated SDK commit to keep mirrors, FTS and tombstones consistent.
 */

import { HelmxError } from '@helmx/protocol'
import type { NodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { emitDiagnostic, type KernelDiagnosticSink } from '../diagnostics.js'

export type SqliteWriteTask = () => Promise<void>

export interface SqliteMirrorQueueOptions {
  /** Instance-level persistence failure callback (e.g., `KernelRuntime` fatal storage closure hook); falls back to diagnostic channel. */
  readonly onError?: (error: unknown) => void
  /** Diagnostic channel sink (fallback when `onError` is unset; defaults to `console.error`). */
  readonly onDiagnostic?: KernelDiagnosticSink
  /** Diagnostic redaction function. */
  readonly redact?: (text: string) => string
  /** Dynamic fallback redaction resolver when `redact` is omitted (e.g. store `ftsRedact`). */
  readonly fallbackRedact?: () => (text: string) => string
}

export class SqliteMirrorQueue {
  /**
   * Persistence tail chain: all enqueued writes execute serially in FIFO order.
   * The chain itself never rejects (errors are caught and recorded internally), so `flushPublic`/`close` simply await it.
   */
  private tail: Promise<void> = Promise.resolve()
  private closed = false
  /** First persistence error; once set, the store enters failed state and rejects subsequent writes. */
  private firstError: unknown = undefined

  constructor(readonly db: NodeSqliteDatabase, private readonly options: SqliteMirrorQueueOptions = {}) {}

  /** First persistence failure error (read-only; `undefined` when healthy). */
  get error(): unknown {
    return this.firstError
  }

  /** Pre-write check: reject explicitly when closed or failed, never pretending an enqueue succeeded. */
  assertWritable(): void {
    if (this.closed) throw new HelmxError('store_closed', 'HelmxStore is already closed; rejecting new write', 409)
    if (this.firstError !== undefined) {
      throw new HelmxError(
        'store_flush_failed',
        `Persistence already failed; rejecting new write (refusing false success): ${String(this.firstError)}`,
        500,
        { error: String(this.firstError) },
      )
    }
  }

  enqueue(fn: SqliteWriteTask): void {
    this.assertWritable()
    // Serial tail chain: errors are caught and recorded inside the chain so it stays unbroken and strictly FIFO.
    this.tail = this.tail.then(() => {
      // Later mirror snapshots may depend on a transaction that rolled back.
      if (this.firstError === undefined) return fn()
    }).catch((error: unknown) => {
      if (this.firstError !== undefined) return
      this.firstError = error
      this.reportError(error)
    })
  }

  /**
   * External flush port (used by `documentStore.flush`): awaits full drain of the tail chain (real drain,
   * zero polling, no early return); throws `HelmxError` if any persistence error occurred so callers (e.g.
   * Workflow `state.flush`) can halt downstream side effects instead of falsely assuming success.
   */
  async flushPublic(): Promise<void> {
    await this.tail
    if (this.firstError !== undefined) {
      throw new HelmxError(
        'store_flush_failed',
        `Persistence queue contains failed writes; data integrity is not guaranteed: ${String(this.firstError)}`,
        500,
        { error: String(this.firstError) },
      )
    }
  }

  /** Drain every persistence write queued while an async operation (e.g. FTS replay) runs until quiescent. */
  async drainQuiescent(): Promise<void> {
    for (;;) {
      const snapshotTail = this.tail
      await this.flushPublic()
      if (this.tail === snapshotTail) break
    }
  }

  /** Await full completion of in-flight flushes before exit; returns the first persistence error (honest reporting, never swallowed). */
  async close(): Promise<unknown> {
    this.closed = true
    await this.tail
    return this.firstError
  }

  private reportError(error: unknown): void {
    if (this.options.onError !== undefined) {
      try {
        this.options.onError(error)
      } catch {
        /* reporting itself must not throw */
      }
      return
    }
    const redact = this.options.redact ?? this.options.fallbackRedact?.()
    emitDiagnostic(this.options.onDiagnostic, redact, {
      level: 'error',
      source: 'store',
      message: 'store persistence error',
      error,
    })
  }
}
