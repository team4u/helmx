/**
 * 按 conversationId 索引的可恢复草稿槽位：
 * - 发送失败且无法安全原地回滚（Composer 已卸载、切换会话或用户已修改当前草稿）时保存未发送正文与附件；
 * - 排队消息撤回成功后若原 Composer 已卸载/切换或当前草稿已被修改时保存撤回正文与附件引用；
 * - 下次挂载或切回该会话 Composer 且草稿干净时自动回填；若已有新输入则提供显式一键恢复入口。
 * 本模块仅导出纯函数与 hook（无组件），严格遵守 Fast Refresh .ts 约定。
 */
import { useCallback, useSyncExternalStore } from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PendingAttachment } from '../composer-model.js'
import type { TemplateSessionState } from '../template-slots-model.js'

export interface RecoverableComposerDraft {
  conversationId: number
  text: string
  templateSession?: TemplateSessionState
  entryId?: number
  attachments: PendingAttachment[]
  references?: ContextReference[]
  kind: 'failed' | 'withdrawn'
}

const recoverableDrafts = new Map<number, RecoverableComposerDraft>()
const listeners = new Set<() => void>()

function notifyListeners(): void {
  for (const listener of listeners) listener()
}

export function subscribeRecoverableDrafts(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getRecoverableDraft(conversationId: number): RecoverableComposerDraft | null {
  return recoverableDrafts.get(conversationId) ?? null
}

export function setRecoverableDraft(draft: RecoverableComposerDraft): void {
  recoverableDrafts.set(draft.conversationId, {
    conversationId: draft.conversationId,
    text: draft.text,
    ...(draft.templateSession !== undefined
      ? { templateSession: { template: draft.templateSession.template, values: { ...draft.templateSession.values } } }
      : {}),
    ...(draft.entryId !== undefined ? { entryId: draft.entryId } : {}),
    attachments: [...draft.attachments],
    ...(draft.references !== undefined && draft.references.length > 0 ? { references: [...draft.references] } : {}),
    kind: draft.kind,
  })
  notifyListeners()
}

export function clearRecoverableDraft(conversationId: number): void {
  if (!recoverableDrafts.delete(conversationId)) return
  notifyListeners()
}

export function consumeRecoverableDraft(conversationId: number): RecoverableComposerDraft | null {
  const existing = recoverableDrafts.get(conversationId) ?? null
  if (existing === null) return null
  recoverableDrafts.delete(conversationId)
  notifyListeners()
  return existing
}

export function resetRecoverableDrafts(): void {
  if (recoverableDrafts.size === 0) return
  recoverableDrafts.clear()
  notifyListeners()
}

const getServerSnapshot = (): RecoverableComposerDraft | null => null

export function useRecoverableDraft(conversationId: number): RecoverableComposerDraft | null {
  const getSnapshot = useCallback(
    () => getRecoverableDraft(conversationId),
    [conversationId],
  )
  return useSyncExternalStore(subscribeRecoverableDrafts, getSnapshot, getServerSnapshot)
}

function previewDraftText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= 80) return normalized
  return `${normalized.slice(0, 80)}…`
}

function formatAttachmentAndRefList(
  attachments: ReadonlyArray<Pick<PendingAttachment, 'name' | 'artifactId'>>,
  references?: ReadonlyArray<Pick<ContextReference, 'label' | 'id'>>,
): string {
  const parts: string[] = []
  for (const ref of references ?? []) {
    const label = ref.label.trim() || ref.id
    if (label !== '') parts.push(label)
  }
  for (const attachment of attachments) {
    const label = attachment.name.trim() || attachment.artifactId
    if (label !== '') parts.push(label)
  }
  return parts.join(', ')
}

export function formatRecoverableDraftSummary(
  text: string,
  attachments: ReadonlyArray<Pick<PendingAttachment, 'name' | 'artifactId'>>,
  kind: 'failed' | 'withdrawn',
  t: WebMessageTranslator,
  references?: ReadonlyArray<Pick<ContextReference, 'label' | 'id'>>,
): string {
  const preview = previewDraftText(text)
  const attachmentList = formatAttachmentAndRefList(attachments, references)
  if (kind === 'failed') {
    if (preview !== '' && attachmentList !== '') {
      return t('composer.send.unsentContentBoth', { text: preview, attachments: attachmentList })
    }
    if (preview !== '') {
      return t('composer.send.unsentContentText', { text: preview })
    }
    if (attachmentList !== '') {
      return t('composer.send.unsentContentAttachments', { attachments: attachmentList })
    }
    return ''
  }
  if (preview !== '' && attachmentList !== '') {
    return t('composer.send.withdrawnContentBoth', { text: preview, attachments: attachmentList })
  }
  if (preview !== '') {
    return t('composer.send.withdrawnContentText', { text: preview })
  }
  if (attachmentList !== '') {
    return t('composer.send.withdrawnContentAttachments', { attachments: attachmentList })
  }
  return ''
}
