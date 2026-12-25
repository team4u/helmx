import { useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, PluginQueryState, useHostNodes, usePluginContext, usePluginDoc, usePluginLocale, usePluginQuery, type HostNodesSlice } from '@helmx/plugin-client'
import { Button, Callout, EmptyState, HelmxIcon, SearchBox, Stack, TreeSelect, useIsomorphicLayoutEffect } from '@helmx/ui'
import type { NoteChoice, NotesPickerProps, NotesIndexResult, NotesVaultInfo, NotesVaultsResult, SearchNotesResult } from '../contracts.js'
import { NOTES_META_DOC, NOTES_SOURCES_DOC, readVaultSources } from '../navigation.js'
import { readMetaRev } from './models.ts'
import { choiceVaultId, noteBranches, unavailableChoices } from './note-selection.ts'
import './notes-picker.css'

function useText() {
  const locale = usePluginLocale()
  return (en: string, zh: string) => locale === 'zh-CN' ? zh : en
}

const noMatches = new Set<string>()

const choiceId = (choice: NoteChoice) => choice.reference.id

function nodeOnline(vault: NotesVaultInfo, nodes: HostNodesSlice | undefined) {
  if (vault.nodeId === 'local' || !nodes) return vault.online
  return nodes.some(n => n.id === vault.nodeId && n.online)
}

function usePickerVaults() {
  const { callAction } = usePluginContext()
  const nodes = useHostNodes()
  const sources = usePluginDoc(NOTES_SOURCES_DOC)
  const meta = readMetaRev(usePluginDoc(NOTES_META_DOC))
  const version = useMemo(() => JSON.stringify([meta, readVaultSources(sources)]), [meta, sources])
  const [request, setRequest] = useState({ version, nodes, revision: 0 })
  const [result, setResult] = useState<{
    revision: number; vaults?: NotesVaultInfo[]; initial?: NotesVaultInfo[]; error?: string
  }>()
  const retry = () => setRequest({ version, nodes, revision: request.revision + 1 })
  if (request.version !== version || result?.vaults?.some(v => nodeOnline(v, nodes) !== nodeOnline(v, request.nodes))) retry()

  // Keep expansion state mounted, but never authorize a save with the previous probe.
  useEffect(() => {
    let active = true
    const { revision } = request
    const load = async () => {
      try {
        const { vaults } = await callAction('vaults', {}) as NotesVaultsResult
        if (active) setResult(prev => ({ revision, vaults, initial: prev?.initial ?? vaults }))
      } catch (error) {
        if (active) setResult(prev => ({ ...prev, revision, error: formatErrorMessage(error) }))
      }
    }
    // A source edit or a reconnect can publish both a doc change and a meta revision.
    const timer = revision ? setTimeout(load, 80) : undefined
    if (!revision) void load()
    return () => { active = false; clearTimeout(timer) }
  }, [request, callAction])
  const current = result?.revision === request.revision
  const rows = useMemo(() => result?.vaults?.map(v => v.online && !nodeOnline(v, request.nodes) ? { ...v, online: false } : v), [result, request])
  return {
    rows, initial: result?.initial, revision: request.revision, retry,
    data: current && !result.error ? rows : undefined, error: current ? result.error : undefined,
  }
}

function Vault({ vault, matches, filterKey, value, onChange, multiple, disabledReason, disabled }: NotesPickerProps & {
  vault: NotesVaultInfo; matches?: ReadonlySet<string>; filterKey: string; disabled: ReadonlySet<string>
}) {
  const t = useText()
  const [initial] = useState(() => value.find(c => choiceVaultId(c) === vault.id)?.reference.id)
  const vaultLabel = vault.isDefault ? t(vault.label, '默认笔记库') : vault.label
  const initialPath = initial?.slice(initial.indexOf(':') + 1)
  const [browseOpen, setBrowseOpen] = useState(vault.isDefault || !!initialPath)
  const [collapsedSearch, setCollapsedSearch] = useState<ReadonlySet<string>>()
  const open = matches ? collapsedSearch !== matches : browseOpen
  const expand = () => matches ? setCollapsedSearch(open ? matches : undefined) : setBrowseOpen(!open)
  const issue = !vault.online ? t('Offline', '离线') : !vault.exists ? t('Folder unavailable', '目录不可用') : undefined
  const expanded = !issue && open
  const index = usePluginQuery<NotesIndexResult>('index', { vault: vault.id, live: true }, {
    enabled: !issue && (browseOpen || !!matches?.size),
  })
  const invalid = t('Invalid reference path', '路径无法引用')
  const reason = disabledReason || t('Unavailable', '不可选')
  const branches = useMemo(() => index.data && matches?.size !== 0 ? noteBranches(vault, index.data.tree, {
    disabled, disabledReason: reason, invalid, vaultLabel, initialPath, matches,
  }) : [], [vault, index.data, disabled, reason, invalid, vaultLabel, initialPath, matches])
  const count = value.filter(c => choiceVaultId(c) === vault.id).length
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

export function NotesPicker({ value, onChange, onValidityChange, multiple = false, disabledIds, disabledReason }: NotesPickerProps) {
  const t = useText()
  const [query, setQuery] = useState('')
  const text = query.trim()
  const vaults = usePickerVaults()
  const unavailable = unavailableChoices(value, vaults.data, vaults.initial)
  const affected = [...new Set(Array.from(unavailable, choiceVaultId))].join(', ')
  const valid = !!vaults.data && !unavailable.size
  const report = useRef(onValidityChange)
  useIsomorphicLayoutEffect(() => { report.current = onValidityChange })
  useIsomorphicLayoutEffect(() => { report.current?.(valid) }, [valid])
  useIsomorphicLayoutEffect(() => () => report.current?.(false), [])
  const search = usePluginQuery<SearchNotesResult>('search', { query: text, limit: 100 }, { enabled: !!text, delay: 200, revision: vaults.revision })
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
    <div className="notes-picker-tree" role="group" aria-label={t('Notes', '笔记')}>
      <PluginQueryState query={vaults} />
      {!!text && <PluginQueryState query={search} />}
      <div hidden={!vaults.data}>
        {vaults.rows?.map(vault => <Vault key={JSON.stringify([vault.id, vault.nodeId, vault.path])} vault={vault}
          filterKey={text} value={value} onChange={onChange} disabled={disabled} disabledReason={disabledReason} multiple={multiple}
          matches={text ? matches.get(vault.id) ?? noMatches : undefined} />)}
      </div>
      {vaults.data && (!vaults.data.length || (text && search.data && !matches.size)) && <EmptyState compact title={t('No notes found in online vaults', '没有在在线笔记库中找到笔记')} />}
    </div>
    {!!unavailable.size && <Callout tone="warn"><div className="flex-row">
      <span role="alert" className="flex-1">{t(
        `Unavailable notes (${unavailable.size}). Vaults changed or unreachable (${affected}).`,
        `笔记库（${affected}）已变更或无法访问，${unavailable.size} 篇已选笔记不可用。`,
      )}</span>
      <Button size="xs" onClick={() => onChange(value.filter(c => !unavailable.has(c)))}>{t('Remove unavailable', '移除不可用项')}</Button>
    </div></Callout>}
    {search.data?.hasMore && <span className="text-muted">{t('Showing the first 100 matches. Refine your search.', '仅显示前 100 个匹配项，请缩小搜索范围。')}</span>}
  </Stack>
}
