/**
 * Quiet collapsible reading-view backlinks section (`NoteBacklinksSection`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type ReactNode } from 'react'
import { noteLineAnchor } from './models.ts'
import { Badge, HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export interface NoteBacklinkItem {
  vault: string
  path: string
  title: string
  excerpt?: string
  heading?: string
  line?: number
  endLine?: number
  revision?: string
}

export interface NoteBacklinksSectionProps {
  locale: HelmxLocale
  backlinks: readonly NoteBacklinkItem[]
  vaultLabels?: Readonly<Record<string, string>>
  currentVaultId?: string
  defaultOpen?: boolean
  onOpenNote: (vault: string, path: string, anchor?: string, revision?: string) => void
  className?: string
}

const BACKLINKS_HEADING: LocalizedText = { en: 'Mentioned by', 'zh-CN': '提及此篇的笔记' }

export function NoteBacklinksSection({
  locale, backlinks, vaultLabels, currentVaultId, defaultOpen = true, onOpenNote, className,
}: NoteBacklinksSectionProps): ReactNode {
  const [expanded, setExpanded] = useState(defaultOpen)
  if (backlinks.length === 0) return null

  const headingLabel = `${resolveLocalizedText(BACKLINKS_HEADING, locale)} (${backlinks.length})`

  return (
    <section className={className ? `notes-backlinks-section ${className}` : 'notes-backlinks-section'} aria-label={headingLabel}>
      <button type="button" className="notes-backlinks-toggle" aria-expanded={expanded} onClick={() => setExpanded((p) => !p)}>
        <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
        <HelmxIcon name="link-2" size={12} />
        <span className="tabular-nums">{headingLabel}</span>
      </button>
      {expanded ? (
        <div className="notes-backlinks-list" role="list">
          {backlinks.map((item, index) => {
            const isCrossVault = currentVaultId !== undefined ? item.vault !== currentVaultId : item.vault !== 'default'
            return (
              <div key={`${item.vault}:${item.path}:${item.line ?? 0}:${index}`} role="listitem" className="notes-backlink-item">
                <button type="button" className="notes-backlink-row flex-col w-full" onClick={() => onOpenNote(item.vault, item.path, noteLineAnchor(item.line, item.endLine), item.revision)}>
                  <span className="notes-backlink-row-head flex-row min-w-0">
                    <span className="notes-backlink-title truncate">{item.title || item.path}</span>
                    {isCrossVault ? <Badge tone="neutral">{vaultLabels?.[item.vault] ?? item.vault}</Badge> : null}
                  </span>
                  <span className="notes-backlink-path mono truncate text-muted">{item.heading ? `${item.path} · ${item.heading}` : item.path}</span>
                  {item.excerpt !== undefined && item.excerpt.trim() !== '' ? (
                    <span className="notes-backlink-excerpt line-clamp-2">{item.excerpt}</span>
                  ) : null}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}
