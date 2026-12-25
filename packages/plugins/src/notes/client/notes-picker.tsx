import { useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { PluginQueryState, useHostNodes, usePluginQuery, usePluginDoc, usePluginLocale, type HostNodesSlice } from '@helmx/plugin-client'
import { Button, Callout, Checkbox, EmptyState, HelmxIcon, SearchBox, Stack, TreeSelect, useIsomorphicLayoutEffect } from '@helmx/ui'
import type { NoteScopeChoice, NoteSelection, NotesPickerProps, NotesIndexResult, NotesVaultInfo, NotesVaultsResult, SearchNotesResult } from '../contracts.js'
import { NOTES_META_DOC, NOTES_PLUGIN_ID, NOTES_SOURCES_DOC, readVaultSources } from '../navigation.js'
import { readMetaRev } from './models.ts'
import { choiceId, choicePath, choiceVaultId, inVault, missingChoices, noteBranches, scopeChoice, unavailableChoices } from './note-selection.ts'
import './notes-picker.css'

function useText() {
  const locale = usePluginLocale()
  return (en: string, zh: string) => locale === 'zh-CN' ? zh : en
}

const noMatches = new Set<string>()

function nodeOnline(vault: NotesVaultInfo, nodes: HostNodesSlice | undefined) {
  if (vault.nodeId === 'local' || !nodes) return vault.online
  return nodes.some(n => n.id === vault.nodeId && n.online)
}

function usePickerVaults() {
  const nodes = useHostNodes()
  const sources = usePluginDoc(NOTES_SOURCES_DOC)
  const meta = readMetaRev(usePluginDoc(NOTES_META_DOC))
  const version = useMemo(() => JSON.stringify([meta, readVaultSources(sources)]), [meta, sources])
  const [request, setRequest] = useState({ version, nodes, revision: 0 })
  // A source edit or a reconnect can publish both a doc change and a meta revision.
  const query = usePluginQuery<NotesVaultsResult>('vaults', {}, { revision: request.revision, delay: request.revision ? 80 : 0, retainData: true })
  const vaults = query.data?.vaults
  const [initial, setInitial] = useState(vaults)
  if (vaults && !initial) setInitial(vaults)
  if (request.version !== version || vaults?.some(v => nodeOnline(v, nodes) !== nodeOnline(v, request.nodes))) {
    setRequest({ version, nodes, revision: request.revision + 1 })
  }
  const rows = useMemo(() => vaults?.map(v => v.online && !nodeOnline(v, request.nodes) ? { ...v, online: false } : v), [vaults, request.nodes])
  return { ...query, rows, initial, revision: request.revision }
}

type IndexIssues = Map<string, 'pending' | readonly NoteSelection[]>

interface VaultProps {
  vault: NotesVaultInfo
  matches?: ReadonlySet<string>
  filterKey: string
  disabled: ReadonlySet<string>
  disabledReason?: string
  disabledScopes?: readonly NoteScopeChoice[]
  includeScopes: boolean
  multiple: boolean
  value: readonly NoteSelection[]
  onChange: (value: NoteSelection[]) => void
  revision: number
  ready: boolean
  setIssues: Dispatch<SetStateAction<IndexIssues>>
}

function Vault({
  vault, matches, filterKey, value, onChange, multiple, disabledReason, disabled, includeScopes, disabledScopes,
  revision, ready, setIssues,
}: VaultProps) {
  const t = useText()
  const [initial] = useState(() => value.find(c => choiceVaultId(c) === vault.id))
  const vaultLabel = vault.isDefault ? t(vault.label, '默认笔记库') : vault.label
  const initialPath = initial && choicePath(initial)
  const [browseOpen, setBrowseOpen] = useState(vault.isDefault || !!initialPath)
  const [collapsedSearch, setCollapsedSearch] = useState('')
  if (collapsedSearch && collapsedSearch !== filterKey) setCollapsedSearch('')
  const open = matches ? collapsedSearch !== filterKey : browseOpen
  const expand = () => matches ? setCollapsedSearch(open ? filterKey : '') : setBrowseOpen(!open)
  const issue = !vault.online ? t('Offline', '离线') : !vault.exists ? t('Folder unavailable', '目录不可用') : undefined
  const visible = open && matches?.size !== 0
  const selected = useMemo(() => value.filter(c => inVault(c, vault)), [value, vault])
  const paths = useMemo(() => selected.filter(c => choicePath(c) && ('kind' in c || c.reference.provider === NOTES_PLUGIN_ID)), [selected])
  const index = usePluginQuery<NotesIndexResult>('index', { vault: vault.id, live: true }, {
    revision, enabled: ready && (visible || !!paths.length) && !issue, retainData: true,
  })
  const expanded = open && (!issue || !!index.data)
  const missing = useMemo(() => paths.length && index.data ? missingChoices(paths, index.data.tree) : undefined, [paths, index.data])
  const pending = !issue && !index.ready && (paths.length > 0 || (visible && !!index.data))
  const problem = pending ? 'pending' : missing?.length ? missing : undefined
  useIsomorphicLayoutEffect(() => {
    if (!problem) return
    setIssues(prev => new Map(prev).set(vault.id, problem))
    return () => setIssues(prev => { const next = new Map(prev); next.delete(vault.id); return next })
  }, [problem, vault.id, setIssues])

  const invalid = t('Invalid reference path', '路径无法引用')
  const reason = disabledReason || t('Unavailable', '不可选')
  const included = t('Already included', '已包含')
  const whole = selected.some(c => 'kind' in c && !c.folder)
  const searchSelection = matches ? selected : undefined
  const blocked = useMemo(() => {
    const folders = new Map<string, string>()
    // The vault header sits outside TreeSelect. Search also omits all folder values.
    if (whole) folders.set('', included)
    for (const c of searchSelection ?? []) if ('kind' in c) folders.set(c.folder, included)
    for (const c of disabledScopes ?? []) if (inVault(c, vault)) folders.set(c.folder, reason)
    return folders
  }, [whole, searchSelection, included, disabledScopes, vault, reason])
  const branches = useMemo(() => index.data && matches?.size !== 0 ? noteBranches(vault, index.data.tree, {
    disabled, disabledReason: reason, invalid, vaultLabel, initialPath, matches, includeScopes, blockedFolders: blocked,
  }) : [], [vault, index.data, disabled, reason, invalid, vaultLabel, initialPath, matches, includeScopes, blocked])
  const count = selected.length
  const saved = disabledScopes?.some(c => !c.folder && inVault(c, vault)) ?? false
  const changeTree = (next: NoteSelection[]) => {
    if (!index.ready) return
    // A refreshed index may no longer contain a previously selected descendant.
    const added = includeScopes && multiple && next.find((c): c is NoteScopeChoice => 'kind' in c && !value.includes(c))
    if (added) {
      next = next.filter(c => !inVault(c, vault) || !choicePath(c).startsWith(`${added.folder}/`))
    }
    onChange(next)
  }
  const toggleVault = (checked: boolean) => {
    if (!ready || issue || saved || matches) return
    const next = multiple ? value.filter(c => !inVault(c, vault)) : []
    if (checked) next.push(scopeChoice(vault, vaultLabel, ''))
    onChange(next)
  }
  return <div hidden={matches?.size === 0 && !index.error} role="group" aria-label={vaultLabel}>
    <div className="notes-picker-vault">
      <Button variant="ghost" size="sm" className="notes-picker-folder" icon={expanded ? 'chevron-down' : 'chevron-right'}
        disabled={!!issue} aria-expanded={expanded} aria-label={vaultLabel} title={`${vault.nodeId} · ${vault.path}`} onClick={expand}>
        <HelmxIcon name="book-open" size={14} /><strong className="truncate">{vaultLabel}</strong>
      </Button>
      {issue || saved ? <span className="text-muted">{issue || reason}</span> : !expanded && count > 0 &&
        <span className="text-muted tabular-nums">{t(`${count} selected`, `已选 ${count} ${includeScopes ? '项' : '篇'}`)}</span>}
      {includeScopes && !matches && <Checkbox checked={whole} indeterminate={!whole && count > 0} disabled={!!issue || saved}
        aria-label={t(`Select ${vaultLabel}`, `选择「${vaultLabel}」`)} onChange={toggleVault}
        title={issue || (saved ? reason : t('Include all current and future notes', '包含当前及以后新增的全部笔记'))} />}
    </div>
    {!issue && (index.error || (expanded && visible)) && <PluginQueryState query={index} />}
    <div hidden={!expanded} className="notes-picker-contents">
      {index.data && !branches.length && <EmptyState compact title={t('No notes', '没有笔记')} />}
      <div aria-disabled={!index.ready || undefined}>
        <TreeSelect aria-label={vaultLabel} nodes={branches} value={value} getId={choiceId} multiple={multiple} filterKey={filterKey}
          selectionMode={includeScopes ? 'nodes' : 'leaves'} onChange={changeTree} />
      </div>
    </div>
  </div>
}

export function NotesPicker(props: NotesPickerProps) {
  const { value, onValidityChange, multiple = false, disabledIds, disabledReason, includeScopes = false } = props
  const onChange = (next: NoteSelection[]) => {
    if (props.includeScopes) props.onChange(next)
    else if (next.every(c => 'reference' in c)) props.onChange(next)
  }
  const t = useText()
  const [query, setQuery] = useState('')
  const text = query.trim()
  const vaults = usePickerVaults()
  const search = usePluginQuery<SearchNotesResult>('search', { query: text, limit: 100 }, {
    revision: vaults.revision, enabled: vaults.ready && !!text, delay: 200, retainData: true,
  })
  const unavailable = unavailableChoices(value, vaults.ready ? vaults.rows : undefined, vaults.initial)
  const [issues, setIssues] = useState<IndexIssues>(() => new Map())
  for (const issue of issues.values()) {
    if (issue !== 'pending') for (const c of issue) unavailable.add(c)
  }
  const affected = [...new Set(Array.from(unavailable, choiceVaultId))].join(', ')
  const ready = vaults.ready && (!text || search.ready)
  const valid = ready && !unavailable.size && !issues.size
  const report = useRef(onValidityChange)
  useIsomorphicLayoutEffect(() => { report.current = onValidityChange })
  useIsomorphicLayoutEffect(() => { report.current?.(valid) }, [valid])
  useIsomorphicLayoutEffect(() => () => report.current?.(false), [])
  const matches = useMemo(() => {
    const paths = new Map<string, Set<string>>()
    for (const hit of search.data?.hits ?? []) {
      if (!vaults.rows?.some(v => v.id === hit.vault)) continue
      if (!paths.has(hit.vault)) paths.set(hit.vault, new Set())
      paths.get(hit.vault)!.add(hit.path)
    }
    return paths
  }, [search.data, vaults.rows])
  const disabled = useMemo(() => new Set(disabledIds), [disabledIds])
  const label = t('Search existing notes', '搜索已有笔记')
  return <Stack gap="sm">
    <SearchBox value={query} onChange={setQuery} placeholder={t('Search titles, paths and contents', '搜索标题、路径和正文')} ariaLabel={label} clearOnEscape />
    {includeScopes && <span className="text-muted">{text
      ? t('Only matching notes can be selected.', '搜索时只能选择匹配的笔记。')
      : t('Each vault or folder counts as one item and includes future notes.', '整库或目录各占一项，自动包含新增笔记。')}</span>}
    <div className="notes-picker-tree" role="group" aria-label={t('Notes', '笔记')} aria-busy={!ready && !vaults.error && !search.error}>
      <PluginQueryState query={vaults} />
      {!!text && <PluginQueryState query={search} />}
      {vaults.rows?.map(vault => <Vault key={vault.id} vault={vault} revision={vaults.revision} setIssues={setIssues}
        ready={ready} includeScopes={includeScopes} disabledScopes={props.includeScopes ? props.disabledScopes : undefined}
        filterKey={text} value={value} onChange={onChange} disabled={disabled} disabledReason={disabledReason} multiple={multiple}
        matches={text ? matches.get(vault.id) ?? noMatches : undefined} />)}
      {vaults.ready && (!vaults.rows?.length || (text && search.data && !matches.size)) && <EmptyState compact title={t('No notes found in online vaults', '没有在在线笔记库中找到笔记')} />}
    </div>
    {!!unavailable.size && <Callout tone="warn"><div className="flex-row">
      <span role="alert" className="flex-1">{t(
        `Unavailable selections (${unavailable.size}). Check the source or path in ${affected}.`,
        `有 ${unavailable.size} 项不可用，请检查笔记库（${affected}）及所选路径。`,
      )}</span>
      <Button size="xs" onClick={() => onChange(value.filter(c => !unavailable.has(c)))}>{t('Remove unavailable', '移除不可用项')}</Button>
    </div></Callout>}
    {search.data?.hasMore && <span className="text-muted">{t('Showing the first 100 matches. Refine your search.', '仅显示前 100 个匹配项，请缩小搜索范围。')}</span>}
  </Stack>
}
