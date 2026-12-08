/**
 * Quiet collapsible reading-view backlinks section (`NoteBacklinksSection`).
 *
 * - Renders `null` when `backlinks.length === 0`;
 * - Displays `"提及此篇的笔记 (N)"` / `"Mentioned by (N)"` with
 *   `<HelmxIcon name="link-2" size={12} />`;
 * - Shows a neutral vault `<Badge>` on cross-vault references.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type ReactNode } from 'react'
import { Badge, HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export interface NoteBacklinkItem {
  vault: string
  path: string
  title: string
  excerpt?: string
}

export interface NoteBacklinksSectionProps {
  locale: HelmxLocale
  backlinks: readonly NoteBacklinkItem[]
  vaultLabels?: Readonly<Record<string, string>>
  /** Active vault ID; when omitted, vaults other than `'default'` show a vault badge. */
  currentVaultId?: string
  /** Initial expanded state (defaults to `true`). */
  defaultOpen?: boolean
  onOpenNote: (vault: string, path: string) => void
  className?: string
}

const BACKLINKS_COPY = {
  headingPrefix: { en: 'Mentioned by', 'zh-CN': '提及此篇的笔记' },
} as const satisfies Record<string, LocalizedText>

export function NoteBacklinksSection({
  locale,
  backlinks,
  vaultLabels,
  currentVaultId,
  defaultOpen = true,
  onOpenNote,
  className,
}: NoteBacklinksSectionProps): ReactNode {
  const [expanded, setExpanded] = useState(defaultOpen)

  if (backlinks.length === 0) {
    return null
  }

  const headingLabel = `${resolveLocalizedText(BACKLINKS_COPY.headingPrefix, locale)} (${backlinks.length})`
  const sectionClass = className ? `notes-backlinks-section ${className}` : 'notes-backlinks-section'

  return (
    <section className={sectionClass} aria-label={headingLabel}>
      <button
        type="button"
        className="notes-backlinks-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
        <HelmxIcon name="link-2" size={12} />
        <span className="tabular-nums">{headingLabel}</span>
      </button>

      {expanded ? (
        <div className="notes-backlinks-list" role="list">
          {backlinks.map((item) => {
            const isCrossVault =
              currentVaultId !== undefined ? item.vault !== currentVaultId : item.vault !== 'default'
            const vaultLabel = vaultLabels?.[item.vault] ?? item.vault
            return (
              <div
                key={`${item.vault}:${item.path}`}
                role="listitem"
                className="notes-backlink-item"
              >
                <button
                  type="button"
                  className="notes-backlink-row flex-col w-full"
                  onClick={() => onOpenNote(item.vault, item.path)}
                >
                  <span className="notes-backlink-row-head flex-row min-w-0">
                    <span className="notes-backlink-title truncate">{item.title || item.path}</span>
                    {isCrossVault ? <Badge tone="neutral">{vaultLabel}</Badge> : null}
                  </span>
                  <span className="notes-backlink-path mono truncate text-muted">{item.path}</span>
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
