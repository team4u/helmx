import { useState } from 'react'
import { Button, Callout, LoadingState } from '@helmx/ui'
import type { DraftScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { useGroupedUi, useHelmxExternalStore, usePluginDocsSubset, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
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

// An open editor must not switch its draft because a different tab created a conversation.
function GroupDraft(props: { draftScope: DraftScope; profileId: string; nodeId?: string; cwd?: string; isSplit: boolean }) {
  const [initial] = useState(props)
  return <AgentStandbyPane {...initial} isSplit={props.isSplit} embedded />
}
