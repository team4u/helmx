import { useId, useMemo, useRef, useState } from 'react'
import {
  Button, Dialog, DialogTitle, DialogTrigger, EmptyState, MobileSheet, Popover, PopoverContent, PopoverItem,
  PopoverTrigger, SearchBox, StatusLight, WorkingSetGroupTrigger, isImeComposingEvent, useListKeyboardNav,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { conversationScopeKey, summarizeConversationGroupAttention, type ConversationDirectory, type ConversationScope } from '../overview/conversation-groups.js'
import { composeAttentionSummary, type GlobalAttentionIndicator } from './attention-model.js'
import { useAttentionTrees, useGlobalAttention } from './use-attention-indicator.js'

interface ScopePickerProps {
  directories: ConversationDirectory[]
  scope?: ConversationScope
  onSelect: (key: string) => void
  onManage: (directory: ConversationDirectory, create: boolean) => void
}

interface ScopeOption {
  key: string
  label: string
  icon: string
  attention?: GlobalAttentionIndicator
  detail: string
}

function ScopeOptions({ directories, scope, onSelect, onManage }: ScopePickerProps) {
  const { t } = useWebLocale()
  const trees = useAttentionTrees()
  const { background, viewedConversationIds, indicator } = useGlobalAttention()
  const [query, setQuery] = useState('')
  const listId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const selected = scope ? conversationScopeKey(scope.directory, scope.group?.id) : ''
  const options = useMemo(() => {
    const rows: ScopeOption[] = [{ key: '', label: t('shell.scope.all'), icon: 'message-square', attention: indicator, detail: '' }]
    for (const directory of directories) {
      const attention = summarizeConversationGroupAttention(directory, trees, background, viewedConversationIds)
      const name = (text: string) => directories.length === 1 ? text : `${directory.label} · ${text}`
      rows.push({ key: conversationScopeKey(directory), label: name(t('shell.scope.unlinked')), icon: 'circle-slash', attention: attention.get(''), detail: '' })
      for (const group of directory.groups.values()) {
        if (group.archived) continue
        rows.push({
          key: conversationScopeKey(directory, group.id), label: name(group.label), icon: directory.icon,
          attention: attention.get(group.id), detail: [group.nodeId, group.cwd].filter(Boolean).join(' · '),
        })
      }
    }
    return rows
  }, [directories, trees, background, viewedConversationIds, indicator, t])
  const needle = query.trim().toLowerCase()
  const filtered = needle ? options.filter((o) => `${o.label} ${o.detail}`.toLowerCase().includes(needle)) : options
  const nav = useListKeyboardNav({
    count: filtered.length, initialIndex: needle ? 0 : filtered.findIndex((o) => o.key === selected),
    resetKey: needle, scrollContainerRef: listRef, focusItems: true, onSelect: (index) => onSelect(filtered[index]!.key),
  })
  return (
    <>
      <div className="sidebar-scope-search">
        <SearchBox
          size="sm" surface="subtle" value={query} onChange={setQuery} inputRole="combobox" ariaExpanded ariaControls={listId}
          ariaActiveDescendant={nav.activeIndex >= 0 ? `${listId}-${nav.activeIndex}` : undefined}
          ariaLabel={t('shell.scope.search')} placeholder={t('shell.scope.search')} clearOnEscape={!!query}
          onKeyDown={(e) => { if (!isImeComposingEvent(e) && ['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) nav.onKeyDown(e) }}
        />
      </div>
      <div className="sidebar-scope-options" id={listId} ref={listRef} role="listbox" tabIndex={-1} aria-label={t('shell.scope.all')} onKeyDown={nav.onKeyDown}>
        {!filtered.length && <EmptyState compact title={t('shell.scope.noMatches')} />}
        {filtered.map(({ key, label, icon, attention, detail }, index) => (
          <PopoverItem
            key={key} id={`${listId}-${index}`} ref={nav.getItemRef(index)} role="option" aria-selected={selected === key}
            selected={selected === key} active={index === nav.activeIndex} tabIndex={index === nav.activeIndex ? 0 : -1}
            icon={selected === key ? 'check' : icon} title={detail ? `${label} · ${detail}` : label}
            onClick={() => onSelect(key)} onMouseEnter={(e) => nav.hoverIndex(index, e)} onFocus={() => nav.setActiveIndex(index)}
            trailing={attention?.tone ? <StatusLight size="sm" tone={attention.tone} aria-label={composeAttentionSummary(attention, t)} /> : undefined}
          >
            <span className="truncate">{label}</span>
          </PopoverItem>
        ))}
      </div>
      {directories.map((directory) => (
        <div className="sidebar-scope-actions" key={directory.key}>
          <Button size="sm" variant="ghost" icon="settings" onClick={() => onManage(directory, false)}>{t('shell.scope.manage', { name: directory.label })}</Button>
          <Button size="sm" variant="ghost" icon="plus" onClick={() => onManage(directory, true)}>{t('shell.scope.create', { name: directory.label })}</Button>
        </div>
      ))}
    </>
  )
}

export function SidebarScopePicker({ directories, scope, onSelect, onManage }: ScopePickerProps) {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const mobile = useIsMobileViewport()
  const title = t('shell.scope.switch', { name: directories.map((d) => d.label).join(' / ') })
  const label = scope ? scope.group?.label ?? t('shell.scope.unlinked') : t('shell.scope.all')
  const trigger = <WorkingSetGroupTrigger className="sidebar-scope-trigger" title={title} aria-label={`${title} · ${label}`} label={label} />
  const content = (
    <ScopeOptions
      directories={directories} scope={scope} onSelect={(key) => { setOpen(false); onSelect(key) }}
      onManage={(directory, create) => { setOpen(false); onManage(directory, create) }}
    />
  )
  return mobile ? (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <MobileSheet heading={<DialogTitle>{title}</DialogTitle>}>
        {content}
      </MobileSheet>
    </Dialog>
  ) : (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent portalled align="start" sideOffset={4} className="sidebar-scope-popover" aria-label={title}>{content}</PopoverContent>
    </Popover>
  )
}
