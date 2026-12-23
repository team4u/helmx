import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type NotificationEvent,
} from '@helmx/protocol/browser'
import { shouldDeliverQuietNotification, type BrowserNotificationPermission } from '../shell/quiet-notify-model.js'
import { activeRightStageFrame, type RightStageState } from './right-stage-model.js'
import { isSameResolvedTarget, resolveTargetString, type ResolvedTarget, type ToastNotice } from './types.js'
import { formatLocationHash } from './url-hash-model.js'

export interface NoticeDeliveryPlan {
  toast: Omit<ToastNotice, 'id' | 'createdAt'> | null
  dismissToast?: Omit<ToastNotice, 'id' | 'createdAt'>
  browserNotification: {
    title: string
    body?: string
    tag?: string
    url?: string
    target: ResolvedTarget | null
  } | null
}

export function resolvedTargetMatches(viewed: ResolvedTarget | null, target: ResolvedTarget): boolean {
  if (viewed === null) return false
  if (viewed.kind === 'screen' && target.kind === 'screen') {
    if (viewed.pluginId !== target.pluginId || viewed.screenId !== target.screenId) return false
    if (target.params === undefined) return true
    const current = viewed.params ?? {}
    return Object.entries(target.params).every(([k, v]) => Object.hasOwn(current, k) && current[k] === v)
  }
  return isSameResolvedTarget(viewed, target)
}

export function isNoticeTargetCurrentlyViewed(
  target: ResolvedTarget | null,
  primaryTarget: ResolvedTarget | null,
  rightStage: RightStageState,
  rightCollapsed: boolean,
): boolean {
  if (target === null) return false
  if (resolvedTargetMatches(primaryTarget, target)) return true
  if (rightCollapsed) return false
  const frame = activeRightStageFrame(rightStage)
  if (!frame || frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact') return false
  return resolvedTargetMatches(frame, target)
}

export function resolveNotificationEventTarget(
  event: Pick<NotificationEvent, 'view' | 'conversationId'>,
  conversations: ReadonlyArray<ConversationSummary>,
): ResolvedTarget | null {
  if (event.view !== undefined) return resolveTargetString(event.view, conversations)
  if (event.conversationId !== undefined) return { kind: 'conversation', conversationId: event.conversationId }
  return null
}

export function planNotificationEventDelivery(input: {
  event: NotificationEvent
  locale: HelmxLocale
  conversations: ReadonlyArray<ConversationSummary>
  primaryTarget: ResolvedTarget | null
  rightStage: RightStageState
  rightCollapsed: boolean
  authenticated: boolean
  quietNotifyEnabled: boolean
  permission: BrowserNotificationPermission
  sseConnected: boolean
  pageActive: boolean
}): NoticeDeliveryPlan {
  const { event, locale, conversations } = input
  const title = resolveLocalizedText(event.title, locale).trim()
  const rawBody = event.body !== undefined ? resolveLocalizedText(event.body, locale).trim() : ''
  const body = rawBody !== '' ? rawBody : undefined
  if (title === '') return { toast: null, browserNotification: null }

  const target = resolveNotificationEventTarget(event, conversations)
  const suppressToast =
    event.suppressWhenViewing === true &&
    isNoticeTargetCurrentlyViewed(target, input.primaryTarget, input.rightStage, input.rightCollapsed)

  const toast: Omit<ToastNotice, 'id' | 'createdAt'> = {
    type: 'notification',
    level: event.level,
    title,
    ...(body !== undefined ? { body } : {}),
    ...(event.view !== undefined ? { view: event.view } : {}),
    ...(event.tag !== undefined ? { tag: event.tag } : {}),
    ...(event.view === undefined && event.conversationId !== undefined
      ? { target: { kind: 'conversation', conversationId: event.conversationId } }
      : {}),
  }

  const canDeliverBrowser =
    event.browser === true &&
    shouldDeliverQuietNotification({
      authenticated: input.authenticated,
      preferenceEnabled: input.quietNotifyEnabled,
      permission: input.permission,
      connected: input.sseConnected,
      pageActive: input.pageActive,
    })

  return {
    toast: suppressToast ? null : toast,
    ...(suppressToast && event.tag !== undefined ? { dismissToast: toast } : {}),
    browserNotification: canDeliverBrowser
      ? {
          title,
          ...(body !== undefined ? { body } : {}),
          ...(event.tag !== undefined ? { tag: event.tag } : {}),
          ...(target !== null
            ? { url: `/${formatLocationHash({ primaryTarget: target, rightFrame: null, activeModal: null })}` }
            : {}),
          target,
        }
      : null,
  }
}
