import { useState, type ReactNode } from 'react'
import {
  Badge, Button, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, EmptyState,
  Field, IconButton, Input, List, ListRow, ModalDialog, PaneToolbar, PointDropdownMenu, useContextMenuTrigger,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { shellTr } from '../shell-copy.ts'
import { PINNED_CARD_TITLE_MAX_CHARS, PINNED_ENTRY_PARAM, type PinnedCardEntry } from './pinned-model.ts'
import { PinnedCardDetail } from './PinnedCardDetail.tsx'
import { usePinnedCards } from './use-pinned-cards.ts'
import './workbench.css'

export function OpenUiWorkbenchPanel({ conversation, params }: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const conversationId = conversation?.id ?? ctx.conversationId
  const target = params?.[PINNED_ENTRY_PARAM]
  const entryId = typeof target === 'string' ? target : undefined
  // A new scope or deep link also discards any open editor or confirmation from the old card.
  return <PinnedCards key={`${conversationId}:${entryId ?? ''}`} conversationId={conversationId} entryId={entryId} />
}

function PinnedCards({ conversationId, entryId }: { conversationId?: number; entryId?: string }): ReactNode {
  const locale = usePluginLocale()
  const store = usePinnedCards(conversationId)
  const [activeId, setActiveId] = useState(entryId)
  const active = store.entries.find((entry) => entry.id === activeId)
  if (active) return (
    <PinnedCardDetail key={active.id} entry={active} onBack={() => setActiveId(undefined)}
      onSaveParams={(params) => store.saveParams(active.id, params)} />
  )
  const label = shellTr(locale, 'pinnedOverview')
  return (
    <div className="openui-workbench">
      {store.entries.length === 0 ? (
        <EmptyState compact title={shellTr(locale, 'pinnedEmptyTitle')} hint={shellTr(locale, 'pinnedEmptyHint')} />
      ) : <>
        <PaneToolbar label={label} surface="transparent" border="none" density="compact"
          meta={<><Badge tone="neutral">{store.entries.length}</Badge><span className="openui-hint">{shellTr(locale, 'pinnedConversationScope')}</span></>} />
        <List density="compact" label={label}>
          {store.entries.map((entry) => (
            <PinnedRow key={entry.id} entry={entry} onOpen={() => setActiveId(entry.id)}
              onDelete={() => store.unpin(entry.id)} onRename={(title) => store.rename(entry.id, title)} />
          ))}
        </List>
      </>}
    </div>
  )
}

function PinnedRow({ entry, onOpen, onDelete, onRename }: {
  entry: PinnedCardEntry
  onOpen: () => void
  onDelete: () => void
  onRename: (title: string) => boolean
}): ReactNode {
  const locale = usePluginLocale()
  const [dialog, setDialog] = useState<'rename' | 'delete'>()
  const [name, setName] = useState(entry.title)
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.helmx-list-row-trigger' })
  const close = (): void => setDialog(undefined)
  const changed = Boolean(name.trim()) && name.trim() !== entry.title
  const save = (): void => { if (changed && onRename(name.trim())) close() }
  const label = shellTr(locale, 'cardActions')
  const items = <>
    <DropdownMenuItem icon="external-link" onSelect={onOpen}>{shellTr(locale, 'pinnedOpen')}</DropdownMenuItem>
    <DropdownMenuItem icon="edit" onSelect={() => { setName(entry.title); setDialog('rename') }}>{shellTr(locale, 'pinnedRename')}</DropdownMenuItem>
    <DropdownMenuItem icon="trash-2" danger onSelect={() => setDialog('delete')}>{shellTr(locale, 'pinnedDelete')}</DropdownMenuItem>
  </>
  const count = Object.keys(entry.params).length
  const time = new Date(entry.createdAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
  return (
    <>
      <ListRow {...contextMenu.triggerProps} title={entry.title} onSelect={onOpen}
        meta={<span className="tabular-nums">{shellTr(locale, count ? 'pinnedParamsCount' : 'pinnedNoParams', { count })}</span>}
        description={shellTr(locale, 'pinnedSavedAt', { time })}
        actions={<DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton size="xs" icon="more" label={label} /></DropdownMenuTrigger>
          <DropdownMenuContent portalled aria-label={label}>{items}</DropdownMenuContent>
        </DropdownMenu>} />
      <PointDropdownMenu {...contextMenu.menuProps} aria-label={label}>{items}</PointDropdownMenu>
      {dialog === 'rename' && <ModalDialog open size="sm" title={shellTr(locale, 'pinnedRename')} onClose={close}
        initialFocus="first-field" onSubmit={save} footer={<>
          <Button variant="ghost" size="sm" onClick={close}>{shellTr(locale, 'cancel')}</Button>
          <Button variant="primary" size="sm" disabled={!changed} onClick={save}>{shellTr(locale, 'save')}</Button>
        </>}>
        <Field label={shellTr(locale, 'pinnedName')}>
          <Input value={name} maxLength={PINNED_CARD_TITLE_MAX_CHARS} onChange={(e) => setName(e.target.value)} />
        </Field>
      </ModalDialog>}
      {dialog === 'delete' && <ConfirmDialog open danger onOpenChange={(open) => { if (!open) close() }}
        title={shellTr(locale, 'pinnedDeleteConfirmTitle')} confirmText={shellTr(locale, 'pinnedDelete')}
        description={shellTr(locale, 'pinnedDeleteConfirmDescription', { title: entry.title })}
        onConfirm={onDelete} onCancel={close} />}
    </>
  )
}
