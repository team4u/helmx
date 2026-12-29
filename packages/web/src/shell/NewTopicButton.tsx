import { useState, type ReactNode } from 'react'
import type { Profile } from '@helmx/protocol/browser'
import { Button, SplitButton, useModelDisplay } from '@helmx/ui'
import { buildStandbyProfileOptions } from '../conversation/agent-standby/standby-model.js'
import { useLastCreatedDraftScope } from '../conversation/last-created-draft-scope.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { isSameResolvedTarget, type FocusedPanel, type ResolvedTarget } from '../lib/types.js'
import type { ConversationScope } from '../overview/conversation-groups.js'
import { ProfilePickerRoot } from '../profiles/ProfilePicker.js'
import { contextualTopicTarget, matchesWorkspaceNewTopic, startNewTopic, useCanOpenBlankTopic } from './contextual-new-topic.js'
import { formatModShiftShortcut } from './shortcuts-model.js'
import type { NewTopicCandidate } from './sidebar-model.js'

export interface NewTopicButtonProps {
  candidates: readonly NewTopicCandidate[]
  profiles: ReadonlyArray<Profile>
  variant: 'toolbar' | 'sidebar'
  className?: string
  active?: boolean
  scope?: ConversationScope | null
  profileId?: string
  panel?: FocusedPanel
  onNavigate?: () => void
}

export function NewTopicButton({ candidates, profiles, variant, className, active, scope, profileId, panel, onNavigate }: NewTopicButtonProps): ReactNode {
  const { t } = useWebLocale()
  const displayModel = useModelDisplay()
  const store = useHelmxExternalStore()
  const [open, setOpen] = useState(false)
  useLastCreatedDraftScope()
  const source: ResolvedTarget = { kind: 'overview' }
  const origin = { source, scope, profileId, panel, onNavigate }
  const unavailable = !!profileId && !candidates.some(c => c.profileId === profileId)
  const canOpenBlank = useCanOpenBlankTopic(unavailable ? null : store, origin)
  const sidebar = variant === 'sidebar'
  const target = store && contextualTopicTarget(store, origin)
  const group = target?.kind === 'agent' && target.draftScope && store
    ? draftGroup(target.draftScope, store.getGroupedUi().sidebarItems, store.getPluginDoc) : undefined
  const showPicker = candidates.length > 0 && (candidates.length > 1 || !!group || unavailable || canOpenBlank)
  if (!showPicker && open) setOpen(false)
  if (!candidates.length && !profileId) return null
  const text = t('conv.pane.newTopic')
  const label = group ? t('shell.agents.newTopicUnder', { label: group.label }) : text
  const title = group ? label : t('conv.pane.newTopicWithShortcut', { shortcut: formatModShiftShortcut('O') })
  const style = sidebar ? 'secondary' : 'primary'
  const primary = sidebar && store?.getPrimaryTarget()
  const overview = primary && primary.kind === 'overview' && store && contextualTopicTarget(store, {
    source: primary, profileId: primary.params?.profile || undefined,
  })
  const mainClass = [className,
    sidebar && store && !unavailable && matchesWorkspaceNewTopic(store, target) && 'is-workspace-topic',
    overview && isSameResolvedTarget(overview, target ?? null) && 'is-overview-topic',
  ].filter(Boolean).join(' ')
  const main = () => {
    if (!unavailable) { void startNewTopic(store, origin); return }
    store?.actions.pushNotice({ type: 'notification', level: 'warning', title: t('shell.sidebar.profileUnavailable', { id: profileId }) })
    if (candidates.length) setOpen(true)
  }
  const current = active ? 'page' : undefined
  const content = <span className={sidebar ? undefined : 'pane-action-label'}>{text}</span>
  if (!showPicker) return (
    <Button variant={style} size="sm" className={mainClass} icon="plus" aria-label={label} aria-current={current} title={title} onClick={main}>{content}</Button>
  )
  const options = buildStandbyProfileOptions(candidates, group ? profiles.map(p => ({
    ...p, nodeId: group.nodeId ?? p.nodeId, cwd: group.cwd ?? p.cwd,
  })) : profiles, displayModel)
  const pick = (selection: { profileId?: string; scope?: null; blank?: boolean }) => {
    setOpen(false)
    void startNewTopic(store, { ...origin, ...selection, flush: false })
  }
  return <SplitButton variant={style} size="sm" icon="plus" label={content} mainLabel={label} mainTitle={title}
    mainClassName={mainClass} mainCurrent={current} onAction={main} triggerClassName="new-topic-profile-trigger"
    triggerLabel={t(canOpenBlank ? 'shell.topic.options' : 'conv.pane.chooseNewProfile')} renderPicker={trigger => (
      <ProfilePickerRoot trigger={trigger} open={open} onOpenChange={setOpen} label={label} options={options} profileId={target?.kind === 'agent' ? target.profileId : undefined}
        align="end" sideOffset={4} onSelectProfile={profileId => pick({ profileId })} onReturnFocus={picked => picked}
        footer={(canOpenBlank || group) && <>
          {canOpenBlank && <Button size="sm" variant="ghost" icon="plus" onClick={() => pick({ blank: true })}>{t('shell.topic.openBlank')}</Button>}
          {group && <Button size="sm" variant="ghost" icon="plus" onClick={() => pick({ scope: null, profileId: undefined })}>{t('conv.pane.newStandalone')}</Button>}
        </>} />
    )} />
}
