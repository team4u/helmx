import type { ReactNode } from 'react'
import { HelmxIcon } from '@helmx/ui'

interface ConversationPreviewCardProps {
  title: string
  idText: string
  pinned?: boolean
  status?: string
  facts?: ReactNode
  children?: ReactNode
}

export function ConversationPreviewCard({ title, idText, pinned, status, facts, children }: ConversationPreviewCardProps) {
  return (
    <div className="conversation-preview-card">
      <div className="conversation-preview-head">
        {pinned && <HelmxIcon name="pin" size={11} className="conversation-preview-pin" />}
        <span className="conversation-preview-title truncate" title={title}>{title}</span>
        <span className="conversation-preview-id mono tabular-nums">{idText}</span>
      </div>
      {status && <div className="conversation-preview-status">{status}</div>}
      {facts && <div className="conversation-preview-facts tabular-nums">{facts}</div>}
      {children}
    </div>
  )
}

export function ConversationPreviewRow({ label, children, action }: { label: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="conversation-preview-row">
      <span className="conversation-preview-key">{label}</span>
      <div className="conversation-preview-value">{children}</div>
      {action}
    </div>
  )
}
