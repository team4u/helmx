import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, HelmxIcon, IconButton } from '@helmx/ui'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { errorText } from '../lib/error-text.js'
import { isImeComposing } from '../lib/ime.js'
import { useConversations, useNotices, useStoreActions } from '../lib/store-context.js'
import { resolveTargetString, type ToastNotice } from '../lib/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'

const FOCUSABLE_SEL =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
const MAX_VISIBLE_TOASTS = 4

const listDialogFocusables = (dialog: HTMLElement): HTMLElement[] =>
  Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)).filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-disabled') !== 'true' &&
      el.getAttribute('aria-hidden') !== 'true' &&
      el.getAttribute('tabindex') !== '-1' &&
      isElementVisibleInDocument(el, { stopAt: dialog, checkInert: true, checkVisibilityStyle: true }),
  )

const isRootTarget = (target: EventTarget | null): boolean =>
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  (target === null || target === window || target === document || target === document.body || target === document.documentElement)

const enclosingActiveModal = (el: HTMLElement): HTMLElement | null => {
  const dlg = el.closest<HTMLElement>('[role="dialog"][aria-modal="true"]')
  return dlg !== null && !dlg.hasAttribute('inert') && dlg.getAttribute('aria-hidden') !== 'true' ? dlg : null
}

function ToastOverlayList({ notices }: { notices: ReadonlyArray<ToastNotice> }) {
  const conversations = useConversations()
  const { openTarget, dismissNotice, pauseNoticeTimer, resumeNoticeTimer, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const pendingRef = useRef<Set<string>>(new Set())
  const overlayRef = useRef<HTMLDivElement | null>(null)

  const dismissWithFocusReturn = useCallback(
    (noticeId: string, toastItem?: HTMLElement | null): void => {
      const overlay = overlayRef.current
      if (typeof document !== 'undefined' && overlay !== null) {
        const active = document.activeElement
        const item =
          toastItem ??
          Array.from(overlay.querySelectorAll<HTMLElement>('.toast-item[data-notice-id]')).find(
            (el) => el.getAttribute('data-notice-id') === noticeId,
          ) ??
          null
        if (item !== null && active instanceof Node && item.contains(active)) {
          enclosingActiveModal(overlay)?.focus({ preventScroll: true })
        }
      }
      dismissNotice(noticeId)
    },
    [dismissNotice],
  )

  // Window-capture Escape: dismiss focused toast before Radix DismissableLayer closes an underlying drawer.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onCapture = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      const overlay = overlayRef.current
      if (overlay === null) return
      const raw = isRootTarget(event.target) ? document.activeElement : event.target
      const item = raw instanceof Element ? raw.closest<HTMLElement>('.toast-item[data-notice-id]') : null
      const id = item && overlay.contains(item) ? item.getAttribute('data-notice-id') : null
      if (!id) return
      event.preventDefault()
      event.stopPropagation()
      if (!pendingRef.current.has(id)) dismissWithFocusReturn(id, item)
    }
    window.addEventListener('keydown', onCapture, { capture: true })
    return () => window.removeEventListener('keydown', onCapture, { capture: true })
  }, [dismissWithFocusReturn])

  const handleOverlayKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab' || event.defaultPrevented || isImeComposing(event)) return
    const dlg = enclosingActiveModal(event.currentTarget)
    const focusables = dlg ? listDialogFocusables(dlg) : []
    if (focusables.length === 0) return
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (!event.shiftKey && active === focusables[focusables.length - 1]) {
      event.preventDefault()
      focusables[0]!.focus({ preventScroll: true })
    } else if (event.shiftKey && active === focusables[0]) {
      event.preventDefault()
      focusables[focusables.length - 1]!.focus({ preventScroll: true })
    }
  }, [])

  const runCustomAction = async (notice: ToastNotice): Promise<void> => {
    const action = notice.action
    if (!action || pendingRef.current.has(notice.id)) return
    pendingRef.current.add(notice.id)
    setPendingIds(new Set(pendingRef.current))
    pauseNoticeTimer(notice.id)
    try {
      await action.onAction()
      if (action.dismissOnClick !== false) dismissWithFocusReturn(notice.id)
      else resumeNoticeTimer(notice.id)
    } catch (err) {
      dismissWithFocusReturn(notice.id)
      pushNotice({
        type: 'notification',
        level: 'error',
        ...(notice.tag !== undefined ? { tag: notice.tag } : {}),
        title: t('shell.toast.actionFailedTitle', { action: action.label }),
        body: errorText(err),
      })
    } finally {
      pendingRef.current.delete(notice.id)
      setPendingIds(new Set(pendingRef.current))
    }
  }

  const visible = (notices.length > MAX_VISIBLE_TOASTS ? notices.slice(-MAX_VISIBLE_TOASTS) : notices).slice().reverse()

  return (
    <div
      ref={overlayRef}
      className="toast-overlay"
      data-helmx-toast-overlay="true"
      role="region"
      aria-live="polite"
      aria-label={t('shell.toast.region')}
      onKeyDown={handleOverlayKeyDown}
    >
      {visible.map((n) => {
        const hasBody = Boolean(n.body?.trim())
        const isCompact = !hasBody
        const iconName = n.level === 'error' ? 'alert-circle' : n.level === 'warning' ? 'alert-triangle' : 'info'
        const pending = pendingIds.has(n.id)
        const target = n.target ?? (n.view !== undefined ? resolveTargetString(n.view, conversations) : null)
        const actionsNode =
          n.action || target ? (
            <>
              {n.action && (
                <Button
                  variant="secondary"
                  size="xs"
                  icon={n.action.icon}
                  pending={pending}
                  disabled={pending}
                  className="toast-action-btn toast-custom-action-btn"
                  aria-label={n.action.ariaLabel ?? n.action.label}
                  onClick={() => void runCustomAction(n)}
                >
                  <span>{n.action.label}</span>
                </Button>
              )}
              {target && (
                <Button
                  variant="secondary"
                  size="xs"
                  className="toast-action-btn"
                  disabled={pending}
                  onClick={() => {
                    openTarget(target)
                    dismissNotice(n.id)
                  }}
                >
                  <span>{t('shell.toast.view')}</span>
                  <HelmxIcon name="arrow-right" size={11} />
                </Button>
              )}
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
              if (!pendingRef.current.has(n.id)) resumeNoticeTimer(n.id)
            }}
            onFocus={() => pauseNoticeTimer(n.id)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null) && !pendingRef.current.has(n.id)) {
                resumeNoticeTimer(n.id)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.defaultPrevented && !isImeComposing(e) && !pendingRef.current.has(n.id)) {
                e.preventDefault()
                e.stopPropagation()
                dismissWithFocusReturn(n.id, e.currentTarget)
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
              disabled={pending}
              aria-label={t('shell.toast.dismiss')}
              onClick={(e) => dismissWithFocusReturn(n.id, e.currentTarget.closest<HTMLElement>('.toast-item[data-notice-id]'))}
            />
          </div>
        )
      })}
    </div>
  )
}

export function ToastOverlay() {
  const notices = useNotices()
  return notices.length === 0 ? null : <ToastOverlayList notices={notices} />
}
