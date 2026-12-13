/**
 * 时间线行级动作服务（分叉 / 排队撤回转编辑）：ConversationTimeline 统一
 * 实例化一次，行组件经回调 props 消费——渲染组件不各自直调会话 API。
 * - forkFromHere：从指定 entryId 分叉新会话，成功后默认分屏打开并通知；
 *   失败显式通知，不静默、不抛出；
 * - withdrawQueuedForEdit：撤回排队输入并转入编辑——withdrawn 回填原文本，
 *   already_placed / settled 以落库 entryId 原地编辑，其余状态警告提示；
 * - promoteQueued：将排队中的 `followUp`（人类消息、子代理汇报或触发器输入）就地提升为 `steer`；
 * - continueTurn：基于当前进度原地续跑（调用 /continue，不回滚历史、不新增用户消息；失败显式通知）；
 * - clearTurnError：忽略当前回合失败（PATCH clearError，清除该会话所有报错表现；失败显式通知）；
 * - regenerateTurn：一键原地重发最近一条可编辑人类消息。
 * 本模块只导出 hook 与纯类型（无组件），保持 .ts Fast Refresh 约定。
 */
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useRightStage, useStoreActions } from '../lib/store-context.js'
import { isNarrowViewportForSplit } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { attachmentsOfEditTarget } from './composer-model.js'
import {
  formatRecoverableDraftSummary,
  setRecoverableDraft,
} from './composer-send/recoverable-draft.js'
import type { EditRequestTarget } from './timeline-model.js'

export interface TimelineEntryActions {
  /** 从指定 entryId 分叉新会话（成功后分屏打开新会话并通知；失败显式通知，不抛出）。 */
  forkFromHere: (entryId: string) => Promise<void>
  /** 撤回排队输入并转入编辑：按撤回结果选择原地编辑锚点或警告提示（不抛出）。 */
  withdrawQueuedForEdit: (subId: string, target: EditRequestTarget) => Promise<void>
  /** 直接丢弃排队输入（不回填草稿、不弹编辑；失败或已执行时显式通知）。 */
  discardQueued: (subId: string) => Promise<void>
  /** 将排队中的 `followUp` 就地提升为 `steer`，在下一工具步骤边界立即注入。 */
  promoteQueued: (subId: string) => Promise<void>
  /** 基于当前进度原地续跑（调用 /continue，不回滚历史、不新增用户消息；失败显式通知）。 */
  continueTurn: (errorTitle?: string) => Promise<void>
  /** 忽略当前回合失败：清除该会话的报错状态、侧栏状态灯与提醒，下次失败重新出现（失败显式通知）。 */
  clearTurnError: () => Promise<void>
  /** 一键原地重发最近一条可编辑人类消息（覆盖该条及后续回复，复用附件；失败显式通知）。 */
  regenerateTurn: (target: EditRequestTarget) => Promise<void>
}

export function useTimelineEntryActions(
  conversation: ConversationSummary,
  onRequestEdit: (target: EditRequestTarget) => void,
): TimelineEntryActions {
  const rightStage = useRightStage()
  const { openTarget, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const activeConversationIdRef = useRef(conversation.id)
  useLayoutEffect(() => {
    activeConversationIdRef.current = conversation.id
  }, [conversation.id])
  const continueInFlightIdsRef = useRef<Set<number>>(new Set())
  const clearErrorInFlightIdsRef = useRef<Set<number>>(new Set())

  const forkFromHere = useStableCallback(async (entryId: string): Promise<void> => {
    try {
      const forked = await conversationsApi.fork(conversation.id, entryId)
      openTarget(
        { kind: 'conversation', conversationId: forked.id },
        { split: rightStage.tabs.length === 0 && !isNarrowViewportForSplit() },
      )
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('conv.fork.createdTitle'),
        body: `#${forked.id} ${forked.title}`,
        target: { kind: 'conversation', conversationId: forked.id },
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.fork.failedTitle'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    }
  })

  const withdrawQueuedForEdit = useStableCallback(async (subId: string, target: EditRequestTarget): Promise<void> => {
    const targetConversationId = conversation.id
    try {
      const res = await conversationsApi.withdraw(targetConversationId, subId)
      const isActive = mountedRef.current && activeConversationIdRef.current === targetConversationId
      const withdrawnAttachments = attachmentsOfEditTarget(target)
      const withdrawnReferences = target.references !== undefined && target.references.length > 0 ? [...target.references] : undefined
      const summary = formatRecoverableDraftSummary(target.text, withdrawnAttachments, 'withdrawn', t, withdrawnReferences)
      if (res.status === 'withdrawn') {
        if (isActive) {
          onRequestEdit(target)
        } else {
          setRecoverableDraft({
            conversationId: targetConversationId,
            text: target.text,
            attachments: withdrawnAttachments,
            ...(withdrawnReferences !== undefined ? { references: withdrawnReferences } : {}),
            kind: 'withdrawn',
          })
          pushNotice({
            type: 'notification',
            level: 'info',
            title: t('composer.send.withdrawnTitle'),
            body: summary || target.text,
            target: { kind: 'conversation', conversationId: targetConversationId },
          })
        }
      } else if ((res.status === 'already_placed' || res.status === 'settled') && res.entryId !== undefined) {
        const nextTarget: EditRequestTarget = {
          text: target.text,
          entryId: res.entryId,
          ...(target.attachments !== undefined ? { attachments: target.attachments } : {}),
          ...(withdrawnReferences !== undefined ? { references: withdrawnReferences } : {}),
        }
        if (isActive) {
          onRequestEdit(nextTarget)
        } else {
          setRecoverableDraft({
            conversationId: targetConversationId,
            text: target.text,
            entryId: res.entryId,
            attachments: withdrawnAttachments,
            ...(withdrawnReferences !== undefined ? { references: withdrawnReferences } : {}),
            kind: 'withdrawn',
          })
          pushNotice({
            type: 'notification',
            level: 'warning',
            title: t('composer.send.enteredExecutionTitle'),
            body: summary || target.text,
            target: { kind: 'conversation', conversationId: targetConversationId },
          })
        }
      } else {
        pushNotice({
          type: 'notification',
          level: 'warning',
          title: t('conv.withdraw.cannotTitle'),
          body: t('conv.withdraw.enteredExecutionBody', { status: res.status }),
          target: { kind: 'conversation', conversationId: targetConversationId },
        })
      }
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.withdraw.failedTitle'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
    }
  })

  const discardQueued = useStableCallback(async (subId: string): Promise<void> => {
    const targetConversationId = conversation.id
    const numericId = Number(subId)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('conv.withdraw.cannotTitle'),
        body: t('conv.withdraw.enteredExecutionBody', { status: subId }),
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
      return
    }
    try {
      const res = await conversationsApi.withdraw(targetConversationId, numericId)
      if (res.status === 'withdrawn') return
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('conv.withdraw.cannotTitle'),
        body: t('conv.withdraw.enteredExecutionBody', { status: res.status }),
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.withdraw.discardFailedTitle'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
    }
  })

  const promoteQueued = useStableCallback(async (subId: string): Promise<void> => {
    const targetConversationId = conversation.id
    const numericId = Number(subId)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('conv.queued.flushFailed'),
        body: subId,
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
      return
    }
    try {
      const res = await conversationsApi.promote(targetConversationId, numericId)
      if (res !== undefined && res.status !== 'promoted' && res.status !== 'already_steer') {
        pushNotice({
          type: 'notification',
          level: 'warning',
          title: t('conv.withdraw.cannotTitle'),
          body: t('conv.withdraw.enteredExecutionBody', { status: res.status }),
          target: { kind: 'conversation', conversationId: targetConversationId },
        })
      }
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.queued.flushFailed'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
    }
  })

  const continueTurn = useStableCallback(async (errorTitle?: string): Promise<void> => {
    const targetId = conversation.id
    const targetSeq = conversation.stateChangeSeq
    if (continueInFlightIdsRef.current.has(targetId)) return
    continueInFlightIdsRef.current.add(targetId)
    try {
      await conversationsApi.continue(targetId, { expectedStateSeq: targetSeq })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: errorTitle ?? t('conv.turnFailed.retryFailedTitle'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: targetId },
      })
    } finally {
      continueInFlightIdsRef.current.delete(targetId)
    }
  })

  const clearTurnError = useStableCallback(async (): Promise<void> => {
    const targetId = conversation.id
    const targetSeq = conversation.stateChangeSeq
    if (clearErrorInFlightIdsRef.current.has(targetId)) return
    clearErrorInFlightIdsRef.current.add(targetId)
    try {
      // 带上用户看到的 stateChangeSeq：服务端 CAS 会拒绝迟到的点击。否则同瞬间的自动重试若产生了新失败，
      // 这次「忽略」会把用户从没见过的新失败一并压掉。
      await conversationsApi.patch(targetId, {
        clearError: true,
        expectedStateSeq: targetSeq,
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.turnFailed.ignoreFailedTitle'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: targetId },
      })
    } finally {
      clearErrorInFlightIdsRef.current.delete(targetId)
    }
  })

  const regenerateTurn = useStableCallback(async (target: EditRequestTarget): Promise<void> => {
    try {
      const attachmentIds = target.attachments?.map((a) => a.id).filter(Boolean)
      const references = target.references !== undefined && target.references.length > 0 ? target.references : undefined
      await conversationsApi.submitInput(conversation.id, {
        text: target.text,
        origin: 'human',
        replaceFromEntryId: target.entryId,
        ...(attachmentIds !== undefined && attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
        ...(references !== undefined ? { references } : {}),
      })
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.turnFailed.retryFailedTitle'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    }
  })

  return { forkFromHere, withdrawQueuedForEdit, discardQueued, promoteQueued, continueTurn, clearTurnError, regenerateTurn }
}
