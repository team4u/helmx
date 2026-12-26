/**
 * `ArtifactRepo`: table-scoped mirror and per-conversation index for `helmx_artifacts`.
 */

import { HelmxError, isArtifactKind, type ArtifactMetadata } from '@helmx/protocol'
import { ConversationRows, mirrorSql } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export type ArtifactRow = ArtifactMetadata

const sql = mirrorSql('helmx_artifacts', [
  'id', 'conversation_id', 'kind', 'name', 'path', 'mime_type', 'size', 'created_at',
], ['conversation_id', 'created_at'])

export class ArtifactRepo extends ConversationRows<ArtifactRow> {
  constructor(queue: SqliteMirrorQueue) { super(queue, sql) }

  async load(): Promise<void> {
    for (const row of await this.queue.db.all<{
      id: string
      conversation_id: number
      kind: string
      name: string
      path: string
      mime_type: string
      size: number
      created_at: number
    }>(sql.select)) {
      if (!isArtifactKind(row.kind)) {
        throw new HelmxError(
          'store_data_corrupted',
          `Persisted data corrupted (helmx_artifacts#${row.id}.kind): invalid artifact kind '${String(row.kind)}'`,
          500,
          { id: row.id, kind: row.kind },
        )
      }
      this.index({
        id: row.id,
        conversationId: row.conversation_id,
        kind: row.kind,
        name: row.name,
        path: row.path,
        mimeType: row.mime_type,
        size: row.size,
        createdAt: row.created_at,
      })
    }
  }

  list(conversationId?: number): ArtifactRow[] {
    return this.snapshot(conversationId)
  }

  put(row: ArtifactRow): void {
    this.queue.assertWritable()
    if (!isArtifactKind(row.kind)) {
      throw new HelmxError('validation_error', `Invalid artifact kind: ${String(row.kind)}`, 400, {
        id: row.id,
        kind: row.kind,
      })
    }
    this.index({ ...row })
    this.queue.enqueue(() =>
      this.queue.db.run(
        sql.upsert,
        row.id,
        row.conversationId,
        row.kind,
        row.name,
        row.path,
        row.mimeType,
        row.size,
        row.createdAt,
      ),
    )
  }

  deleteByConversation(conversationId: number): string[] {
    this.queue.assertWritable()
    const removed = [...(this.byConv.get(conversationId) ?? [])]
    this.deleteByConversationInMemory(conversationId)
    this.queue.enqueue(() => this.deleteByConversationInTx(this.queue.db, conversationId))
    return removed
  }
}
