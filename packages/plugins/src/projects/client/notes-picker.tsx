import { useMemo, useState } from 'react'
import { useHostNodes } from '@helmx/plugin-client'
import { Button, Checkbox, EmptyState, HelmxIcon, SearchBox, Stack, useArrowItemNavigation } from '@helmx/ui'
import type { NotesIndexResult, NotesVaultInfo, NotesVaultsResult, SearchNotesResult } from '../../notes/contracts.js'
import type { ProjectResource } from '../contracts.js'
import { noteBranches, notesId, type NoteBranch, type NoteChoice } from './note-selection.ts'
import { useQuery, useText } from './project-model.ts'
import { QueryState } from './shared.tsx'
import './notes-picker.css'

const noMatches = new Set<string>()

interface Selection {
  editing?: ProjectResource
  selected: ReadonlyMap<string, NoteChoice>
  added: ReadonlySet<string>
  toggle: (choices: NoteChoice[], checked: boolean) => void
}

function Vault({ vault, selection, matches, offline }: {
  vault: NotesVaultInfo; selection: Selection; matches?: ReadonlySet<string>; offline: boolean
}) {
  const t = useText()
  const { editing, selected, added, toggle } = selection
  const vaultLabel = vault.isDefault ? t(vault.label, '默认笔记库') : vault.label
  const initial = editing?.kind === 'reference' && editing.reference.provider === notesId ? editing.reference.id : undefined
  const belongs = (id: string) => vault.isDefault ? !id.includes(':') : id.startsWith(`${vault.id}:`)
  const initialPath = initial && belongs(initial) ? initial.slice(initial.indexOf(':') + 1) : undefined
  const [folders, setFolders] = useState(() => new Map<string, boolean>())
  const [search, setSearch] = useState<{ matches: ReadonlySet<string>; folders: Map<string, boolean> }>()
  const browseOpen = folders.get('') ?? (vault.isDefault || !!initialPath)
  const overrides = matches ? (search?.matches === matches ? search.folders : undefined) : folders
  const isOpen = (path: string) => overrides?.get(path) ?? (!!matches || (path ? !!initialPath?.startsWith(`${path}/`) : browseOpen))
  const expand = (path: string) => {
    const next = new Map(overrides).set(path, !isOpen(path))
    if (matches) setSearch({ matches, folders: next })
    else setFolders(next)
  }
  const issue = offline ? t('Offline', '离线') : !vault.exists ? t('Folder unavailable', '目录不可用') : undefined
  const expanded = !issue && isOpen('')
  const index = useQuery<NotesIndexResult>('index', { vault: vault.id, live: true }, {
    pluginId: notesId, enabled: !issue && (browseOpen || !!matches?.size),
  })
  const branches = useMemo(() => index.data && matches?.size !== 0 ? noteBranches(vault, index.data.target, index.data.tree, added, matches) : [],
    [vault, index.data, added, matches])
  const render = ({ path, label, choices, children, unavailable }: NoteBranch, depth: number): React.ReactNode => {
    const count = choices.filter(c => selected.has(c.reference.id)).length
    const checked = count > 0 && count === choices.length
    const title = `${vaultLabel} · ${path}`
    const reason = unavailable === 'added' ? t('Already added', '已添加') : unavailable ? t('Invalid reference path', '路径无法引用') : undefined
    const visible = isOpen(path)
    const file = path.split('/').at(-1)!
    return <div key={path} role={children ? 'group' : undefined} aria-label={children ? label : undefined}>
      <div className="project-note-row" style={{ paddingInlineStart: Math.min(depth * 16, 112) }}>
        {children ? <>
          <Button variant="ghost" size="sm" className="project-note-folder" title={title} aria-expanded={visible}
            aria-label={label} onClick={() => expand(path)} icon={visible ? 'chevron-down' : 'chevron-right'}>
            <HelmxIcon name="folder" size={13} /><span className="truncate">{label}</span>
          </Button>
          <span className="tabular-nums text-muted">{count ? `${count}/` : ''}{choices.length}</span>
          {!editing && <Checkbox aria-label={t(`Select ${title}`, `选择「${title}」`)} checked={checked} indeterminate={count > 0 && !checked}
            title={matches ? t('Select matching notes in this folder', '仅选择此目录下的匹配笔记') : title}
            disabled={!choices.length} onChange={value => toggle(choices, value)} />}
        </> : <>
          <Checkbox checked={checked} disabled={!!reason} aria-label={`${label} · ${title}`} title={title} onChange={value => toggle(choices, value)}
            label={<>
              <HelmxIcon name="file-text" size={13} className="shrink-0 text-muted" />
              <span className="truncate">{label}</span>
              {label !== file && label !== file.replace(/\.md$/i, '') && <span className="truncate text-muted mono">{file}</span>}
              {reason && <span className="text-muted">{reason}</span>}
            </>} />
        </>}
      </div>
      {visible && children?.map(child => render(child, depth + 1))}
    </div>
  }
  if (matches && !matches.size) return null
  const count = [...selected.keys()].filter(belongs).length
  return <div role="group" aria-label={vaultLabel}>
    <div className="project-note-row">
      <Button variant="ghost" size="sm" className="project-note-folder" icon={expanded ? 'chevron-down' : 'chevron-right'}
        disabled={!!issue} aria-expanded={expanded} aria-label={vaultLabel} title={`${vault.nodeId} · ${vault.path}`} onClick={() => expand('')}>
        <HelmxIcon name="book-open" size={14} /><strong className="truncate">{vaultLabel}</strong>
      </Button>
      {issue ? <span className="text-muted">{issue}</span> : !expanded && count > 0 &&
        <span className="text-muted tabular-nums">{t(`${count} selected`, `已选 ${count} 篇`)}</span>}
    </div>
    {expanded && <>
      <QueryState query={index} />
      {index.data && (!branches.length ? <EmptyState compact title={t('No notes', '没有笔记')} /> : branches.map(branch => render(branch, 1)))}
    </>}
  </div>
}

export function NotesPicker({ resources, editing, choices, onChange }: {
  resources: ProjectResource[]; editing?: ProjectResource; choices: NoteChoice[]; onChange: (next: NoteChoice[]) => void
}) {
  const t = useText()
  const nodes = useHostNodes()
  const [query, setQuery] = useState('')
  const text = query.trim()
  const vaults = useQuery<NotesVaultsResult>('vaults', {}, { pluginId: notesId })
  const search = useQuery<SearchNotesResult>('search', { query: text, limit: 100 }, { pluginId: notesId, enabled: !!text, delay: 200 })
  const matches = useMemo(() => {
    const paths = new Map<string, Set<string>>()
    for (const hit of search.data?.hits ?? []) {
      if (!vaults.data?.vaults.some(v => v.id === hit.vault)) continue
      if (!paths.has(hit.vault)) paths.set(hit.vault, new Set())
      paths.get(hit.vault)!.add(hit.path)
    }
    return paths
  }, [search.data, vaults.data])
  const added = useMemo(() => new Set(resources.flatMap(r => r.kind === 'reference' && r.id !== editing?.id && r.reference.provider === notesId
    ? [r.reference.id] : [])), [resources, editing])
  const selected = new Map(choices.map(choice => [choice.reference.id, choice]))
  const toggle = (items: NoteChoice[], checked: boolean) => {
    if (editing) { onChange(checked ? items : []); return }
    const next = new Map(selected)
    for (const item of items) {
      if (checked) next.set(item.reference.id, item)
      else next.delete(item.reference.id)
    }
    onChange([...next.values()])
  }
  const nav = useArrowItemNavigation({ orientation: 'vertical', itemSelector: 'button', roving: true })
  const label = t('Search existing notes', '搜索已有笔记')
  return <Stack gap="sm">
    <SearchBox value={query} onChange={setQuery} placeholder={t('Search titles, paths and contents', '搜索标题、路径和正文')} ariaLabel={label} clearOnEscape />
    <div className="project-note-tree" role="group" aria-label={t('Notes', '笔记')} ref={nav.containerRef} onKeyDown={nav.onKeyDown} onFocusCapture={nav.onFocusCapture}>
      <QueryState query={vaults} />
      {!!text && <QueryState query={search} />}
      {vaults.data?.vaults.map(vault => <Vault key={vault.id} vault={vault} selection={{ selected, added, editing, toggle }}
        offline={!vault.online || !!nodes?.some(n => n.id === vault.nodeId && !n.online)} matches={text ? matches.get(vault.id) ?? noMatches : undefined} />)}
      {vaults.data && (!vaults.data.vaults.length || (text && search.data && !matches.size)) && <EmptyState compact title={t('No notes found in online vaults', '没有在在线笔记库中找到笔记')} />}
    </div>
    {search.data?.hasMore && <span className="text-muted">{t('Showing the first 100 matches. Refine your search.', '仅显示前 100 个匹配项，请缩小搜索范围。')}</span>}
  </Stack>
}
