import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useCallback, useSyncExternalStore } from 'react'
import type { ContextReference, TemplateSessionState } from '@helmx/protocol/browser'
import { createStore } from 'zustand/vanilla'
import type { NextTurnModelOverride, PendingAttachment } from './composer-model.js'
import { getAuthTokenEpoch } from '../lib/api.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import type { ComposerDraftScope } from './composer-persistence.js'

export interface RecoverableComposerDraft extends ComposerDraftScope {
  conversationId: number
  text: string
  templateSession?: TemplateSessionState
  entryId?: number
  expectedStateSeq?: number
  attachments: PendingAttachment[]
  references?: ContextReference[]
  kind: 'failed' | 'withdrawn' | 'draft' | 'prefill'
  modelOverride?: NextTurnModelOverride
}

/** Closing an editor permits recovery. Deleting the conversation or leaving the account invalidates it. */
export function createDraftInvalidationCheck(store: HelmxExternalStore | null, id: number, epoch = getAuthTokenEpoch()) {
  const listed = !!store?.getConversationSummary(id)
  return () => getAuthTokenEpoch() !== epoch || (listed && !store?.getConversationSummary(id))
}

const recoverableDrafts = createStore<ReadonlyMap<number, readonly RecoverableComposerDraft[]>>(() => new Map())

export const getRecoverableDraft = (conversationId: number): RecoverableComposerDraft | null =>
  recoverableDrafts.getState().get(conversationId)?.[0] ?? null

export function setRecoverableDraft(draft: RecoverableComposerDraft): void {
  const { templateSession, references, attachments, ...details } = draft
  const next = new Map(recoverableDrafts.getState())
  const recovered = {
    ...details,
    ...(templateSession !== undefined ? { templateSession: { ...templateSession, values: { ...templateSession.values } } } : {}),
    attachments: [...attachments],
    ...(references !== undefined && references.length > 0 ? { references: [...references] } : {}),
  }
  const pending = next.get(draft.conversationId) ?? []
  next.set(draft.conversationId, draft.kind === 'draft' || draft.kind === 'prefill' ? [...pending, recovered] : [recovered, ...pending])
  recoverableDrafts.setState(next, true)
}

/** A stale banner or a second click must never consume the next queued draft. */
export function consumeRecoverableDraft(expected: RecoverableComposerDraft | null): RecoverableComposerDraft | null {
  if (!expected) return null
  const { conversationId } = expected
  const pending = recoverableDrafts.getState().get(conversationId)
  if (pending?.[0] !== expected) return null
  const next = new Map(recoverableDrafts.getState())
  if (pending.length === 1) next.delete(conversationId)
  else next.set(conversationId, pending.slice(1))
  recoverableDrafts.setState(next, true)
  return expected
}

export function resetRecoverableDrafts(conversationId?: number): void {
  const current = recoverableDrafts.getState()
  if (!current.size || (conversationId !== undefined && !current.has(conversationId))) return
  if (conversationId === undefined) return recoverableDrafts.setState(new Map(), true)
  const next = new Map(current)
  next.delete(conversationId)
  recoverableDrafts.setState(next, true)
}

const nullSnapshot = (): null => null

export function useRecoverableDraft(conversationId: number): RecoverableComposerDraft | null {
  const getSnapshot = useCallback(() => getRecoverableDraft(conversationId), [conversationId])
  return useSyncExternalStore(recoverableDrafts.subscribe, getSnapshot, nullSnapshot)
}

export function formatRecoverableDraftSummary(
  text: string,
  attachments: ReadonlyArray<Pick<PendingAttachment, 'name' | 'artifactId'>>,
  kind: 'failed' | 'withdrawn',
  t: WebMessageTranslator,
  references?: ReadonlyArray<Pick<ContextReference, 'label' | 'id'>>,
): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const preview = normalized.length <= 80 ? normalized : `${normalized.slice(0, 80)}…`
  const attachmentList = [
    ...(references ?? []).map(ref => ref.label.trim() || ref.id),
    ...attachments.map(att => att.name.trim() || att.artifactId),
  ].filter(Boolean).join(', ')
  const failed = kind === 'failed'
  if (preview && attachmentList) return t(failed ? 'composer.send.unsentContentBoth' : 'composer.send.withdrawnContentBoth', { text: preview, attachments: attachmentList })
  if (preview) return t(failed ? 'composer.send.unsentContentText' : 'composer.send.withdrawnContentText', { text: preview })
  if (attachmentList) return t(failed ? 'composer.send.unsentContentAttachments' : 'composer.send.withdrawnContentAttachments', { attachments: attachmentList })
  return ''
}
