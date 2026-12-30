import { useEffect, useState } from 'react'
import { Button, Callout, LoadingState } from '@helmx/ui'
import type { GroupComposerPurpose } from '@helmx/plugin-client'
import type { DraftScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, useHelmxExternalStore, usePluginDocsSubset, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import type { AgentTarget } from '../lib/target-path-model.js'
import { newTopicPreset } from '../shell/contextual-new-topic.js'
import {
  isStandbyEmpty, standbyDraftKey, useStandbyDraft, useTopic,
} from './agent-standby/standby-drafts.js'
import { openNewTopic } from '../shell/new-topic-navigation.js'
import { AgentStandbyPane } from './AgentStandbyPane.js'

interface GroupEditorProps {
  draftScope: DraftScope
  isSplit: boolean
  purpose?: GroupComposerPurpose
  onPendingDraftChange?: (pending: boolean) => void
}

export function GroupComposerHost({ draftScope, isSplit, purpose, onPendingDraftChange }: GroupEditorProps) {
  const { t } = useWebLocale()
  const { sidebarItems } = useGroupedUi()
  const store = useHelmxExternalStore()
  const { profilesLoaded, assetsLoaded } = useProfilesSlice()
  const { openTarget } = useStoreActions()
  const docs = usePluginDocsSubset(sidebarItems.flatMap(({ pluginId, spec }) => pluginId === draftScope.pluginId && spec.conversationGroups
    ? [`${pluginId}/${spec.conversationGroups.doc}`] : []))
  if (!profilesLoaded || (!purpose && !assetsLoaded)) return <LoadingState label={t('composer.standby.loadingProfile')} />
  const preset = store && newTopicPreset(store, { draftScope }, key => docs[key])
  if (!preset) return <Callout tone="warn">{t('shell.scope.loadFailed')}</Callout>
  if (preset.kind === 'profiles') return <Button size="sm" onClick={() => openTarget({ kind: 'profiles' })}>{t('composer.standby.goToProfiles')}</Button>
  return <StandbyDraftPane key={draftScope.id} purpose={purpose} onPendingDraftChange={onPendingDraftChange} draftScope={draftScope} profileId={preset.profileId} isSplit={isSplit} />
}

// Empty editors follow updated defaults. An in-progress draft keeps its original destination.
function StandbyDraftPane({ isSplit, purpose, onPendingDraftChange, ...defaults }: GroupEditorProps & {
  profileId: string; nodeId?: string; cwd?: string
}) {
  const { draftScope } = defaults
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const panel = isSplit ? 'split' : 'primary'
  const [selection, select] = useState<AgentTarget>()
  const preset = { kind: 'agent' as const, ...defaults }
  const key = standbyDraftKey({ panel, ...preset, purpose: purpose?.key })
  const draft = useStandbyDraft(key)
  const topic = useTopic()
  // Browsing another project must never silently reassign an existing input.
  const held = !purpose && (!isStandbyEmpty(draft) || store?.topicPanel()) ? topic : undefined
  const elsewhere = held && (held.draftScope?.pluginId !== draftScope.pluginId || held.draftScope.id !== draftScope.id)
  const target = held ?? selection ?? preset
  const pending = !elsewhere && (draft.sending || !!draft.pendingRequest || draft.conversationId !== undefined)
  useEffect(() => {
    onPendingDraftChange?.(pending)
    return () => onPendingDraftChange?.(false)
  }, [onPendingDraftChange, pending])
  const onSendingChange = purpose?.onSendingChange
  useEffect(() => { onSendingChange?.(draft.sending) }, [draft.sending, onSendingChange])
  if (elsewhere) return <Button size="sm" onClick={() => store && openNewTopic({ target: preset, panel, store, openTarget: store.actions.openTarget })}>
    {t('conv.pane.newTopic')}
  </Button>
  return <AgentStandbyPane {...target} isSplit={isSplit} embedded selectEmbedded={select} purpose={purpose && {
    key: purpose.key,
    select,
    onAccepted: purpose.onAccepted,
  }} />
}
