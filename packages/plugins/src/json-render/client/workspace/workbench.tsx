/**
 * builtin:json-render pinned-card workbench panel (`workbenchPanel` id `'pinned-cards'`).
 *
 * Lists cards pinned in this conversation, reopens them as a fresh snapshot render (no action runs
 * until the user clicks), lets the user delete pins, and save bound `$state` parameters for reuse.
 * Entries are scoped `conv:<id>` and removed by the host when the conversation is deleted.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Badge, ConfirmDialog, EmptyState, HelmxIcon, IconButton, List, ListRow, PaneToolbar, Tooltip } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { shellTr } from '../shell-copy.ts'
import { PINNED_ENTRY_PARAM, pinnedCardListCopy, type PinnedCardEntry } from './pinned-model.ts'
import { PinnedCardDetail } from './PinnedCardDetail.tsx'
import { usePinnedCards } from './use-pinned-cards.ts'
import './workbench.css'

export function JsonRenderWorkbenchPanel(props: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const store = usePinnedCards(conversationId)

  // Deep link: `openWorkbench('pinned-cards', { entryId })` from the card shell "open pinned" entry point.
  const paramEntryId = typeof props.params?.[PINNED_ENTRY_PARAM] === 'string' ? (props.params[PINNED_ENTRY_PARAM] as string) : undefined
  const [activeEntryId, setActiveEntryId] = useState<string | undefined>(paramEntryId)
  const [prevConversationId, setPrevConversationId] = useState(conversationId)
  if (prevConversationId !== conversationId) {
    // Conversation switch must never show another conversation's pinned card (reopen isolation).
    setPrevConversationId(conversationId)
    setActiveEntryId(undefined)
  }
  useEffect(() => { if (paramEntryId !== undefined) setActiveEntryId(paramEntryId) }, [paramEntryId])

  const activeEntry = useMemo(
    () => (activeEntryId !== undefined ? store.entries.find((e) => e.id === activeEntryId) : undefined),
    [activeEntryId, store.entries],
  )
  const closeDetail = useCallback(() => setActiveEntryId(undefined), [])

  if (conversationId === undefined) {
    return <div className="jr-wb"><EmptyState compact icon="layout-grid" title={shellTr(locale, 'pinnedEmptyTitle')} /></div>
  }
  if (activeEntry !== undefined) {
    return (
      <div className="jr-wb jr-wb--detail" data-testid="jr-pinned-detail">
        <PinnedCardDetail
          entry={activeEntry}
          conversationId={conversationId}
          onBack={closeDetail}
          onSaveParams={(params) => store.saveParams(activeEntry.id, params)}
        />
      </div>
    )
  }
  return <PinnedCardListPanel entries={store.entries} onOpen={setActiveEntryId} onDelete={store.unpin} />
}

function PinnedCardListPanel({ entries, onOpen, onDelete }: {
  entries: readonly PinnedCardEntry[]
  onOpen: (id: string) => void
  onDelete: (id: string) => void
}): ReactNode {
  const locale = usePluginLocale()
  const copy = pinnedCardListCopy(locale)
  const [pendingDeleteId, setPendingDeleteId] = useState<string | undefined>(undefined)
  const pendingDelete = pendingDeleteId !== undefined ? entries.find((e) => e.id === pendingDeleteId) : undefined
  const formatTime = (ts: number): string => new Date(ts).toLocaleString(locale === 'zh-CN' ? 'zh-CN' : 'en-US', { dateStyle: 'short', timeStyle: 'short' })

  if (entries.length === 0) {
    return (
      <div className="jr-wb" data-testid="jr-pinned-list">
        <PaneToolbar surface="transparent" border="none" density="compact" meta={<Badge tone="neutral">0</Badge>} />
        <EmptyState compact icon="layout-grid" title={copy.emptyTitle} hint={copy.emptyHint} />
      </div>
    )
  }

  return (
    <div className="jr-wb" data-testid="jr-pinned-list">
      <PaneToolbar
        surface="transparent" border="none" density="compact"
        meta={<Badge tone="neutral">{entries.length}</Badge>}
      />
      <List density="compact" label={copy.overviewLabel}>
        {entries.map((entry) => {
          const paramCount = Object.keys(entry.params).length
          return (
            <ListRow
              key={entry.id}
              leading={<HelmxIcon name="layout-grid" size={14} />}
              title={entry.title}
              meta={<span className="tabular-nums">{paramCount > 0 ? copy.paramsCount(paramCount) : copy.noParams}</span>}
              description={copy.savedAt(formatTime(entry.createdAt))}
              onSelect={() => onOpen(entry.id)}
              actions={
                <>
                  <Tooltip content={copy.openAction}>
                    <IconButton variant="ghost" size="xs" icon="external-link" label={copy.openAction} onClick={() => onOpen(entry.id)} />
                  </Tooltip>
                  <Tooltip content={copy.deleteAction}>
                    <IconButton variant="ghost" size="xs" icon="trash-2" label={copy.deleteAction} onClick={() => setPendingDeleteId(entry.id)} />
                  </Tooltip>
                </>
              }
            />
          )
        })}
      </List>
      <ConfirmDialog
        open={pendingDelete !== undefined}
        onOpenChange={(next) => { if (!next) setPendingDeleteId(undefined) }}
        title={copy.deleteConfirmTitle}
        description={pendingDelete !== undefined ? `${pendingDelete.title} — ${copy.deleteConfirmDescription}` : copy.deleteConfirmDescription}
        confirmText={copy.deleteAction}
        danger
        onConfirm={() => { if (pendingDeleteId !== undefined) onDelete(pendingDeleteId); setPendingDeleteId(undefined) }}
        onCancel={() => setPendingDeleteId(undefined)}
      />
      <div className="jr-wb-scope-hint">{shellTr(locale, 'pinnedConversationScope')}</div>
    </div>
  )
}
