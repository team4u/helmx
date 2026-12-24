import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, HelmxIcon, IconButton, useIsomorphicLayoutEffect, useTopOverlayContent } from '@helmx/ui'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { errorText } from '../lib/error-text.js'
import { isImeComposing } from '../lib/ime.js'
import { isBriefNotice, isTransientNotice, selectVisibleNotices } from '../lib/toast-notice-model.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import {
  useAuthenticated,
  useConversations,
  useGroupedUi,
  useNotices,
  usePluginDocsSubset,
  usePlugins,
  useStoreActions,
} from '../lib/store-context.js'
import type { ResolvedTarget, ToastNotice } from '../lib/types.js'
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

interface ToastOverlayProps {
  container?: HTMLElement | null
  onView?: (target: ResolvedTarget) => void
}

const isDocumentVisible = () => typeof document === 'undefined' || !document.hidden
const subscribeToVisibility = (listener: () => void) => {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

function ToastOverlayList({ notices, container = null, onView }: ToastOverlayProps & { notices: ReadonlyArray<ToastNotice> }) {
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
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [deferredIds, setDeferredIds] = useState<readonly string[]>([])
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const [clippedIds, setClippedIds] = useState<ReadonlySet<string>>(() => new Set())
  const runningTimersRef = useRef(new Set<string>())
  const lastExternalFocus = useRef<HTMLElement | null>(null)
  const overflowRef = useRef<HTMLButtonElement | null>(null)
  const isMobile = useIsMobileViewport()
  const pageVisible = useSyncExternalStore(subscribeToVisibility, isDocumentVisible, isDocumentVisible)
  const topOverlayContent = useTopOverlayContent()
  const suspended = topOverlayContent !== undefined && !topOverlayContent?.contains(container)
  const engagedIds = useMemo(() => {
    const ids = new Set(pendingActionIds)
    if (hoveredId !== null) ids.add(hoveredId)
    if (focusedId !== null) ids.add(focusedId)
    return ids
  }, [pendingActionIds, hoveredId, focusedId])
  const visibleNotices = useMemo(
    () => selectVisibleNotices(notices, isMobile ? 1 : 2, engagedIds, deferredIds),
    [notices, isMobile, engagedIds, deferredIds],
  )
  const queuedCount = notices.length - visibleNotices.length

  useIsomorphicLayoutEffect(() => {
    const visible = new Set(visibleNotices.map(({ id }) => id))
    const next = new Set(suspended || !pageVisible ? [] : visibleNotices.filter(({ id }) => !engagedIds.has(id) && !clippedIds.has(id)).map(({ id }) => id))
    if (hoveredId !== null && (suspended || !visible.has(hoveredId))) setHoveredId(null)
    if (focusedId !== null && (suspended || !visible.has(focusedId))) setFocusedId(null)
    for (const id of runningTimersRef.current) {
      if (!next.has(id)) pauseNoticeTimer(id)
    }
    for (const id of next) resumeNoticeTimer(id)
    runningTimersRef.current = next
  }, [visibleNotices, engagedIds, clippedIds, focusedId, hoveredId, suspended, pageVisible, pauseNoticeTimer, resumeNoticeTimer])

  useIsomorphicLayoutEffect(() => () => {
    for (const id of runningTimersRef.current) pauseNoticeTimer(id)
    runningTimersRef.current.clear()
  }, [pauseNoticeTimer])

  useEffect(() => {
    const list = listRef.current
    if (suspended || list === null || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver((entries) => {
      setClippedIds((previous) => {
        const next = new Set(previous)
        for (const { target, intersectionRatio } of entries) {
          const id = target.getAttribute('data-notice-id')!
          if (intersectionRatio < 0.99) next.add(id)
          else next.delete(id)
        }
        const present = new Set(visibleNotices.map(({ id }) => id))
        for (const id of next) if (!present.has(id)) next.delete(id)
        return next.size === previous.size && [...next].every((id) => previous.has(id)) ? previous : next
      })
    }, { root: list, threshold: 0.99 })
    for (const item of list.querySelectorAll('.toast-item')) observer.observe(item)
    return () => observer.disconnect()
  }, [suspended, visibleNotices])

  const cycleNotices = () => {
    const visibleIds = new Set(visibleNotices.map(({ id }) => id))
    const present = new Set(notices.map(({ id }) => id))
    overflowRef.current?.focus({ preventScroll: true })
    setHoveredId(null)
    setDeferredIds([...deferredIds.filter((id) => present.has(id) && !visibleIds.has(id)), ...visibleIds])
  }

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

  const returnFocus = useCallback(() => {
    const enclosingDialog = overlayRef.current?.closest<HTMLElement>('[role="dialog"][aria-modal="true"]')
    if (enclosingDialog && !enclosingDialog.hasAttribute('inert') && enclosingDialog.getAttribute('aria-hidden') !== 'true') {
      enclosingDialog.focus({ preventScroll: true })
    } else if (lastExternalFocus.current?.isConnected) {
      lastExternalFocus.current.focus({ preventScroll: true })
    }
  }, [])

  const trackOverflow = useCallback((node: HTMLButtonElement | null) => {
    const previous = overflowRef.current
    overflowRef.current = node
    if (previous !== null && previous === document.activeElement && node === null) returnFocus()
  }, [returnFocus])

  const dismissWithFocusReturn = useCallback(
    (noticeId: string, toastItem?: HTMLElement | null): void => {
      setHoveredId((id) => id === noticeId ? null : id)
      setFocusedId((id) => id === noticeId ? null : id)
      const overlay = overlayRef.current
      const item = toastItem ?? Array.from(overlay?.querySelectorAll<HTMLElement>('.toast-item') ?? [])
        .find((candidate) => candidate.dataset.noticeId === noticeId)
      if (item?.contains(document.activeElement)) returnFocus()
      dismissNotice(noticeId)
    },
    [dismissNotice, returnFocus],
  )

  // Window-capture Escape priority: when focus or target is inside a toast item (including inside
  // a modal drawer dialog whose Radix DismissableLayer listens on document capture), dismiss the
  // focused toast first without closing the drawer underneath; pending actions block dismissal.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onWindowKeyDownCapture = (event: KeyboardEvent): void => {
      if (suspended || event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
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
  }, [dismissWithFocusReturn, suspended])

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
      hidden={suspended}
      inert={suspended || undefined}
      role="region"
      aria-live={suspended ? 'off' : 'polite'}
      aria-label={t('shell.toast.region')}
      onKeyDown={handleOverlayKeyDown}
      onFocus={(event) => {
        const previous = event.relatedTarget
        if (previous instanceof HTMLElement && !event.currentTarget.contains(previous)) lastExternalFocus.current = previous
      }}
    >
      <div className="toast-items" ref={listRef}>
        {visibleNotices.map((n) => {
          const hasBody = Boolean(n.body?.trim())
          const isBrief = isBriefNotice(n)
          const iconName = n.level === 'error' ? 'alert-circle' : n.level === 'warning' ? 'alert-triangle' : n.level === 'success' ? 'check' : 'info'
          const isActionPending = pendingActionIds.has(n.id)
          const customActionButton = n.action ? (
            <Button
              variant="inline"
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
                variant="inline"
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
              variant="inline"
              size="xs"
              className="toast-action-btn"
              disabled={isActionPending}
              onClick={() => {
                if (onView) onView(actionTarget)
                else openTarget(actionTarget)
                dismissWithFocusReturn(n.id)
              }}
            >
              <span>{t('shell.toast.view')}</span>
              <HelmxIcon name="arrow-right" size={11} />
            </Button>
          ) : null
          const actionCount = [customActionButton, dismissIndicatorButton, viewButton].filter(Boolean).length
          const isCompact = isTransientNotice(n) && !hasBody && actionCount <= 1
          const actionsNode = actionCount > 0 ? (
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
              onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHoveredId(n.id) }}
              onPointerLeave={() => setHoveredId((id) => id === n.id ? null : id)}
              onFocus={() => setFocusedId(n.id)}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setFocusedId((id) => id === n.id ? null : id)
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
              {(!isCompact || actionsNode === null) && (
                <span className="toast-icon" aria-hidden="true">
                  <HelmxIcon name={iconName} size={14} />
                </span>
              )}
              <div className="toast-content">
                <div className="toast-title">{n.title}</div>
                {hasBody && <div className="toast-body">{n.body}</div>}
                {!isCompact && actionsNode && <div className="toast-actions">{actionsNode}</div>}
              </div>
              {isCompact && actionsNode && <div className="toast-trailing">{actionsNode}</div>}
              {!isBrief && (
                <IconButton
                  variant="ghost"
                  size="xs"
                  className="toast-close-btn"
                  icon={<HelmxIcon name="x" size={14} />}
                  disabled={isActionPending}
                  aria-label={t('shell.toast.dismiss')}
                  onClick={(event) => {
                    dismissWithFocusReturn(n.id, event.currentTarget.closest<HTMLElement>('.toast-item[data-notice-id]'))
                  }}
                />
              )}
            </div>
          )
        })}
      </div>
      {queuedCount > 0 && (
        <Button
          ref={trackOverflow}
          variant="secondary"
          size="sm"
          className="toast-overflow-btn"
          data-swipe-ignore="true"
          icon={<HelmxIcon name="chevron-right" size={12} />}
          onClick={cycleNotices}
        >
          {t('shell.toast.more', { count: queuedCount })}
        </Button>
      )}
    </div>
  )
}

export function ToastOverlay(props: ToastOverlayProps) {
  const notices = useNotices()
  if (notices.length === 0) return null
  return <ToastOverlayList {...props} notices={notices} />
}
