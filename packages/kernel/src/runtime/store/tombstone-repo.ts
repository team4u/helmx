/**
 * `TombstoneRepo`: logical deletion markers and the sparse parent edges needed by surviving forks.
 */

import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import type { SqliteMirrorQueue } from './write-queue.js'

export class TombstoneRepo {
  /** Logical deletion tombstones: prevents re-importing SDK-retained history after restarts. */
  private readonly tombstones = new Set<number>()
  private readonly parents = new Map<number, number>()

  constructor(private readonly queue: SqliteMirrorQueue) {}

  async load(): Promise<void> {
    for (const row of await this.queue.db.all<{ id: number }>('SELECT id FROM helmx_tombstones')) {
      this.tombstones.add(row.id)
    }
    for (const row of await this.queue.db.all<{ id: number; parent_conversation_id: number }>(
      'SELECT id, parent_conversation_id FROM helmx_tombstone_parents',
    )) {
      this.parents.set(row.id, row.parent_conversation_id)
    }
  }

  isDeleted(id: number): boolean {
    return this.tombstones.has(id)
  }

  parentOf(id: number): number | undefined {
    return this.parents.get(id)
  }

  markDeletedInMemory(id: number, parentId: number | undefined): void {
    this.tombstones.add(id)
    if (parentId !== undefined) this.parents.set(id, parentId)
  }

  async insertInTx(tx: SqliteExecutor, id: number, deletedAt: number, parentId: number | undefined): Promise<void> {
    await tx.run('INSERT OR IGNORE INTO helmx_tombstones (id, deleted_at) VALUES (?, ?)', id, deletedAt)
    if (parentId !== undefined) {
      await tx.run('INSERT INTO helmx_tombstone_parents (id, parent_conversation_id) VALUES (?, ?)', id, parentId)
    }
  }
}
