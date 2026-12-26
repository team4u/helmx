import { useState, type ReactNode } from 'react'
import { Dialog, DialogTitle, MobileSheet, ModalDialog, SegmentedControl } from '@helmx/ui'
import { usePluginClientHost } from './host-port.js'
import { usePluginLocale } from './i18n.js'

export interface ConversationPreviewProps {
  conversationId?: number
  draft?: ReactNode
  closeDisabled?: boolean
  entryId?: number
  title: string
  mobile: boolean
  status?: ReactNode
  actions?: ReactNode
  artifacts: ReactNode
  view: 'chat' | 'artifacts'
  onViewChange: (view: 'chat' | 'artifacts') => void
  onClose: () => void
}

export function ConversationPreview({ conversationId, draft, closeDisabled, entryId, title, status, actions, mobile, view, artifacts, onViewChange, onClose }: ConversationPreviewProps) {
  const zh = usePluginLocale() === 'zh-CN'
  const filesLabel = zh ? '产物' : 'Artifacts'
  const Pane = usePluginClientHost().conversationPane
  const chat = view === 'chat'
  // Visiting files first should not load the conversation. Keep its composer mounted after first use.
  const [visited, setVisited] = useState(chat)
  if (chat && !visited) setVisited(true)
  const creating = conversationId === undefined
  const controls = creating ? null : <>
    <SegmentedControl<ConversationPreviewProps['view']> size="sm" aria-label={title} value={view} onValueChange={onViewChange} items={[
      { value: 'chat', label: zh ? '对话' : 'Conversation' },
      { value: 'artifacts', label: filesLabel },
    ]} />
    {status}
  </>
  const body = creating ? <div className="conversation-preview-draft">{draft}</div> : <>
    {visited && <div className="conversation-preview-chat" hidden={!chat}>
      <Pane key={conversationId} conversationId={conversationId} entryId={entryId} staged={chat} />
    </div>}
    {!chat && <div className="conversation-preview-files" role="region" tabIndex={0} aria-label={filesLabel}>{artifacts}</div>}
  </>
  return mobile ? <Dialog open onOpenChange={open => { if (!open && !closeDisabled) onClose() }}>
    <MobileSheet className={creating ? undefined : 'conversation-preview'} heading={<><DialogTitle className={creating ? undefined : 'sr-only'}>{title}</DialogTitle>{controls}</>}
      headerActions={actions}>{body}</MobileSheet>
  </Dialog> : <ModalDialog open dockable closeDisabled={closeDisabled} size={creating ? 'md' : 'lg'}
    className={creating ? undefined : 'conversation-preview'} title={creating ? title : <span className="sr-only">{title}</span>}
    windowTitle={title} titleExtra={controls} headerActions={actions} flushBody={!creating} onClose={onClose}>{body}</ModalDialog>
}
