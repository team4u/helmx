/**
 * Visibility and SSE share the same freshness check. Each resource owns its own watermark.
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { HelmxExternalStore } from './helmx-store.js'

export type ConversationWatermark = Pick<ConversationSummary, 'stateChangeSeq' | 'lastEntryId'>
export const artifactWatermark = ({ stateChangeSeq, lastEntryId }: ConversationWatermark): ConversationWatermark =>
  ({ stateChangeSeq, lastEntryId })

/** 是否处于执行中（working 或 blocked 审批阻塞）：活跃期不作为产物稳定水位，也不在事件流中反复全量拉取产物。 */
export function isConversationStatusActive(status: ConversationSummary['status']): boolean {
  return status === 'working' || status === 'blocked'
}

export function isCurrentAtRest(summary: ConversationSummary | undefined, watermark: ConversationWatermark | undefined): boolean {
  return summary !== undefined && !isConversationStatusActive(summary.status) &&
    watermark !== undefined && watermark.stateChangeSeq === summary.stateChangeSeq &&
    watermark.lastEntryId !== undefined && watermark.lastEntryId === summary.lastEntryId
}

export function ensureConversationArtifacts(store: HelmxExternalStore, id: number, silent = false): void {
  const watermark = store.getConversationArtifactsMap()[id] && store.requests.artifactsWatermarks.get(id)
  if (!isCurrentAtRest(store.getConversationSummary(id), watermark)) {
    void store.actions.loadConversationArtifacts(id, silent ? { silent: true } : undefined)
  }
}
