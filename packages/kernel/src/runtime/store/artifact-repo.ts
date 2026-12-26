/**
 * `ArtifactRepo`: table-scoped mirror and per-conversation index for `helmx_artifacts`.
 */

import { HelmxError, isArtifactKind, type ArtifactMetadata } from '@helmx/protocol'
import { ConversationRows } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export type ArtifactRow = ArtifactMetadata

export class ArtifactRepo extends ConversationRows<ArtifactRow> {
  constructor(queue: SqliteMirrorQueue) {
    super(queue, 'helmx_artifacts', {
      id: 'id', conversationId: 'conversation_id', kind: 'kind', name: 'name', path: 'path',
      mimeType: 'mime_type', size: 'size', createdAt: 'created_at',
    }, ['conversation_id', 'created_at'])
  }

  protected validate({ id, kind }: ArtifactRow, loading: boolean): void {
    if (isArtifactKind(kind)) return
    if (loading) throw new HelmxError('store_data_corrupted',
      `Persisted data corrupted (helmx_artifacts#${id}.kind): invalid artifact kind '${String(kind)}'`, 500, { id, kind })
    throw new HelmxError('validation_error', `Invalid artifact kind: ${String(kind)}`, 400, { id, kind })
  }

  list(conversationId?: number): ArtifactRow[] {
    return this.snapshot(conversationId)
  }

  deleteByConversation(conversationId: number): string[] {
    this.queue.assertWritable()
    const removed = [...(this.byConv.get(conversationId) ?? [])]
    this.deleteByConversationInMemory(conversationId)
    this.queue.enqueue(() => this.deleteByConversationInTx(this.queue.db, conversationId))
    return removed
  }
}
