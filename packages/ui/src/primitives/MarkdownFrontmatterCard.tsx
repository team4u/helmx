/**
 * Quiet Surface card for Markdown YAML frontmatter metadata (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import { Badge } from './InlineTags.js'
import type { CardVariant } from './Card.js'
import { KvGrid } from '../primitives.js'
import type { MarkdownFrontmatterField } from './markdown-frontmatter-model.js'

export interface MarkdownFrontmatterCardProps {
  fields: readonly MarkdownFrontmatterField[]
  title?: ReactNode
  variant?: CardVariant
  className?: string
}

const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/

function renderFieldValue(field: MarkdownFrontmatterField): ReactNode {
  if (field.kind === 'list') {
    if (field.items.length === 0) return <span className="md-frontmatter-empty">--</span>
    return (
      <div className="md-frontmatter-tags">
        {field.items.map((item, idx) => (
          <Badge key={`${field.key}:${idx}:${item}`} tone="neutral">{item}</Badge>
        ))}
      </div>
    )
  }
  if (field.value === '') return <span className="md-frontmatter-empty">--</span>
  if (field.kind === 'block') return <pre className="md-frontmatter-block mono selectable">{field.value}</pre>
  return (
    <span className={ISO_DATE_PREFIX_RE.test(field.value) ? 'md-frontmatter-scalar tabular-nums selectable' : 'md-frontmatter-scalar selectable'}>
      {field.value}
    </span>
  )
}

export function MarkdownFrontmatterCard({
  fields,
  title,
  variant = 'subtle',
  className,
}: MarkdownFrontmatterCardProps): ReactNode {
  if (fields.length === 0) return null
  const hasTitle = title !== undefined && title !== null && title !== false && title !== ''
  return (
    <section
      className={className ? `md-frontmatter-card ${className}` : 'md-frontmatter-card'}
      data-variant={variant}
      aria-label={typeof title === 'string' ? title : undefined}
    >
      {hasTitle ? (
        <div className="md-frontmatter-header">
          <span className="md-frontmatter-heading">
            <span className="md-frontmatter-title">{title}</span>
            <span className="md-frontmatter-sep" aria-hidden="true">·</span>
            <span className="md-frontmatter-lang mono" aria-hidden="true">yaml</span>
          </span>
        </div>
      ) : null}
      <div className="md-frontmatter-body">
        <KvGrid
          className="md-frontmatter-grid"
          items={fields.map((field) => ({
            key: <span className="md-frontmatter-key mono">{field.key}</span>,
            value: renderFieldValue(field),
          }))}
        />
      </div>
    </section>
  )
}
