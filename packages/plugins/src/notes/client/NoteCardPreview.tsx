/**
 * Lightweight, non-interactive Markdown preview renderer for `builtin:notes` stream cards.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { Fragment, memo, useMemo, type ReactNode } from 'react'
import { HelmxIcon } from '@helmx/ui'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { parseCardInlineTokens, parseCardMarkdownBlocks, type CardAlertKind, type CardBlockNode } from './card-markdown.ts'

export interface NoteCardPreviewProps {
  text: string
  locale: HelmxLocale
}

const ALERT_LABELS: Readonly<Record<CardAlertKind, { en: string; 'zh-CN': string }>> = {
  note: { en: 'Note', 'zh-CN': '提示' },
  tip: { en: 'Tip', 'zh-CN': '技巧' },
  important: { en: 'Important', 'zh-CN': '重要' },
  warning: { en: 'Warning', 'zh-CN': '警告' },
  caution: { en: 'Caution', 'zh-CN': '警示' },
}

function renderInline(text: string, locale: HelmxLocale): ReactNode {
  const tokens = parseCardInlineTokens(text)
  if (tokens.length === 0) return null
  const imageFallback = locale === 'zh-CN' ? '图片' : 'Image'
  return tokens.map((tok, idx) => {
    switch (tok.kind) {
      case 'text': return <Fragment key={idx}>{tok.text}</Fragment>
      case 'strong': return <strong key={idx}>{tok.text}</strong>
      case 'em': return <em key={idx}>{tok.text}</em>
      case 'del': return <del key={idx}>{tok.text}</del>
      case 'code': return <code key={idx} className="notes-card-md-code">{tok.text}</code>
      case 'link': return <span key={idx} className="notes-card-md-link">{tok.text}</span>
      case 'image': return <span key={idx} className="notes-card-md-image"><HelmxIcon name="paperclip" size={10} /><span>{tok.alt || imageFallback}</span></span>
    }
  })
}

const alignStyle = (align: string | undefined) => (align && align !== 'left' ? { textAlign: align as 'center' | 'right' } : undefined)

function renderBlock(block: CardBlockNode, index: number, locale: HelmxLocale): ReactNode {
  switch (block.kind) {
    case 'heading':
      return <div key={index} className="notes-card-md-heading">{renderInline(block.text, locale)}</div>
    case 'paragraph':
      return (
        <p key={index} className="notes-card-md-p">
          {block.text.split('\n').map((line, i) => <Fragment key={i}>{i > 0 ? <br /> : null}{renderInline(line, locale)}</Fragment>)}
        </p>
      )
    case 'code':
      return <pre key={index} className="notes-card-md-pre"><code>{block.code}</code></pre>
    case 'blockquote':
      return (
        <blockquote key={index} className={block.alertKind ? `notes-card-md-quote notes-card-md-quote--${block.alertKind}` : 'notes-card-md-quote'}>
          {block.alertKind ? <div className="notes-card-md-alert-label">{ALERT_LABELS[block.alertKind][locale]}</div> : null}
          {block.lines.map((line, i) => <p key={i} className="notes-card-md-p">{renderInline(line, locale)}</p>)}
        </blockquote>
      )
    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul'
      return (
        <ListTag key={index} className="notes-card-md-list">
          {block.items.map((item, i) => (
            <li key={i} className={item.checked !== undefined ? 'notes-card-md-item notes-card-md-item--task' : 'notes-card-md-item'}>
              {item.checked !== undefined ? (
                <span className="notes-card-md-check" data-checked={item.checked ? 'true' : 'false'} aria-hidden="true">
                  {item.checked ? <HelmxIcon name="check" size={9} /> : null}
                </span>
              ) : null}
              <span className={item.checked === true ? 'notes-card-md-task-done' : undefined}>{renderInline(item.text, locale)}</span>
            </li>
          ))}
        </ListTag>
      )
    }
    case 'table':
      return (
        <div key={index} className="notes-card-md-table-wrap">
          <table className="notes-card-md-table">
            <thead>
              <tr>
                {block.headers.map((cell, c) => <th key={c} style={alignStyle(block.alignments[c])}>{cell !== '' ? renderInline(cell, locale) : '\u00A0'}</th>)}
              </tr>
            </thead>
            {block.rows.length > 0 ? (
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => <td key={c} style={alignStyle(block.alignments[c])}>{cell !== '' ? renderInline(cell, locale) : '\u00A0'}</td>)}
                  </tr>
                ))}
              </tbody>
            ) : null}
          </table>
        </div>
      )
  }
}

export const NoteCardPreview = memo(function NoteCardPreview({ text, locale }: NoteCardPreviewProps): ReactNode {
  const blocks = useMemo(() => parseCardMarkdownBlocks(text), [text])
  if (blocks.length === 0) return null
  return (
    <div className="notes-card-preview">
      <div className="notes-card-preview-clip">
        <div className="notes-card-md">{blocks.map((block, idx) => renderBlock(block, idx, locale))}</div>
      </div>
    </div>
  )
})
NoteCardPreview.displayName = 'NoteCardPreview'
