import { useMemo, useState } from 'react'
import { PluginQueryState, useHostNodes, usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import { Button, EmptyState, HelmxIcon, SearchBox, Stack, TreeSelect } from '@helmx/ui'
import type { NoteChoice, NotesPickerProps, NotesIndexResult, NotesVaultInfo, NotesVaultsResult, SearchNotesResult } from '../contracts.js'
import { noteBranches } from './note-selection.ts'
import './notes-picker.css'

function useText() {
  const locale = usePluginLocale()
  return (en: string, zh: string) => locale === 'zh-CN' ? zh : en
}

const noMatches = new Set<string>()

const choiceId = (choice: NoteChoice) => choice.reference.id

function Vault({ vault, matches, offline, filterKey, value, onChange, multiple, disabledReason, disabled }: NotesPickerProps & {
  vault: NotesVaultInfo; matches?: ReadonlySet<string>; offline: boolean; filterKey: string; disabled: ReadonlySet<string>
}) {
  const t = useText()
  const [initial] = useState(value[0]?.reference.id)
  const vaultLabel = vault.isDefault ? t(vault.label, '默认笔记库') : vault.label
  const belongs = (id: string) => vault.isDefault ? !id.includes(':') : id.startsWith(`${vault.id}:`)
  const initialPath = initial && belongs(initial) ? initial.slice(initial.indexOf(':') + 1) : undefined
  const [browseOpen, setBrowseOpen] = useState(vault.isDefault || !!initialPath)
  const [collapsedSearch, setCollapsedSearch] = useState<ReadonlySet<string>>()
  const open = matches ? collapsedSearch !== matches : browseOpen
  const expand = () => matches ? setCollapsedSearch(open ? matches : undefined) : setBrowseOpen(!open)
  const issue = offline ? t('Offline', '离线') : !vault.exists ? t('Folder unavailable', '目录不可用') : undefined
  const expanded = !issue && open
  const index = usePluginQuery<NotesIndexResult>('index', { vault: vault.id, live: true }, {
    enabled: !issue && (browseOpen || !!matches?.size),
  })
  const invalid = t('Invalid reference path', '路径无法引用')
  const reason = disabledReason || t('Unavailable', '不可选')
  const branches = useMemo(() => index.data && matches?.size !== 0 ? noteBranches(vault, index.data.tree, {
    disabled, disabledReason: reason, invalid, vaultLabel, initialPath, matches,
  }) : [], [vault, index.data, disabled, reason, invalid, vaultLabel, initialPath, matches])
  const count = value.filter(c => belongs(choiceId(c))).length
  return <div hidden={matches?.size === 0} role="group" aria-label={vaultLabel}>
    <div className="notes-picker-vault">
      <Button variant="ghost" size="sm" className="notes-picker-folder" icon={expanded ? 'chevron-down' : 'chevron-right'}
        disabled={!!issue} aria-expanded={expanded} aria-label={vaultLabel} title={`${vault.nodeId} · ${vault.path}`} onClick={expand}>
        <HelmxIcon name="book-open" size={14} /><strong className="truncate">{vaultLabel}</strong>
      </Button>
      {issue ? <span className="text-muted">{issue}</span> : !expanded && count > 0 &&
        <span className="text-muted tabular-nums">{t(`${count} selected`, `已选 ${count} 篇`)}</span>}
    </div>
    <div hidden={!expanded} className="notes-picker-contents">
      {expanded && <PluginQueryState query={index} />}
      {index.data && !branches.length && <EmptyState compact title={t('No notes', '没有笔记')} />}
      <TreeSelect aria-label={vaultLabel} nodes={branches} value={value} getId={choiceId} multiple={multiple} onChange={onChange} filterKey={filterKey} />
    </div>
  </div>
}

export function NotesPicker({ value, onChange, multiple = false, disabledIds, disabledReason }: NotesPickerProps) {
  const t = useText()
  const nodes = useHostNodes()
  const [query, setQuery] = useState('')
  const text = query.trim()
  const vaults = usePluginQuery<NotesVaultsResult>('vaults', {})
  const search = usePluginQuery<SearchNotesResult>('search', { query: text, limit: 100 }, { enabled: !!text, delay: 200 })
  const matches = useMemo(() => {
    const paths = new Map<string, Set<string>>()
    for (const hit of search.data?.hits ?? []) {
      if (!vaults.data?.vaults.some(v => v.id === hit.vault)) continue
      if (!paths.has(hit.vault)) paths.set(hit.vault, new Set())
      paths.get(hit.vault)!.add(hit.path)
    }
    return paths
  }, [search.data, vaults.data])
  const disabled = useMemo(() => new Set(disabledIds), [disabledIds])
  const label = t('Search existing notes', '搜索已有笔记')
  return <Stack gap="sm">
    <SearchBox value={query} onChange={setQuery} placeholder={t('Search titles, paths and contents', '搜索标题、路径和正文')} ariaLabel={label} clearOnEscape />
    <div className="notes-picker-tree" role="group" aria-label={t('Notes', '笔记')}>
      <PluginQueryState query={vaults} />
      {!!text && <PluginQueryState query={search} />}
      {vaults.data?.vaults.map(vault => <Vault key={vault.id} vault={vault} filterKey={text} value={value} onChange={onChange}
        disabled={disabled} disabledReason={disabledReason} multiple={multiple}
        offline={!vault.online || !!nodes?.some(n => n.id === vault.nodeId && !n.online)} matches={text ? matches.get(vault.id) ?? noMatches : undefined} />)}
      {vaults.data && (!vaults.data.vaults.length || (text && search.data && !matches.size)) && <EmptyState compact title={t('No notes found in online vaults', '没有在在线笔记库中找到笔记')} />}
    </div>
    {search.data?.hasMore && <span className="text-muted">{t('Showing the first 100 matches. Refine your search.', '仅显示前 100 个匹配项，请缩小搜索范围。')}</span>}
  </Stack>
}
