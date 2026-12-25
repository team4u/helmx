/**
 * Unified card shell for builtin:json-render: one toolbar for every card (view source, copy data,
 * pin/unpin to the workbench, fullscreen, fold long cards). Wraps the runtime `JsonCardView` without
 * changing its permissions: fullscreen and source dialogs only change layout, never `readOnlyPreview`.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Badge, IconButton, ModalDialog, Tooltip, copyToClipboard } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { CardModalFeedbackContext } from './primitive-context.ts'
import { shellTr } from './shell-copy.ts'
import './shell.css'

export const JR_CARD_FOLD_THRESHOLD_PX = 560
const COPY_STATUS_RESET_MS = 1_500

export interface CardShellProps {
  /** Stable identity of this card within the conversation (pin/unpin key). */
  cardId: string
  code: string
  /** Parsed JSON to copy as data (falls back to `code` when unparsable). */
  data: unknown
  title: string
  readOnlyPreview: boolean
  embedded: boolean
  pinned: boolean
  /** False on surfaces without a conversation scope (pinning could not persist; the button is hidden, not silently no-op). */
  canPin?: boolean
  onTogglePin: () => void
  /** Slot for runtime-provided controls (refresh) placed left of the shell's own buttons. */
  extraToolbar?: ReactNode
  children: ReactNode
}

type FoldState = 'auto' | 'expanded' | 'collapsed'

export function CardShell({ cardId, code, data, title, readOnlyPreview, embedded, pinned, canPin = true, onTogglePin, extraToolbar, children }: CardShellProps): ReactNode {
  const locale = usePluginLocale()
  const bodyId = useId()
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [overflowing, setOverflowing] = useState(false)
  const [foldState, setFoldState] = useState<FoldState>('auto')
  const [sourceOpen, setSourceOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'ok' | 'fail'>('idle')

  useEffect(() => () => { if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current) }, [])

  // Measure once per content change so long cards fold without a layout feedback loop.
  useEffect(() => {
    const el = bodyRef.current
    if (el === null) return
    const measure = (): void => { setOverflowing(el.scrollHeight > JR_CARD_FOLD_THRESHOLD_PX + 24) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [children])

  const folded = overflowing && foldState !== 'expanded'
  const toggleFold = (): void => setFoldState((prev) => (prev === 'expanded' ? 'collapsed' : 'expanded'))

  const copyData = useCallback(() => {
    let text: string
    try { text = JSON.stringify(data, null, 2) } catch { text = code }
    void copyToClipboard(text).then((ok) => {
      setCopyStatus(ok ? 'ok' : 'fail')
      if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current)
      resetTimerRef.current = setTimeout(() => setCopyStatus('idle'), COPY_STATUS_RESET_MS)
    })
  }, [code, data])

  const toolbar = (
    <div className="jr-shell-toolbar" role="group" aria-label={shellTr(locale, 'cardActions')}>
      {readOnlyPreview ? <Badge tone="neutral">{shellTr(locale, 'readOnlyBadge')}</Badge> : null}
      {pinned ? <Badge tone="accent">{shellTr(locale, 'pinnedBadge')}</Badge> : null}
      {extraToolbar}
      <Tooltip content={shellTr(locale, 'viewSource')}>
        <IconButton variant="ghost" size="xs" icon="code" label={shellTr(locale, 'viewSource')} onClick={() => setSourceOpen(true)} />
      </Tooltip>
      <Tooltip content={shellTr(locale, copyStatus === 'ok' ? 'jsonCopied' : 'copyData')}>
        <IconButton variant="ghost" size="xs" icon={copyStatus === 'ok' ? 'check' : 'copy'} label={shellTr(locale, 'copyData')} onClick={copyData} />
      </Tooltip>
      {canPin ? (
        <Tooltip content={shellTr(locale, pinned ? 'unpinFromWorkbench' : 'pinToWorkbench')}>
          <IconButton
            variant="ghost" size="xs" icon="pin" active={pinned}
            label={shellTr(locale, pinned ? 'unpinFromWorkbench' : 'pinToWorkbench')} onClick={onTogglePin}
          />
        </Tooltip>
      ) : null}
      <Tooltip content={shellTr(locale, 'fullscreen')}>
        <IconButton variant="ghost" size="xs" icon="maximize" label={shellTr(locale, 'fullscreen')} onClick={() => setFullscreen(true)} />
      </Tooltip>
      {overflowing ? (
        <Tooltip content={shellTr(locale, folded ? 'expandCard' : 'collapseCard')}>
          <IconButton
            variant="ghost" size="xs" icon={folded ? 'chevron-down' : 'chevron-up'}
            label={shellTr(locale, folded ? 'expandCard' : 'collapseCard')}
            aria-expanded={!folded} aria-controls={bodyId} onClick={toggleFold}
          />
        </Tooltip>
      ) : null}
    </div>
  )

  return (
    <div className={embedded ? 'jr-shell jr-shell--embedded' : 'jr-shell'} data-card-id={cardId} data-folded={folded ? 'true' : 'false'}>
      <div className="jr-shell-head">
        <span className="jr-shell-title truncate">{title}</span>
        {toolbar}
      </div>
      <div ref={bodyRef} id={bodyId} className={folded ? 'jr-shell-body jr-shell-body--folded' : 'jr-shell-body'}>{children}</div>
      {folded ? (
        <button type="button" className="jr-shell-expand-bar" onClick={() => setFoldState('expanded')}>
          <span>{shellTr(locale, 'collapsedSummary')}</span>
        </button>
      ) : null}
      <CardSourceDialog open={sourceOpen} onOpenChange={setSourceOpen} code={code} copy={copyData} />
      <ModalDialog open={fullscreen} onClose={() => setFullscreen(false)} title={title} size="fullscreen" dockable flushBody className="jr-shell-fullscreen-dialog">
        <div className="jr-shell jr-shell--embedded jr-shell--fullscreen"><CardModalFeedbackContext.Provider value={true}>{children}</CardModalFeedbackContext.Provider></div>
      </ModalDialog>
    </div>
  )
}

/** Unified "View source" dialog (shared by the card shell and the streaming placeholder). */
export function CardSourceDialog({ open, onOpenChange, code, copy }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  code: string
  copy?: () => void
}): ReactNode {
  const locale = usePluginLocale()
  return (
    <ModalDialog
      open={open} onClose={() => onOpenChange(false)} title={shellTr(locale, 'sourceDialogTitle')} size="lg" dockable
      headerActions={copy !== undefined ? <IconButton variant="ghost" size="sm" icon="copy" label={shellTr(locale, 'copyData')} onClick={copy} /> : undefined}
    >
      <pre className="jr-shell-pre selectable" tabIndex={0}><code>{code}</code></pre>
    </ModalDialog>
  )
}
