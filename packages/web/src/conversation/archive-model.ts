/** Web 宿主会话归档标记与纯 tags 变换。 */
import type { ConversationSummary } from '@helmx/protocol/browser'

/** 人工归档 tag（Web 宿主命名空间标记，不参与插件 sidebar.section 规则）。 */
export const ARCHIVED_TAG = 'helmx:archived'

/** 会话是否已人工归档。 */
export function isConversationArchived(conv: Pick<ConversationSummary, 'tags'>): boolean {
  return conv.tags.includes(ARCHIVED_TAG)
}

/** 归档 tags：幂等追加宿主标记，保留其余 tags 及其顺序。 */
export function archiveConversationTags(tags: readonly string[]): string[] {
  return tags.includes(ARCHIVED_TAG) ? [...tags] : [...tags, ARCHIVED_TAG]
}

/** 恢复 tags：移除宿主归档标记（幂等），保留其余 tags 及其顺序。 */
export function restoreConversationTags(tags: readonly string[]): string[] {
  return tags.filter((tag) => tag !== ARCHIVED_TAG)
}

type ArchiveSnapshot = Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'>

/** Track archive changes for conversations with local undo history, independently of other edits. */
export class ArchiveUndoHistory {
  private readonly changes = new Map<number, { archived: boolean; observedSeq: number; archiveSeq: number }>()

  track(summary: ArchiveSnapshot): void {
    if (!this.changes.has(summary.id)) this.recordMutation(summary, undefined)
  }

  recordMutation(ack: ArchiveSnapshot, live: ArchiveSnapshot | undefined): void {
    const previous = this.changes.get(ack.id)
    if (!previous || ack.stateChangeSeq >= previous.observedSeq) {
      this.changes.set(ack.id, { archived: isConversationArchived(ack), observedSeq: ack.stateChangeSeq, archiveSeq: ack.stateChangeSeq })
    } else {
      previous.archiveSeq = Math.max(previous.archiveSeq, ack.stateChangeSeq)
    }
    if (live) this.observe(live)
  }

  observeSummaries(summaries: ReadonlyMap<number, ArchiveSnapshot>): void {
    for (const id of this.changes.keys()) {
      const summary = summaries.get(id)
      if (summary) this.observe(summary)
      else this.changes.delete(id)
    }
  }

  private observe(summary: ArchiveSnapshot): void {
    const current = this.changes.get(summary.id)
    if (!current || summary.stateChangeSeq <= current.observedSeq) return
    const archived = isConversationArchived(summary)
    if (archived !== current.archived) current.archiveSeq = summary.stateChangeSeq
    current.archived = archived
    current.observedSeq = summary.stateChangeSeq
  }

  supersedes(ack: ArchiveSnapshot): boolean {
    return (this.changes.get(ack.id)?.archiveSeq ?? ack.stateChangeSeq) > ack.stateChangeSeq
  }

  clear(): void { this.changes.clear() }
}
