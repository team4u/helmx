import type { ReactNode } from 'react'

export interface ToolDetailSectionProps {
  title?: ReactNode
  actions?: ReactNode
  children: ReactNode
}

export function ToolDetailSection({ title, actions, children }: ToolDetailSectionProps) {
  return (
    <section className="helmx-tool-detail-section">
      {title != null || actions != null ? (
        <div className="helmx-tool-detail-section-header">
          {title != null ? <h3>{title}</h3> : null}
          {actions != null ? <div className="helmx-tool-detail-section-actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  )
}

export function ToolDetailText({ text }: { text: string }) {
  return <div className="helmx-tool-detail-text selectable">{text}</div>
}
