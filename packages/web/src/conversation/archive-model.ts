/** Web 宿主会话归档标记与纯 tags 变换。 */
import { ARCHIVED_TAG, isConversationArchived, type ConversationSummary } from '@helmx/protocol/browser'
export { ARCHIVED_TAG, isConversationArchived }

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
  private readonly changes = new Map<number, { archived: boolean; observedSeq: number; archiveSeq: number; snapshotGap?: true }>()

  track(summary: ArchiveSnapshot): void {
    if (!this.changes.has(summary.id)) this.recordMutation(summary, undefined)
  }

  recordMutation(ack: ArchiveSnapshot, live: ArchiveSnapshot | undefined): void {
    const previous = this.changes.get(ack.id)
    if (!previous || ack.stateChangeSeq >= previous.observedSeq) {
      this.changes.delete(ack.id)
      this.changes.set(ack.id, { archived: isConversationArchived(ack), observedSeq: ack.stateChangeSeq, archiveSeq: ack.stateChangeSeq })
      if (this.changes.size > 4096) this.changes.delete(this.changes.keys().next().value!)
    } else {
      previous.archiveSeq = Math.max(previous.archiveSeq, ack.stateChangeSeq)
    }
    if (live) this.observe(live)
  }

  observeSummaries(summaries: ReadonlyMap<number, ArchiveSnapshot>): void {
    for (const id of this.changes.keys()) {
      const summary = summaries.get(id)
      if (summary) this.observe(summary)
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

  observeSnapshot(completeIds?: ReadonlySet<number>): void {
    for (const [id, change] of this.changes) {
      if (completeIds?.has(id) === false) this.changes.delete(id)
      else change.snapshotGap = true
    }
  }

  forget(id: number): void { this.changes.delete(id) }

  supersedes(ack: ArchiveSnapshot, live?: ArchiveSnapshot): boolean {
    const change = this.changes.get(ack.id)
    if (live && (!change || change.snapshotGap) && live.stateChangeSeq > ack.stateChangeSeq) return true
    return (change?.archiveSeq ?? ack.stateChangeSeq) > ack.stateChangeSeq
  }

  clear(): void { this.changes.clear() }
}
