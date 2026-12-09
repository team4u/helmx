/**
 * Pure delivery model for server-pushed `NotificationEvent` frames (zero React/DOM
 * dependencies, directly unit-testable):
 * - Resolves bilingual `LocalizedText` `title`/`body` against the active UI locale;
 * - Resolves the click-through `ResolvedTarget` (`view` takes precedence over `conversationId`);
 * - Computes `isTargetCurrentlyViewed` so notifications declaring `suppressWhenViewing: true`
 *   do not spam an in-page toast while the user is already staring at that exact target
 *   (e.g. an open `WorkflowRunDrawer` matching `screen:<plugin>/<screen>?run=<id>`);
 * - Decides background OS browser notification delivery (`browser: true`) via the exact
 *   same `shouldDeliverQuietNotification` gate used by `use-quiet-notifier`.
 */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type NotificationEvent,
} from '@helmx/protocol/browser'
import {
  shouldDeliverQuietNotification,
  type BrowserNotificationPermission,
} from '../shell/quiet-notify-model.js'
import { activeRightStageFrame, type RightStageFrame, type RightStageState } from './right-stage-model.js'
import { isSameResolvedTarget, resolveTargetString, type ResolvedTarget, type ToastNotice } from './types.js'
import { formatLocationHash } from './url-hash-model.js'

export interface NoticeDeliveryPlan {
  /** Resolved in-page toast payload, or `null` when suppressed by `suppressWhenViewing`. */
  toast: Omit<ToastNotice, 'id' | 'createdAt'> | null
  /** Background browser notification payload, or `null` when not requested or gated off. */
  browserNotification: {
    title: string
    body?: string
    tag?: string
    url?: string
    target: ResolvedTarget | null
  } | null
}

function frameMatchesTarget(frame: RightStageFrame | null | undefined, target: ResolvedTarget): boolean {
  if (frame === null || frame === undefined) return false
  if (frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact') return false
  return resolvedTargetMatches(frame, target)
}

/**
 * Whether `viewed` currently displays `target`:
 * - For plugin `screen` targets, every param explicitly required by `target.params` must
 *   match `viewed.params` (extra unrelated params like `tab=runs` on `viewed` still match,
 *   so `screen:builtin:workflow/library?run=wf_1` suppresses while viewing `?tab=runs&run=wf_1`).
 * - All other targets use canonical `isSameResolvedTarget` equality.
 */
export function resolvedTargetMatches(viewed: ResolvedTarget | null, target: ResolvedTarget): boolean {
  if (viewed === null) return false
  if (viewed.kind === 'screen' && target.kind === 'screen') {
    if (viewed.pluginId !== target.pluginId || viewed.screenId !== target.screenId) return false
    const required = target.params
    if (required === undefined) return true
    const current = viewed.params ?? {}
    return Object.entries(required).every(([key, value]) => Object.hasOwn(current, key) && current[key] === value)
  }
  return isSameResolvedTarget(viewed, target)
}

/** Whether `target` is currently visible in the primary stage or an open (non-collapsed) right stage. */
export function isNoticeTargetCurrentlyViewed(
  target: ResolvedTarget | null,
  primaryTarget: ResolvedTarget | null,
  rightStage: RightStageState,
  rightCollapsed: boolean,
): boolean {
  if (target === null) return false
  if (resolvedTargetMatches(primaryTarget, target)) return true
  if (rightCollapsed) return false
  return frameMatchesTarget(activeRightStageFrame(rightStage), target)
}

export function resolveNotificationEventTarget(
  event: Pick<NotificationEvent, 'view' | 'conversationId'>,
  conversations: ReadonlyArray<ConversationSummary>,
): ResolvedTarget | null {
  if (event.view !== undefined) {
    return resolveTargetString(event.view, conversations)
  }
  if (event.conversationId !== undefined) {
    return { kind: 'conversation', conversationId: event.conversationId }
  }
  return null
}

/** Plan in-page toast and optional OS browser notification delivery for one SSE `notification` event. */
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
  if (title === '') {
    return { toast: null, browserNotification: null }
  }

  const resolvedTarget = resolveNotificationEventTarget(event, conversations)
  const suppressToast =
    event.suppressWhenViewing === true &&
    isNoticeTargetCurrentlyViewed(resolvedTarget, input.primaryTarget, input.rightStage, input.rightCollapsed)

  const toast: Omit<ToastNotice, 'id' | 'createdAt'> | null = suppressToast
    ? null
    : {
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

  const browserNotification = canDeliverBrowser
    ? {
        title,
        ...(body !== undefined ? { body } : {}),
        ...(event.tag !== undefined ? { tag: event.tag } : {}),
        ...(resolvedTarget !== null
          ? {
              url: `/${formatLocationHash({ primaryTarget: resolvedTarget, rightFrame: null, activeModal: null })}`,
            }
          : {}),
        target: resolvedTarget,
      }
    : null

  return { toast, browserNotification }
}
