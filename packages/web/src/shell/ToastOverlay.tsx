import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, HelmxIcon, IconButton } from '@helmx/ui'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { errorText } from '../lib/error-text.js'
import { isImeComposing } from '../lib/ime.js'
import {
  useAuthenticated,
  useConversations,
  useGroupedUi,
  useNotices,
  usePluginDocsSubset,
  usePlugins,
  useStoreActions,
} from '../lib/store-context.js'
import type { ToastNotice } from '../lib/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { OmniboxDismissIndicatorAction } from '../omnibox/item-helpers.js'
import { executeOmniboxDismissAction } from './activity-dismiss.js'
import {
  collectNoticeDismissDocRefs,
  resolveNoticeTarget,
  resolveToastDismissAction,
} from './toast-dismiss-model.js'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function listDialogFocusables(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-disabled') !== 'true' &&
      el.getAttribute('aria-hidden') !== 'true' &&
      el.getAttribute('tabindex') !== '-1' &&
      isElementVisibleInDocument(el, {
        stopAt: dialog,
        checkInert: true,
        checkVisibilityStyle: true,
      }),
  )
}

function isDocumentRootEventTarget(target: EventTarget | null): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  return (
    target === null ||
    target === window ||
    target === document ||
    target === document.body ||
    target === document.documentElement
  )
}

const MAX_VISIBLE_TOASTS = 4

function ToastOverlayList({ notices }: { notices: ReadonlyArray<ToastNotice> }) {
  const authenticated = useAuthenticated()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const {
    openTarget,
    dismissNotice,
    pauseNoticeTimer,
    resumeNoticeTimer,
    pushNotice,
    ensurePluginDoc,
    invokePluginAction,
  } = useStoreActions()
  const { t } = useWebLocale()
  const [pendingActionIds, setPendingActionIds] = useState<ReadonlySet<string>>(() => new Set())
  const pendingActionIdsRef = useRef<Set<string>>(new Set())
  const hoveredNoticeIdsRef = useRef<Set<string>>(new Set())
  const overlayRef = useRef<HTMLDivElement | null>(null)

  const visibleNotices = useMemo(
    () =>
      (notices.length > MAX_VISIBLE_TOASTS ? notices.slice(-MAX_VISIBLE_TOASTS) : notices)
        .slice()
        .reverse(),
    [notices],
  )

  const dismissDocRefs = useMemo(
    () =>
      collectNoticeDismissDocRefs(visibleNotices, {
        conversations,
        plugins,
        screens: groupedUi.screens,
      }),
    [visibleNotices, conversations, plugins, groupedUi.screens],
  )
  const dismissDocKeys = useMemo(
    () => dismissDocRefs.map((ref) => `${ref.pluginId}/${ref.doc}`),
    [dismissDocRefs],
  )
  const pluginDocs = usePluginDocsSubset(dismissDocKeys)

  useEffect(() => {
    if (!authenticated || dismissDocRefs.length === 0) return
    for (const ref of dismissDocRefs) {
      if (!Object.hasOwn(pluginDocs, `${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [authenticated, dismissDocRefs, pluginDocs, ensurePluginDoc])

  const isNoticeHoveredOrFocused = useCallback((noticeId: string): boolean => {
    if (hoveredNoticeIdsRef.current.has(noticeId)) return true
    const overlay = overlayRef.current
    if (typeof document === 'undefined' || overlay === null) return false
    const active = document.activeElement
    if (!(active instanceof Node)) return false
    for (const candidate of overlay.querySelectorAll<HTMLElement>('.toast-item[data-notice-id]')) {
      if (candidate.getAttribute('data-notice-id') === noticeId) {
        return candidate.contains(active)
      }
    }
    return false
  }, [])

  useEffect(() => {
    const present = new Set(notices.map((n) => n.id))
    for (const id of hoveredNoticeIdsRef.current) {
      if (!present.has(id)) hoveredNoticeIdsRef.current.delete(id)
    }
  }, [notices])

  const dismissWithFocusReturn = useCallback(
    (noticeId: string, toastItem?: HTMLElement | null): void => {
      hoveredNoticeIdsRef.current.delete(noticeId)
      const overlay = overlayRef.current
      if (typeof document !== 'undefined' && overlay !== null) {
        const active = document.activeElement
        let item = toastItem ?? null
        if (item === null) {
          for (const candidate of overlay.querySelectorAll<HTMLElement>('.toast-item[data-notice-id]')) {
            if (candidate.getAttribute('data-notice-id') === noticeId) {
              item = candidate
              break
            }
          }
        }
        const activeInsideItem =
          item !== null && active instanceof Node && item.contains(active)
        if (activeInsideItem) {
          const enclosingDialog = overlay.closest<HTMLElement>('[role="dialog"][aria-modal="true"]')
          if (
            enclosingDialog !== null &&
            !enclosingDialog.hasAttribute('inert') &&
            enclosingDialog.getAttribute('aria-hidden') !== 'true'
          ) {
            enclosingDialog.focus({ preventScroll: true })
          }
        }
      }
      dismissNotice(noticeId)
    },
    [dismissNotice],
  )

  // Window-capture Escape priority: when focus or target is inside a toast item (including inside
  // a modal drawer dialog whose Radix DismissableLayer listens on document capture), dismiss the
  // focused toast first without closing the drawer underneath; pending actions block dismissal.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onWindowKeyDownCapture = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      const overlay = overlayRef.current
      if (overlay === null) return
      const rawTarget = isDocumentRootEventTarget(event.target) ? document.activeElement : event.target
      const toastItem =
        rawTarget instanceof Element ? rawTarget.closest<HTMLElement>('.toast-item[data-notice-id]') : null
      if (toastItem === null || !overlay.contains(toastItem)) return
      const noticeId = toastItem.getAttribute('data-notice-id')
      if (noticeId === null || noticeId === '') return
      event.preventDefault()
      event.stopPropagation()
      if (pendingActionIdsRef.current.has(noticeId)) return
      dismissWithFocusReturn(noticeId, toastItem)
    }
    window.addEventListener('keydown', onWindowKeyDownCapture, { capture: true })
    return () => {
      window.removeEventListener('keydown', onWindowKeyDownCapture, { capture: true })
    }
  }, [dismissWithFocusReturn])

  // Keep Tab / Shift+Tab trapped inside an enclosing modal dialog when ToastOverlay is rendered
  // via a React portal from App into the open drawer DOM (synthetic Tab bypasses DialogContent).
  const handleOverlayKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab' || event.defaultPrevented || isImeComposing(event)) return
    const modalDialog = event.currentTarget.closest<HTMLElement>('[role="dialog"][aria-modal="true"]')
    if (modalDialog === null || modalDialog.hasAttribute('inert') || modalDialog.getAttribute('aria-hidden') === 'true') {
      return
    }
    const focusables = listDialogFocusables(modalDialog)
    if (focusables.length === 0) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus({ preventScroll: true })
    } else if (event.shiftKey && active === first) {
      event.preventDefault()
      last.focus({ preventScroll: true })
    }
  }, [])

  const runCustomAction = async (notice: ToastNotice): Promise<void> => {
    const action = notice.action
    if (action === undefined || pendingActionIdsRef.current.has(notice.id)) return
    pendingActionIdsRef.current.add(notice.id)
    setPendingActionIds(new Set(pendingActionIdsRef.current))
    pauseNoticeTimer(notice.id)
    try {
      await action.onAction()
      if (action.dismissOnClick !== false) {
        dismissWithFocusReturn(notice.id)
      } else {
        resumeNoticeTimer(notice.id)
      }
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
      pendingActionIdsRef.current.delete(notice.id)
      setPendingActionIds(new Set(pendingActionIdsRef.current))
    }
  }

  const runDismissIndicator = async (
    notice: ToastNotice,
    action: OmniboxDismissIndicatorAction,
  ): Promise<void> => {
    if (pendingActionIdsRef.current.has(notice.id)) return
    pendingActionIdsRef.current.add(notice.id)
    setPendingActionIds(new Set(pendingActionIdsRef.current))
    pauseNoticeTimer(notice.id)
    try {
      const ok = await executeOmniboxDismissAction(action, {
        conversations,
        invokePluginAction,
        pushNotice,
        t,
      })
      if (ok) {
        dismissWithFocusReturn(notice.id)
      } else if (!isNoticeHoveredOrFocused(notice.id)) {
        resumeNoticeTimer(notice.id)
      }
    } finally {
      pendingActionIdsRef.current.delete(notice.id)
      setPendingActionIds(new Set(pendingActionIdsRef.current))
    }
  }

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
        const dismissIndicatorAction = resolveToastDismissAction(n, {
          conversations,
          plugins,
          screens: groupedUi.screens,
          pluginDocs,
        })
        const dismissIndicatorButton =
          dismissIndicatorAction !== null ? (
            <Button
              variant="secondary"
              size="xs"
              icon={<HelmxIcon name="check" size={11} />}
              pending={isActionPending}
              disabled={isActionPending}
              className="toast-action-btn toast-dismiss-indicator-btn"
              data-toast-dismiss-action={dismissIndicatorAction.kind}
              onClick={() => {
                void runDismissIndicator(n, dismissIndicatorAction)
              }}
            >
              <span>{t(dismissIndicatorAction.labelKey)}</span>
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
          customActionButton !== null || dismissIndicatorButton !== null || viewButton !== null ? (
            <>
              {customActionButton}
              {dismissIndicatorButton}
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
            onMouseEnter={() => {
              hoveredNoticeIdsRef.current.add(n.id)
              pauseNoticeTimer(n.id)
            }}
            onMouseLeave={() => {
              hoveredNoticeIdsRef.current.delete(n.id)
              if (!pendingActionIdsRef.current.has(n.id)) resumeNoticeTimer(n.id)
            }}
            onFocus={() => pauseNoticeTimer(n.id)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                if (!pendingActionIdsRef.current.has(n.id)) resumeNoticeTimer(n.id)
              }
            }}
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                !event.defaultPrevented &&
                !isImeComposing(event) &&
                !pendingActionIdsRef.current.has(n.id)
              ) {
                event.preventDefault()
                event.stopPropagation()
                dismissWithFocusReturn(n.id, event.currentTarget)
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
              onClick={(event) => {
                dismissWithFocusReturn(n.id, event.currentTarget.closest<HTMLElement>('.toast-item[data-notice-id]'))
              }}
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
