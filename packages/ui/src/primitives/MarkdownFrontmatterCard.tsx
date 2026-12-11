/**
 * Shared Quiet Surface card for Markdown YAML frontmatter metadata
 * (`MarkdownFrontmatterCard`): compact 26px hairline header + tight tabular
 * `<KvGrid>` that stays visually subordinate to prose and immune to `.msg-ai-body`
 * heading rules. Renders scalars cleanly (with `tabular-nums` for ISO timestamps),
 * flow/list arrays as compact `<Badge>` pills, and multi-line / nested blocks as
 * monospace text.
 *
 * Fast Refresh compliant: exports only React components and TS types.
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
    if (field.items.length === 0) {
      return <span className="md-frontmatter-empty">--</span>
    }
    return (
      <div className="md-frontmatter-tags">
        {field.items.map((item, idx) => (
          <Badge key={`${field.key}:${idx}:${item}`} tone="neutral">
            {item}
          </Badge>
        ))}
      </div>
    )
  }

  if (field.kind === 'block') {
    if (field.value === '') {
      return <span className="md-frontmatter-empty">--</span>
    }
    return <pre className="md-frontmatter-block mono selectable">{field.value}</pre>
  }

  if (field.value === '') {
    return <span className="md-frontmatter-empty">--</span>
  }
  const valueClass = ISO_DATE_PREFIX_RE.test(field.value)
    ? 'md-frontmatter-scalar tabular-nums selectable'
    : 'md-frontmatter-scalar selectable'
  return <span className={valueClass}>{field.value}</span>
}

export function MarkdownFrontmatterCard({
  fields,
  title,
  variant = 'subtle',
  className,
}: MarkdownFrontmatterCardProps): ReactNode {
  if (fields.length === 0) return null

  const rootClass = className ? `md-frontmatter-card ${className}` : 'md-frontmatter-card'
  const hasTitle = title !== undefined && title !== null && title !== false && title !== ''

  return (
    <section
      className={rootClass}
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
