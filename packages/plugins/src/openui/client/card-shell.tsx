import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Button, CardSurface, CopyButton, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, HelmxIcon, IconButton,
  ModalDialog, PaneToolbar, PointDropdownMenu, copyToClipboard, useContextMenuTrigger, useIsomorphicLayoutEffect,
} from '@helmx/ui'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { CardLayoutPreview, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { CardProgram } from './use-card-program.ts'
import { OpenUiCardView, PreparedCardView, type CardViewState } from './card-view.tsx'
import { CardModalFeedbackContext } from './primitive-context.ts'
import { shellTr } from './shell-copy.ts'
import { pickPinnableParams, type CardParams } from './workspace/pinned-model.ts'
import './shell.css'

interface CardShellProps {
  cardId: string
  code: string
  title: string
  conversationId?: number
  detail?: ToolViewProps['detail']
  embedded?: boolean
  program: CardProgram
  pinned?: boolean
  onTogglePin?: (params: CardParams) => void
  workbench?: {
    customTitle?: string
    revision: number
    initialState: CardParams
    onBack: () => void
    onEditParams: (params: CardParams) => void
  }
}

const FOLD_HEIGHT = 560
const subscribe = () => () => {}
const clientSnapshot = () => true
const serverSnapshot = () => false

export function CardShell({ cardId, code, title, conversationId, detail, embedded, program, pinned, onTogglePin, workbench }: CardShellProps): ReactNode {
  const valid = !!program.ready && !program.waiting && !program.paramError
  const bindKeys = program.ready?.bindKeys
  const locale = usePluginLocale()
  const ctx = usePluginContext()
  const bodyId = useId()
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const [preview, setPreview] = useState(false)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [viewState, setViewState] = useState<CardViewState>()
  const refreshHandle = useRef<(() => Promise<boolean>) | null>(null)
  const params = useRef<CardParams>(workbench?.initialState ?? {})
  useIsomorphicLayoutEffect(() => {
    params.current = workbench?.initialState ?? {}
  }, [workbench?.initialState])
  const onStateChange = useCallback((state: Readonly<Record<string, unknown>>) => {
    // The runtime reports deliberate edits only. Preserve untouched bindings from the saved snapshot.
    if (bindKeys) params.current = pickPinnableParams({ ...workbench?.initialState, ...state }, bindKeys)
  }, [bindKeys, workbench?.initialState])

  // A portal keeps its React identity only while the target stays the same. Move the target itself
  // so both presentations share pending actions, results, unsaved fields and the refresh handle.
  const isClient = useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot)
  const [target] = useState(() => typeof document === 'undefined' ? null : document.createElement('div'))
  const host = isClient ? target : null
  const inline = useRef<HTMLDivElement | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const fullTrigger = useRef<HTMLButtonElement | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (!fullscreen && host) inline.current?.appendChild(host)
  }, [host, fullscreen])
  const attachDialog = useCallback((slot: HTMLDivElement | null) => {
    if (slot && host) slot.appendChild(host)
  }, [host])

  useEffect(() => {
    if (!host || fullscreen || workbench) return
    // Observe the unconstrained content, not the clipped viewport, so edits can also undo a fold.
    const measure = (): void => setOverflowing(host.scrollHeight > FOLD_HEIGHT + 24)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [host, fullscreen, workbench])
  const folded = overflowing && !expanded && !fullscreen
  const toggleFold = (): void => setExpanded(!expanded)
  const label = shellTr(locale, 'cardActions')
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.openui-more', disabled: fullscreen })
  const copy = async (): Promise<void> => {
    const copied = await copyToClipboard(code)
    ctx.notify(shellTr(locale, copied ? 'copied' : 'copyFailed'), copied ? 'success' : 'error')
  }
  const items = (
    <>
      {valid && viewState?.available && (
        <DropdownMenuItem icon="refresh-cw" disabled={viewState.refreshing}
          onSelect={() => { void refreshHandle.current?.() }}>
          {shellTr(locale, viewState.refreshing ? 'refreshing' : 'refresh')}
        </DropdownMenuItem>
      )}
      {onTogglePin && <DropdownMenuItem icon={pinned ? 'pin-off' : 'pin'} onSelect={() => onTogglePin(params.current)}>
        {shellTr(locale, pinned ? 'unpinFromWorkbench' : 'pinToWorkbench')}
      </DropdownMenuItem>}
      {workbench && valid && <DropdownMenuItem icon="settings" onSelect={() => workbench.onEditParams(params.current)}>
        {shellTr(locale, 'pinnedEditParams')}
      </DropdownMenuItem>}
      {!fullscreen && <DropdownMenuItem icon="maximize" onSelect={() => setFullscreen(true)}>{shellTr(locale, 'fullscreen')}</DropdownMenuItem>}
      {valid && !fullscreen && <DropdownMenuItem icon="layout" onSelect={() => setPreview(true)}>{shellTr(locale, 'layout')}</DropdownMenuItem>}
      {overflowing && !fullscreen && <DropdownMenuItem icon={folded ? 'chevron-down' : 'chevron-up'} aria-controls={bodyId}
        aria-expanded={!folded} onSelect={toggleFold}>{shellTr(locale, folded ? 'expandCard' : 'collapseCard')}</DropdownMenuItem>}
      {detail && <DropdownMenuItem icon="info" onSelect={() => {
        const button = fullscreen ? fullTrigger.current : trigger.current
        if (button) detail.onOpen(button)
      }}>{detail.label}</DropdownMenuItem>}
      <DropdownMenuItem icon="code" onSelect={() => setSourceOpen(true)}>{shellTr(locale, 'viewSource')}</DropdownMenuItem>
      <DropdownMenuItem icon="copy" onSelect={() => { void copy() }}>{shellTr(locale, 'copySource')}</DropdownMenuItem>
    </>
  )
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton ref={fullscreen ? fullTrigger : trigger} className="openui-more" size="sm" icon="more" label={label} />
      </DropdownMenuTrigger>
      <DropdownMenuContent portalled aria-label={label}>{items}</DropdownMenuContent>
    </DropdownMenu>
  )
  const actions = !workbench && !fullscreen && (
    <div className="openui-actions">
      {pinned && <span role="img" aria-label={shellTr(locale, 'pinnedBadge')}><HelmxIcon name="pin" size={12} /></span>}
      {viewState?.refreshing && <span role="status" aria-label={shellTr(locale, 'refreshing')}><HelmxIcon name="loader" size={12} className="spin-slow" /></span>}
      {menu}
    </div>
  )
  const view = (
    <CardModalFeedbackContext.Provider value={fullscreen}>
      <PreparedCardView result={program} key={workbench?.revision} code={code} conversationId={conversationId} chrome="embedded"
        initialState={workbench?.initialState} onStateChange={onStateChange}
        headerActions={valid && viewState?.hasTitle && actions} onViewStateChange={setViewState} refreshHandleRef={refreshHandle} />
    </CardModalFeedbackContext.Provider>
  )
  const content = (
    <>
      <PointDropdownMenu {...contextMenu.menuProps} aria-label={label}>{items}</PointDropdownMenu>
      <div ref={inline} id={bodyId} className="openui-body" data-folded={folded || undefined}
        style={folded ? { maxHeight: FOLD_HEIGHT } : undefined} onFocusCapture={folded ? (event) => {
          if (trigger.current?.contains(event.target) || !event.currentTarget.contains(event.target)) return
          if (event.target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom - 40) setExpanded(true)
        } : undefined}>
        {host ? createPortal(view, host) : view}
      </div>
      {folded && <Button size="sm" variant="ghost" icon="chevron-down" aria-controls={bodyId} aria-expanded={false} onClick={toggleFold}>
        {shellTr(locale, 'expandCard')}
      </Button>}
      {fullscreen && <ModalDialog open onClose={() => setFullscreen(false)} title={title} size="fullscreen" dockable
        defaultWindowMode="fullscreen" headerActions={menu} onCloseAutoFocus={(event) => {
          if (trigger.current) { event.preventDefault(); trigger.current.focus({ preventScroll: true }) }
        }}>
        <div ref={attachDialog} className="openui-body" />
      </ModalDialog>}
      {preview && <CardLayoutPreview source={{ language: 'ui', code, conversationId }} onClose={() => setPreview(false)}>
        {() => <OpenUiCardView code={code} conversationId={conversationId} readOnlyPreview initialState={workbench?.initialState} />}
      </CardLayoutPreview>}
      {sourceOpen && <ModalDialog open onClose={() => setSourceOpen(false)} title={shellTr(locale, 'sourceDialogTitle')} size="lg" dockable fullscreenOnMobile
        headerActions={<CopyButton text={code} ariaLabel={shellTr(locale, 'copySource')} />}>
        <pre className="openui-source selectable" tabIndex={0}><code>{code}</code></pre>
      </ModalDialog>}
    </>
  )
  const shell = {
    className: 'openui-shell', 'data-embedded': embedded || undefined, 'data-card-id': cardId,
    'aria-label': title, role: 'group', ...contextMenu.triggerProps,
  }
  if (workbench) return (
    <div {...shell}>
      <PaneToolbar density="compact" surface="transparent" border="none" label={title}
        start={<IconButton size="sm" icon="arrow-left" label={shellTr(locale, 'pinnedClose')} onClick={workbench.onBack} />}
        meta={workbench.customTitle && <span className="helmx-pane-toolbar-title">{workbench.customTitle}</span>} actions={!fullscreen && menu} />
      {content}
    </div>
  )
  return <CardSurface {...shell} actions={(!valid || !viewState?.hasTitle) && actions}>{content}</CardSurface>
}
