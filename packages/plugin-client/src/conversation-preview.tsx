import { useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { IconButton, ModalDialog, SegmentedControl, type ModalDialogProps } from '@helmx/ui'
import { ConversationPreviewContext, usePluginClientHost } from './host-port.js'
import { useKeyedHostSubscription } from './internal/hooks.js'
import { usePluginLocale } from './i18n.js'

type PreviewView = 'chat' | 'artifacts'

export type ConversationPreviewProps = {
  conversationId?: number
  draft?: ReactNode
  closeDisabled?: boolean
  entryId?: number
  askId?: string
  title: string
  mobile?: boolean
  status?: ReactNode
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

export function ConversationPreview({ conversationId, draft, closeDisabled, entryId, askId, title, status, actions, openLabel, suspended, onSuspendedChange, mobile, view, artifacts, onViewChange, onClose, onCloseAutoFocus }: ConversationPreviewProps) {
  const zh = usePluginLocale() === 'zh-CN'
  const filesLabel = zh ? '产物' : 'Artifacts'
  const host = usePluginClientHost()
  const Pane = host.conversationPane
  const error = useKeyedHostSubscription(host, conversationId === undefined ? undefined : `conversation:${conversationId}`,
    host.subscribeLoadError, host.getLoadError, undefined)
  const parent = useContext(ConversationPreviewContext)
  const [anchor, locate] = useState({ conversationId, entryId, askId, current: entryId, currentAsk: askId })
  if (anchor.conversationId !== conversationId || anchor.entryId !== entryId || anchor.askId !== askId) {
    locate({ conversationId, entryId, askId, current: entryId, currentAsk: askId })
  }
  const selectedAsk = useRef<{ paneId?: number; requestId?: string; ask?: { conversationId: number; id: string } }>(undefined)
  const onAskSelect = useCallback((ask?: { conversationId: number; id: string }) => {
    selectedAsk.current = { paneId: conversationId, requestId: anchor.currentAsk, ask }
  }, [conversationId, anchor.currentAsk])
  const chatOnly = onViewChange === undefined
  const chat = view === 'chat'
  // Visiting files first should not load the conversation. Keep its composer mounted after first use.
  const [visited, setVisited] = useState(chat)
  if (chat && !visited) setVisited(true)
  const creating = conversationId === undefined
  const dismiss = () => { onClose(true); parent.dismiss?.() }
  const navigate = (split: boolean) => {
    if (creating) return
    dismiss()
    const target = `conversation:${conversationId}${anchor.current ? `?entry=${anchor.current}` : ''}`
    const selection = selectedAsk.current
    const requested = anchor.currentAsk === undefined ? undefined : { conversationId, id: anchor.currentAsk }
    const ask = selection && selection.paneId === conversationId && selection.requestId === anchor.currentAsk ? selection.ask : requested
    const pendingAsk = ask && host.getConversationPendingAsks(ask.conversationId).some(item => item.id === ask.id && item.status === 'pending') ? ask.id : undefined
    if (split) host.openConversationInSplit(conversationId, anchor.current, pendingAsk)
    else host.openTarget(target, { askId: pendingAsk, tabMode: 'pinned', history: 'push' })
  }
  const tools = creating || error ? actions : <>
    {actions}
    <IconButton size="sm" icon="panel-right" label={zh ? '在工作台打开' : 'Open in workbench'} onClick={() => navigate(true)} />
    <IconButton size="sm" icon="arrow-up-right" label={openLabel ?? (zh ? '打开会话' : 'Open conversation')} onClick={() => navigate(false)} />
  </>
  const controls = creating ? null : <>
    {chatOnly ? <span className="text-muted mono truncate">#{conversationId}</span> : <SegmentedControl<PreviewView> size="sm" aria-label={title} value={view} onValueChange={onViewChange} items={[
      { value: 'chat', label: zh ? '对话' : 'Conversation' },
      { value: 'artifacts', label: filesLabel },
    ]} />}
    {status}
    {mobile && tools}
  </>
  const body = creating ? <div className="conversation-preview-draft">{draft}</div> : <>
    {visited && <div className="conversation-preview-chat" hidden={!chat}>
      <ConversationPreviewContext.Provider value={{ dismiss, open(id, entry, origin, options) {
        if (id === conversationId) {
          if (entry !== undefined || options?.askId !== undefined) locate({ ...anchor, current: entry, currentAsk: options?.askId })
          return
        }
        onClose()
        parent.open(id, entry, origin, options)
      } }}>
        <Pane key={conversationId} conversationId={conversationId} entryId={anchor.current} askId={anchor.currentAsk} onAskSelect={onAskSelect} staged={chat} />
      </ConversationPreviewContext.Provider>
    </div>}
    {!chat && <div className="conversation-preview-files" role="region" tabIndex={0} aria-label={filesLabel}>{artifacts}</div>}
  </>
  return <ModalDialog open allowFullscreen mobilePreview suspended={suspended} onSuspendedChange={onSuspendedChange} sheet={mobile} closeDisabled={closeDisabled} size={creating ? 'md' : 'lg'}
    className={creating ? undefined : 'conversation-preview'} title={creating ? title : <span className="sr-only">{title}</span>}
    titleExtra={controls} headerActions={mobile && !creating ? undefined : tools} flushBody={!creating} onClose={() => onClose()} onCloseAutoFocus={onCloseAutoFocus}>{body}</ModalDialog>
}
