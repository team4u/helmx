import { useState } from 'react'
import { Button, Callout, LoadingState } from '@helmx/ui'
import type { DraftScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { useGroupedUi, useHelmxExternalStore, usePluginDocsSubset, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import { canRestoreStandbyDraft, standbyDraftKey, useStandbyDraft } from './conversation-stores.js'
import { AgentStandbyPane } from './AgentStandbyPane.js'

export function GroupComposerHost({ draftScope, isSplit }: { draftScope: DraftScope; isSplit: boolean }) {
  const { t } = useWebLocale()
  const { sidebarItems } = useGroupedUi()
  const store = useHelmxExternalStore()
  const { profilesLoaded } = useProfilesSlice()
  const { openTarget } = useStoreActions()
  const docs = usePluginDocsSubset(sidebarItems.flatMap(({ pluginId, spec }) => pluginId === draftScope.pluginId && spec.conversationGroups
    ? [`${pluginId}/${spec.conversationGroups.doc}`] : []))
  const group = draftGroup(draftScope, sidebarItems, key => docs[key])
  if (!profilesLoaded) return <LoadingState label={t('composer.standby.loadingProfile')} />
  if (!store || !group || group.archived) return <Callout tone="warn">{t('shell.scope.loadFailed')}</Callout>
  const preferred = group.profileId ?? defaultTopicProfile(store)
  if (!preferred) return <Button size="sm" onClick={() => openTarget({ kind: 'profiles' })}>{t('composer.standby.goToProfiles')}</Button>
  return <GroupDraft key={group.id} draftScope={draftScope} profileId={preferred} nodeId={group.nodeId} cwd={group.cwd} isSplit={isSplit} />
}

// Empty editors follow updated defaults. An in-progress draft keeps its original destination.
function GroupDraft({ isSplit, ...defaults }: { draftScope: DraftScope; profileId: string; nodeId?: string; cwd?: string; isSplit: boolean }) {
  const [target, setTarget] = useState(defaults)
  const key = standbyDraftKey({ panel: 'primary', ...target })
  const draft = useStandbyDraft(key)
  if (key !== standbyDraftKey({ panel: 'primary', ...defaults }) && canRestoreStandbyDraft(draft)
      && !draft.envCustomized && !draft.inputMeta && !draft.model && !draft.thinkingLevel && !draft.nextTurnModel && !draft.nextTurnThinkingLevel) {
    setTarget(defaults)
  }
  return <AgentStandbyPane {...target} isSplit={isSplit} embedded />
}
