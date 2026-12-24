import { useMemo, useState } from 'react'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import { Button, DropdownMenuItem, EmptyState, HelmxIcon, List, ListRow, ModalDialog, SearchBox, Stack } from '@helmx/ui'
import { resolveRightFrameIcon, resolveRightFrameLabel, resolveRightFrameTitle } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { canPromoteRightFrame, rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import { useConversations, useGroupedUi, useLocationTargets, usePlugins, useRightStage, useRightTabMeta, useWorkspaceTabs, useHelmxSelector, useStoreActions } from '../lib/store-context.js'
import { isPaneTarget, paneFrameIdentity, paneLabel, scopedRightPaneTarget, uniquePaneTargets, workspacePaneTarget, type GroupMode, type PaneActions } from './pane-actions.js'
import { useGlobalActivity } from './use-global-activity.js'

export interface PanePickerProps {
  initial: readonly RightStageFrame[]
  single: boolean
  adding?: boolean
  moveTabs?: GroupMode
  onConfirm: (targets: readonly RightStageFrame[]) => void
  onClose: () => void
}

interface Candidate {
  key: string
  frame: RightStageFrame
  label: string
  detail: string
  source?: string
}

const PAGE_SIZE = 60

export function PanePicker({ initial, single, adding, moveTabs, onConfirm, onClose }: PanePickerProps) {
  const { locale, t } = useWebLocale()
  const workspace = useWorkspaceTabs()
  const rightStage = useRightStage()
  const rightTabMeta = useRightTabMeta()
  const { primaryTarget } = useLocationTargets()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const activity = useGlobalActivity()
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [selection, setSelection] = useState(() => {
    const targets = uniquePaneTargets(initial, groupedUi.screens)
    return single ? targets.slice(0, 1) : targets
  })

  const primaryConversationId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined
  const { candidates, candidateByKey } = useMemo(() => {
    const candidateByKey = new Map<string, Candidate>()
    const add = (target: RightStageFrame, source?: string, title?: string, description?: string) => {
      if (!isPaneTarget(target)) return
      const frame = paneFrameIdentity(target, groupedUi.screens)
      const key = rightStageFrameKey(frame)
      if (candidateByKey.has(key)) return
      const label = title || resolveRightFrameLabel({ frame, conversations, groupedUi, locale, t })
      const detail = description ?? resolveRightFrameTitle({ frame, label })
      candidateByKey.set(key, { key, frame, label, detail, source })
    }
    for (const tab of workspace.strip.tabs) {
      const frame = workspacePaneTarget(workspace, tab.key)
      if (frame) add(frame, paneLabel(locale, 'openTabs'), tab.label, tab.title)
    }
    for (const frame of rightStage.tabs) {
      const meta = rightTabMeta.get(rightStageFrameKey(frame))
      add(scopedRightPaneTarget(frame, primaryConversationId), paneLabel(locale, 'rightTabs'), meta?.title, meta?.tooltip)
    }
    for (const item of activity.items) if (isPaneTarget(item.target)) add(item.target, paneLabel(locale, 'activity'), item.title, item.sourceLabel)
    for (const conv of conversations) {
      add({ kind: 'conversation', conversationId: conv.id }, paneLabel(locale, 'conversations'), undefined, conv.cwd)
    }
    const inactivePlugins = new Set(plugins.filter((plugin) => !isPluginSummaryActive(plugin)).map((plugin) => plugin.id))
    for (const { pluginId, spec } of groupedUi.screens) {
      if (!inactivePlugins.has(pluginId)) {
        add({ kind: 'screen', pluginId, screenId: spec.id }, paneLabel(locale, 'pages'), resolveLocalizedText(spec.title ?? spec.label, locale), pluginId)
      }
    }
    for (const frame of initial) {
      // File and workbench candidates come from open right-side tabs or explicit initial targets.
      add(frame, frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact' ? undefined : paneLabel(locale, frame.kind === 'conversation' ? 'conversations' : 'pages'))
    }
    return { candidates: [...candidateByKey.values()], candidateByKey }
  }, [activity.items, conversations, groupedUi, initial, locale, plugins, primaryConversationId, rightStage.tabs, rightTabMeta, t, workspace])

  const selectedKeys = new Set(selection.map(rightStageFrameKey))
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const matching = candidates.filter(({ label, detail, source, key }) => {
    const text = `${label} ${detail} ${source ?? ''} ${key}`.toLocaleLowerCase()
    return terms.every((term) => text.includes(term))
  })
  const visible = matching.slice(0, limit)
  const toggle = ({ key, frame }: Candidate) => setSelection((prev) => {
    const without = prev.filter((target) => rightStageFrameKey(target) !== key)
    if (without.length !== prev.length) return without
    return single ? [frame] : [...prev, frame]
  })
  const ready = selection.length >= (moveTabs === 'tiled' ? 2 : 1)
  const confirm = () => {
    if (ready) onConfirm(selection)
  }
  const confirmLabel = paneLabel(locale, moveTabs ? (moveTabs === 'single' ? 'group' : 'tile') : single ? 'replace' : 'confirm')
  const title = paneLabel(locale, single ? 'replace' : adding ? 'add' : moveTabs === 'single' ? 'newGroup' : 'tile')
  const selectedLabel = locale === 'zh-CN' ? `已选 ${selection.length} 项` : `${selection.length} selected`

  return (
    <ModalDialog
      open title={title} onClose={onClose} onSubmit={confirm}
      initialFocus="first-field" fullscreenOnMobile closeLabel={t('common.close')}
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" onClick={confirm} disabled={!ready}>{confirmLabel}</Button></>}
    >
      <Stack gap="sm">
        <SearchBox
          ariaLabel={paneLabel(locale, 'search')} placeholder={paneLabel(locale, 'search')} value={query}
          onChange={(value) => { setQuery(value); setLimit(PAGE_SIZE) }}
        />
        {(moveTabs || adding) && <span>{paneLabel(locale, 'moveTabs')}</span>}
        <div className="truncate" role="status" title={selection.map((frame) => candidateByKey.get(rightStageFrameKey(frame))?.label).filter(Boolean).join(' · ')}>
          {selectedLabel}
        </div>
        {visible.length > 0 ? (
          <List density="compact" label={paneLabel(locale, 'search')}>
            {visible.map((candidate) => (
              <ListRow
                key={candidate.key} title={candidate.label}
                description={candidate.detail === candidate.label ? candidate.source : [candidate.source, candidate.detail].filter(Boolean).join(' · ')}
                leading={<HelmxIcon name={resolveRightFrameIcon(candidate.frame, groupedUi)} size={14} />}
                selected={selectedKeys.has(candidate.key)} onSelect={() => toggle(candidate)}
              />
            ))}
          </List>
        ) : <EmptyState compact title={paneLabel(locale, 'empty')} />}
        {matching.length > visible.length && (
          <Button variant="inline" size="sm" onClick={() => setLimit((current) => current + PAGE_SIZE)}>{paneLabel(locale, 'showMore')}</Button>
        )}
      </Stack>
    </ModalDialog>
  )
}

export function GroupMenuItems({ groupId, actions, closeMenu }: {
  groupId: string
  actions: PaneActions
  closeMenu: () => void
}) {
  const { locale } = useWebLocale()
  const store = useStoreActions()
  const group = useHelmxSelector((state) => state.splitGroups[groupId])
  const canDissolve = group?.panes.every(({ target }) => canPromoteRightFrame(target))
  return <>
    <DropdownMenuItem icon="plus" onSelect={() => { closeMenu(); actions.pick([], groupId) }}>{paneLabel(locale, 'add')}</DropdownMenuItem>
    <DropdownMenuItem icon="edit" onSelect={() => { closeMenu(); actions.rename(groupId) }}>{paneLabel(locale, 'rename')}</DropdownMenuItem>
    <DropdownMenuItem icon="layers" description={canDissolve ? undefined : paneLabel(locale, 'cantDissolve')} disabled={!canDissolve} onSelect={() => { closeMenu(); store.dissolveGroup(groupId) }}>
      {paneLabel(locale, 'dissolve')}
    </DropdownMenuItem>
  </>
}

export function GroupDestinationPicker({ groups, from, onSelect, onClose }: {
  groups: PaneActions['groups']
  from?: string
  onSelect: (id?: string) => void
  onClose: () => void
}) {
  const { locale, t } = useWebLocale()
  const [query, setQuery] = useState('')
  const search = query.trim().toLocaleLowerCase()
  const matches = groups.filter(({ id, title }) => id !== from && title.toLocaleLowerCase().includes(search))
  const title = paneLabel(locale, from ? 'transfer' : 'join')
  return <ModalDialog open size="sm" title={title} onClose={onClose} initialFocus="first-field" closeLabel={t('common.close')}>
    <Stack gap="sm">
      {groups.length >= 6 && <SearchBox value={query} onChange={setQuery} ariaLabel={title} placeholder={title} />}
      <List density="compact" label={title}>
        {!from && <ListRow leading={<HelmxIcon name="plus" size={14} />} title={paneLabel(locale, 'newGroup')} onSelect={() => onSelect()} />}
        {matches.map(({ id, title }) => <ListRow key={id} leading={<HelmxIcon name="folder" size={14} />} title={title} onSelect={() => onSelect(id)} />)}
      </List>
      {search && !matches.length && <EmptyState compact title={paneLabel(locale, 'noMatches')} />}
    </Stack>
  </ModalDialog>
}

export function PaneTargetMenuItems({ actions, target, tabKey, onAction, onPick }: {
  actions: PaneActions
  target: RightStageFrame
  tabKey?: string
  onAction: (run: () => void) => void
  onPick?: PaneActions['pick']
}) {
  const { locale } = useWebLocale()
  const tile = () => {
    if (tabKey) onAction(() => actions.selectTabs([target], 'tiled'))
    else if (onPick) onPick([target])
    else onAction(() => actions.pick([target]))
  }
  return <>
    <DropdownMenuItem icon="folder" onSelect={() => onAction(() => actions.join(target, tabKey))}>
      {paneLabel(locale, 'join')}
    </DropdownMenuItem>
    <DropdownMenuItem icon="layout-grid" onSelect={tile}>
      {paneLabel(locale, tabKey ? 'moveTile' : 'chooseTabs')}
    </DropdownMenuItem>
    {actions.canFloat && <DropdownMenuItem icon="picture-in-picture-2" onSelect={() => onAction(() => actions.float(target))}>
      {paneLabel(locale, 'float')}
    </DropdownMenuItem>}
  </>
}
