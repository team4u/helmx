import { useCallback, useContext, useMemo, useRef, useState, type ContextType, type ReactNode } from 'react'
import { IconButton, isElementVisibleInDocument, KeepAliveBoundary, ModalDialog, SegmentedControl, useIsomorphicLayoutEffect, type ModalDialogProps } from '@helmx/ui'
import { ConversationPreviewContext, PreviewNavigationContext, PluginClientHostContext, usePluginClientHost, type ConversationPreviewTarget, type PluginClientHostPort } from './host-port.js'
import { useKeyedHostSubscription } from './internal/hooks.js'
import { usePluginLocale } from './i18n.js'

type PreviewView = 'chat' | 'artifacts'
type PreviewPage = Omit<ConversationPreviewTarget, 'conversationId'> & { conversationId?: number; origin?: HTMLElement }
type SelectedAsk = { ask?: { conversationId: number; id: string } }

export type ConversationPreviewProps = {
  conversationId?: number
  draft?: ReactNode
  closeDisabled?: boolean
  entryId?: number
  askId?: string
  title: string
  mobile?: boolean
  actions?: ReactNode
  openLabel?: string
  suspended?: boolean
  onSuspendedChange?: (value: boolean) => void
  onClose: (navigating?: boolean) => void
  onCloseAutoFocus?: ModalDialogProps['onCloseAutoFocus']
} & (
  | { view: PreviewView; artifacts: ReactNode; onViewChange: (view: PreviewView) => void }
  | { view: 'chat'; artifacts?: never; onViewChange?: never }
)

export function ConversationPreview({ conversationId, draft, closeDisabled, entryId, askId, title, actions, openLabel, suspended, onSuspendedChange, mobile, view, artifacts, onViewChange, onClose, onCloseAutoFocus }: ConversationPreviewProps) {
  const zh = usePluginLocale() === 'zh-CN'
  const filesLabel = zh ? '产物' : 'Artifacts'
  const enclosingHost = usePluginClientHost()
  const host = useContext(PreviewNavigationContext)?.workspace ?? enclosingHost
  const parent = useContext(ConversationPreviewContext)
  const source = useMemo<PreviewPage>(() => ({ conversationId, entryId, askId }), [conversationId, entryId, askId])
  const [navigation, setNavigation] = useState({ source, pages: [source] })
  const [locallySuspended, setLocallySuspended] = useState(false)
  const isSuspended = suspended ?? locallySuspended
  const setSuspended = onSuspendedChange ?? setLocallySuspended
  const pages = navigation.source === source ? navigation.pages : [source]
  if (navigation.source !== source) setNavigation({ source, pages })
  const page = pages[pages.length - 1]!
  const currentId = page.conversationId
  const visit = useMemo(() => ({ page, isSuspended }), [page, isSuspended])
  const nested = pages.length > 1
  const atSource = currentId === conversationId
  const creating = currentId === undefined
  const summary = useKeyedHostSubscription(host, currentId, host.subscribeConversationSummaryState, host.getConversationSummaryState, undefined)
  const currentTitle = atSource ? title : summary?.summary?.title || `#${currentId}`
  const error = useKeyedHostSubscription(host, creating ? undefined : `conversation:${currentId}`,
    host.subscribeLoadError, host.getLoadError, undefined)
  const selectedAsks = useRef(new WeakMap<PreviewPage, SelectedAsk>())
  const activeBody = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null | undefined>(undefined)
  useIsomorphicLayoutEffect(() => {
    const origin = returnFocus.current
    const body = activeBody.current
    if (origin === undefined || !body) return
    returnFocus.current = undefined
    const dialog = body.closest<HTMLElement>('[role="dialog"]')
    if (origin && body.contains(origin) && isElementVisibleInDocument(origin, { checkInert: true })) {
      origin.focus({ preventScroll: true })
      if (body.ownerDocument.activeElement === origin) return
    }
    dialog?.focus({ preventScroll: true })
  }, [page])

  const { dismiss: dismissParent } = parent
  const dismiss = useCallback(() => { onClose(true); dismissParent?.() }, [onClose, dismissParent])
  useIsomorphicLayoutEffect(() => {
    const body = activeBody.current
    if (!body || closeDisabled || isSuspended) return
    const handOff = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === 'workbench') dismiss()
    }
    body.addEventListener('helmx:hand-off-preview', handOff)
    return () => body.removeEventListener('helmx:hand-off-preview', handOff)
  }, [page, dismiss, closeDisabled, isSuspended])
  const showPage = (index: number, target?: ConversationPreviewTarget) => {
    const previous = pages[index]!
    const locate = target && (target.entryId !== undefined || target.askId !== undefined)
    if (index === pages.length - 1 && !locate) return
    if (index < pages.length - 1) returnFocus.current = pages[index + 1]?.origin ?? null
    setNavigation({ source, pages: [...pages.slice(0, index), locate ? { ...previous, ...target } : previous] })
  }
  const leaveMissing = () => {
    if (nested) showPage(pages.length - 2)
    else onClose()
  }
  const revealHere = (target: ConversationPreviewTarget, beforeReuse?: () => void): boolean => {
    const index = pages.findIndex(item => item.conversationId === target.conversationId)
    if (index === -1) return false
    beforeReuse?.()
    showPage(index, target)
    if (isSuspended) setSuspended(false)
    return true
  }
  const reopen = useRef(revealHere)
  useIsomorphicLayoutEffect(() => { reopen.current = revealHere })
  useIsomorphicLayoutEffect(() => parent.registerPreview?.((target, beforeReuse) => reopen.current(target, beforeReuse)), [parent.registerPreview])
  useIsomorphicLayoutEffect(() => {
    if (currentId !== undefined && parent.visibleWorkspace?.includes(currentId)) dismiss()
  }, [currentId, parent.visibleWorkspace, dismiss])

  const reveal = (target: ConversationPreviewTarget, beforeReuse?: () => void): boolean =>
    revealHere(target, beforeReuse) || (parent.reveal?.(target, () => { beforeReuse?.(); onClose() }) ?? false)
  const open = (id: number, entry?: number, origin?: HTMLElement, options?: { askId?: string; replace?: boolean }) => {
    const target = { conversationId: id, entryId: entry, askId: options?.askId }
    if (closeDisabled || parent.validate?.(target) === false) return
    if (reveal(target) || parent.reuseWorkspace?.(target, dismiss) || parent.reusePreview?.(target, () => onClose())) return
    const focused = activeBody.current?.ownerDocument.activeElement
    returnFocus.current = null
    const replace = options?.replace
    const from = replace ? page.origin : origin ?? (focused instanceof HTMLElement ? focused : undefined)
    setNavigation({ source, pages: [...(replace ? pages.slice(0, -1) : pages), { ...target, origin: from }] })
  }
  const navigate = (split: boolean) => {
    if (creating) return
    const target = `conversation:${currentId}${page.entryId ? `?entry=${page.entryId}` : ''}`
    const selection = selectedAsks.current.get(page)
    const ask = selection ? selection.ask : page.askId === undefined ? undefined : { conversationId: currentId, id: page.askId }
    const pendingAsk = ask && host.getConversationPendingAsks(ask.conversationId).some(item => item.id === ask.id && item.status === 'pending') ? ask.id : undefined
    if (split) host.openConversationInSplit(currentId, page.entryId, pendingAsk, dismiss)
    else host.openTarget(target, { askId: pendingAsk, tabMode: 'pinned', history: 'push' }, dismiss)
  }

  const rootActions = atSource ? actions : undefined
  const tools = creating || error ? rootActions : <>
    {rootActions}
    <IconButton size="sm" icon="panel-right" label={zh ? '在工作台打开' : 'Open in workbench'} onClick={() => navigate(true)} />
    <IconButton size="sm" icon="arrow-up-right" label={(atSource && openLabel) || (zh ? '打开会话' : 'Open conversation')} onClick={() => navigate(false)} />
  </>
  const controls = creating ? null : <>
    {nested && <IconButton size="sm" icon="arrow-left" label={zh ? '返回上一层' : 'Go back'} disabled={closeDisabled} onClick={() => showPage(pages.length - 2)} />}
    {!atSource || onViewChange === undefined ? <span className="text-muted mono truncate">#{currentId}</span> : <SegmentedControl<PreviewView> size="sm" aria-label={title} value={view} onValueChange={onViewChange} items={[
      { value: 'chat', label: zh ? '对话' : 'Conversation' },
      { value: 'artifacts', label: filesLabel },
    ]} />}
    {mobile && tools}
  </>
  const preview = { ...parent, dismiss, open, reveal }
  return <PreviewScope host={host} preview={preview} active={!isSuspended && !closeDisabled} visit={visit}
    onMissing={summary?.missing && !closeDisabled ? leaveMissing : undefined}>
    <ModalDialog open allowFullscreen mobilePreview suspended={isSuspended} onSuspendedChange={setSuspended} sheet={mobile} closeDisabled={closeDisabled} size={creating ? 'md' : 'lg'}
      className={creating ? undefined : 'conversation-preview'} title={creating ? title : <span className="sr-only">{currentTitle}</span>}
      titleExtra={controls} headerActions={mobile && !creating ? undefined : tools} flushBody={!creating}
      onEscapeKeyDown={event => {
        if (!nested) return
        event.preventDefault()
        showPage(pages.length - 2)
      }} onClose={() => onClose()} onCloseAutoFocus={onCloseAutoFocus}>
      {pages.map(item => {
        const active = item === page
        const chat = item.conversationId !== conversationId || view === 'chat'
        return <KeepAliveBoundary key={item.conversationId ?? 'draft'} active={active}>
          <div className="conversation-preview-page" ref={active ? activeBody : undefined} inert={!active}>
            {item.conversationId === undefined ? <div className="conversation-preview-draft">{draft}</div> :
              <PreviewPageBody conversationId={item.conversationId} page={item} active={active} chat={chat} filesLabel={filesLabel}
                artifacts={item.conversationId === conversationId ? artifacts : undefined} selectedAsks={selectedAsks.current} />}
          </div>
        </KeepAliveBoundary>
      })}
    </ModalDialog>
  </PreviewScope>
}

function PreviewScope({ host, preview, active, visit, onMissing, children }: {
  host: PluginClientHostPort; preview: ContextType<typeof ConversationPreviewContext>
  active: boolean; visit: object; onMissing?: () => void; children: ReactNode
}) {
  // A replacement can delete its source before the reply arrives. Only that operation delays automatic removal.
  const [replacing, setReplacing] = useState<{ visit: object }>()
  useIsomorphicLayoutEffect(() => { if (replacing?.visit !== visit) onMissing?.() }, [replacing, visit, onMissing])
  // Back and resume reuse the mounted editor, but must not revive its earlier callbacks.
  const current = useMemo<{ visit: object; value?: typeof preview }>(() => ({ visit }), [visit])
  useIsomorphicLayoutEffect(() => {
    current.value = active ? preview : undefined
    return () => { current.value = undefined }
  }, [active, current, preview])
  const open = useCallback<typeof preview.open>((...args) => current.value?.open(...args), [current])
  const dismiss = useCallback(() => current.value?.dismiss?.(), [current])
  const replace = useCallback(async (destination: Promise<number>) => {
    setReplacing(current)
    try {
      const id = await destination
      open(id, undefined, undefined, { replace: true })
      return id
    } finally { setReplacing(pending => pending === current ? undefined : pending) }
  }, [current, open])
  const navigation = useMemo<PluginClientHostPort>(() => ({
    ...host,
    openTarget(target, options) { if (current.value) host.openTarget(target, options, dismiss) },
    openConversationInSplit(id, entry, ask) { if (current.value) host.openConversationInSplit(id, entry, ask, dismiss) },
    openAgentStandby(profile, options) {
      if (!current.value || !host.openAgentStandby(profile, options)) return false
      dismiss()
      return true
    },
    openWorkbench: host.openWorkbench && (options => { if (current.value) host.openWorkbench!(options, dismiss) }),
  }), [host, current, dismiss])
  const scope = useMemo(() => ({ workspace: host, open, dismiss, replace }), [host, open, dismiss, replace])
  return <PreviewNavigationContext.Provider value={scope}>
    <PluginClientHostContext.Provider value={navigation}>
      <ConversationPreviewContext.Provider value={{ ...preview, open, dismiss }}>{children}</ConversationPreviewContext.Provider>
    </PluginClientHostContext.Provider>
  </PreviewNavigationContext.Provider>
}

function PreviewPageBody({ conversationId, page, active, chat, filesLabel, artifacts, selectedAsks }: {
  conversationId: number; page: PreviewPage; active: boolean; chat: boolean; filesLabel: string; artifacts: ReactNode
  selectedAsks: WeakMap<PreviewPage, SelectedAsk>
}) {
  const Pane = usePluginClientHost().conversationPane
  const onAskSelect = useCallback((ask?: SelectedAsk['ask']) => { selectedAsks.set(page, { ask }) }, [page, selectedAsks])
  // Visiting files first should not load the conversation. Keep its composer mounted after first use.
  const [visited, setVisited] = useState(chat)
  if (chat && !visited) setVisited(true)
  return <>
    {visited && <div className="conversation-preview-chat" hidden={!chat}>
      <Pane conversationId={conversationId} entryId={page.entryId} askId={page.askId} onAskSelect={onAskSelect} staged={active && chat} />
    </div>}
    {!chat && <div className="conversation-preview-files" role="region" tabIndex={0} aria-label={filesLabel}>{artifacts}</div>}
  </>
}
