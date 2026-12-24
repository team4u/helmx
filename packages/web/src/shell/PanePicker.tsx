import { useMemo, useState } from 'react'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import { Button, DropdownMenuItem, EmptyState, HelmxIcon, List, ListRow, ModalDialog, SearchBox, Stack } from '@helmx/ui'
import { resolveRightFrameIcon, resolveRightFrameLabel, resolveRightFrameTitle } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import { useConversations, useGroupedUi, useLocationTargets, usePlugins, useRightStage, useRightTabMeta, useWorkspaceTabs } from '../lib/store-context.js'
import { isPaneTarget, paneFrameIdentity, paneLabel, scopedRightPaneTarget, uniquePaneTargets, workspacePaneTarget, type PaneActions } from './pane-actions.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useGlobalActivity } from './use-global-activity.js'

export interface PanePickerProps {
  initial: readonly RightStageFrame[]
  single: boolean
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

export function PanePicker({ initial, single, onConfirm, onClose }: PanePickerProps) {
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
  const confirm = () => {
    if (selection.length > 0) onConfirm(selection)
  }
  const confirmLabel = paneLabel(locale, single ? 'replace' : 'confirm')
  const selectedLabel = locale === 'zh-CN' ? `已选 ${selection.length} 项` : `${selection.length} selected`

  return (
    <ModalDialog
      open title={paneLabel(locale, single ? 'replace' : 'tile')} onClose={onClose} onSubmit={confirm}
      initialFocus="first-field" fullscreenOnMobile closeLabel={t('common.close')}
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" onClick={confirm} disabled={selection.length === 0}>{confirmLabel}</Button></>}
    >
      <Stack gap="sm">
        <SearchBox
          ariaLabel={paneLabel(locale, 'search')} placeholder={paneLabel(locale, 'search')} value={query}
          onChange={(value) => { setQuery(value); setLimit(PAGE_SIZE) }}
        />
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

export function PaneTargetMenuItems({ actions, target, onAction }: { actions: PaneActions; target: RightStageFrame; onAction: (run: () => void) => void }) {
  const { locale } = useWebLocale()
  const narrow = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  return (
    <>
      <DropdownMenuItem icon="layout-grid" onSelect={() => onAction(() => actions.pick([target]))}>
        {paneLabel(locale, 'chooseTabs')}
      </DropdownMenuItem>
      {actions.groups.map((group) => (
        <DropdownMenuItem key={group.id} icon="plus" onSelect={() => onAction(() => actions.add(group.id, target))}>
          {`${paneLabel(locale, 'addTo')} ${group.title}`}
        </DropdownMenuItem>
      ))}
      {!narrow && <DropdownMenuItem icon="external-link" onSelect={() => onAction(() => actions.float(target))}>
        {paneLabel(locale, 'float')}
      </DropdownMenuItem>}
      {!narrow && actions.canMini(target) && (
        <DropdownMenuItem icon="minimize-2" onSelect={() => onAction(() => actions.float(target, true))}>
          {paneLabel(locale, 'mini')}
        </DropdownMenuItem>
      )}
    </>
  )
}
