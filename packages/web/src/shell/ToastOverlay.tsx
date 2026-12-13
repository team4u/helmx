import { useRef, useState } from 'react'
import { Button, HelmxIcon, IconButton } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { errorText } from '../lib/error-text.js'
import { useConversations, useNotices, useStoreActions } from '../lib/store-context.js'
import { resolveTargetString, type ResolvedTarget, type ToastNotice } from '../lib/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'

/**
 * Resolve the single standard "View" action target of a notice:
 * - explicit `target` wins;
 * - otherwise parses declarative `view` deep-link strings (returning null when unresolvable).
 */
function resolveNoticeTarget(
  notice: Pick<ToastNotice, 'target' | 'view'>,
  conversations: ConversationSummary[],
): ResolvedTarget | null {
  if (notice.target !== undefined) return notice.target
  if (notice.view !== undefined) {
    return resolveTargetString(notice.view, conversations)
  }
  return null
}

const MAX_VISIBLE_TOASTS = 4

function ToastOverlayList({ notices }: { notices: ReadonlyArray<ToastNotice> }) {
  const conversations = useConversations()
  const { openTarget, dismissNotice, pauseNoticeTimer, resumeNoticeTimer, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [pendingActionIds, setPendingActionIds] = useState<ReadonlySet<string>>(() => new Set())
  const pendingActionIdsRef = useRef<Set<string>>(new Set())

  const runCustomAction = async (notice: ToastNotice): Promise<void> => {
    const action = notice.action
    if (action === undefined || pendingActionIdsRef.current.has(notice.id)) return
    pendingActionIdsRef.current.add(notice.id)
    setPendingActionIds(new Set(pendingActionIdsRef.current))
    pauseNoticeTimer(notice.id)
    try {
      await action.onAction()
      if (action.dismissOnClick !== false) {
        dismissNotice(notice.id)
      } else {
        resumeNoticeTimer(notice.id)
      }
    } catch (err) {
      dismissNotice(notice.id)
      pushNotice({
        type: 'notification',
        level: 'error',
        ...(notice.tag !== undefined ? { tag: notice.tag } : {}),
        title: t('shell.toast.actionFailedTitle', { action: action.label }),
        body: errorText(err),
      })
    } finally {
      pendingActionIdsRef.current.delete(notice.id)
      setPendingActionIds(new Set(pendingActionIdsRef.current))
    }
  }

  const visibleNotices = (
    notices.length > MAX_VISIBLE_TOASTS ? notices.slice(-MAX_VISIBLE_TOASTS) : notices
  )
    .slice()
    .reverse()

  return (
    <div className="toast-overlay" data-helmx-toast-overlay="true" role="region" aria-label={t('shell.toast.region')}>
      {visibleNotices.map((n) => {
        const hasBody = Boolean(n.body?.trim())
        const isCompact = !hasBody
        const iconName = n.level === 'error' ? 'alert-circle' : n.level === 'warning' ? 'alert-triangle' : 'info'
        const isActionPending = pendingActionIds.has(n.id)
        const customActionButton = n.action ? (
          <Button
            variant="secondary"
            size="xs"
            icon={n.action.icon}
            pending={isActionPending}
            disabled={isActionPending}
            className="toast-action-btn toast-custom-action-btn"
            aria-label={n.action.ariaLabel ?? n.action.label}
            onClick={() => {
              void runCustomAction(n)
            }}
          >
            <span>{n.action.label}</span>
          </Button>
        ) : null
        const actionTarget = resolveNoticeTarget(n, conversations)
        const viewButton = actionTarget ? (
          <Button
            variant="secondary"
            size="xs"
            className="toast-action-btn"
            disabled={isActionPending}
            onClick={() => {
              openTarget(actionTarget)
              dismissNotice(n.id)
            }}
          >
            <span>{t('shell.toast.view')}</span>
            <HelmxIcon name="arrow-right" size={11} />
          </Button>
        ) : null
        const actionsNode =
          customActionButton !== null || viewButton !== null ? (
            <>
              {customActionButton}
              {viewButton}
            </>
          ) : null

        return (
          <div
            key={n.id}
            data-notice-id={n.id}
            data-level={n.level}
            data-compact={isCompact ? 'true' : undefined}
            data-swipe-ignore="true"
            role={n.level === 'error' ? 'alert' : 'status'}
            className="toast-item"
            onMouseEnter={() => pauseNoticeTimer(n.id)}
            onMouseLeave={() => {
              if (!pendingActionIdsRef.current.has(n.id)) resumeNoticeTimer(n.id)
            }}
            onFocus={() => pauseNoticeTimer(n.id)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                if (!pendingActionIdsRef.current.has(n.id)) resumeNoticeTimer(n.id)
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.defaultPrevented && !pendingActionIdsRef.current.has(n.id)) {
                event.preventDefault()
                event.stopPropagation()
                dismissNotice(n.id)
              }
            }}
          >
            <span className="toast-icon" aria-hidden="true">
              <HelmxIcon name={iconName} size={14} />
            </span>
            <div className="toast-content">
              <div className="toast-title">{n.title}</div>
              {hasBody && <div className="toast-body">{n.body}</div>}
              {!isCompact && actionsNode && <div className="toast-actions">{actionsNode}</div>}
            </div>
            {isCompact && actionsNode ? <div className="toast-trailing">{actionsNode}</div> : null}
            <IconButton
              variant="ghost"
              size="xs"
              className="toast-close-btn"
              icon="x"
              disabled={isActionPending}
              aria-label={t('shell.toast.dismiss')}
              onClick={() => dismissNotice(n.id)}
            />
          </div>
        )
      })}
    </div>
  )
}

export function ToastOverlay() {
  const notices = useNotices()
  if (notices.length === 0) return null
  return <ToastOverlayList notices={notices} />
}
