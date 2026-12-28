import { useEffect, useState } from 'react'
import { Button, Callout, LoadingState, usePersistedState } from '@helmx/ui'
import type { GroupComposerPurpose } from '@helmx/plugin-client'
import { isPlainObject, type DraftScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { useGroupedUi, useHelmxExternalStore, usePluginDocsSubset, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import {
  canRestoreStandbyDraft, isStandbyDraftDirty, standbyDraftKey, useStandbyDraft,
} from './agent-standby/standby-drafts.js'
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
  const { profilesLoaded } = useProfilesSlice()
  const { openTarget } = useStoreActions()
  const docs = usePluginDocsSubset(sidebarItems.flatMap(({ pluginId, spec }) => pluginId === draftScope.pluginId && spec.conversationGroups
    ? [`${pluginId}/${spec.conversationGroups.doc}`] : []))
  const group = draftGroup(draftScope, sidebarItems, key => docs[key])
  if (!profilesLoaded) return <LoadingState label={t('composer.standby.loadingProfile')} />
  if (!store || !group || group.archived) return <Callout tone="warn">{t('shell.scope.loadFailed')}</Callout>
  const preferred = group.profileId ?? defaultTopicProfile(store)
  if (!preferred) return <Button size="sm" onClick={() => openTarget({ kind: 'profiles' })}>{t('composer.standby.goToProfiles')}</Button>
  return <StandbyDraftPane key={group.id} purpose={purpose} onPendingDraftChange={onPendingDraftChange} draftScope={draftScope} profileId={preferred} nodeId={group.nodeId} cwd={group.cwd} isSplit={isSplit} />
}

// Empty editors follow updated defaults. An in-progress draft keeps its original destination.
function StandbyDraftPane({ isSplit, purpose, onPendingDraftChange, ...defaults }: GroupEditorProps & {
  profileId: string; nodeId?: string; cwd?: string
}) {
  const { draftScope } = defaults
  // Keep only the address. The editor and the full standby page share the actual draft.
  const panel = isSplit ? 'split' : 'primary'
  const [saved, save, clear] = usePersistedState<Pick<typeof defaults, 'profileId' | 'cwd' | 'nodeId'> | null>('group-draft-target', null, {
    scopeKey: purpose ? JSON.stringify([draftScope.pluginId, draftScope.id, purpose.key]) : `${draftScope.pluginId}/${draftScope.id}`, tier: 'session',
    parse: value => isPlainObject(value) && typeof value.profileId === 'string' && value.profileId
      && (value.cwd === undefined || typeof value.cwd === 'string') && (value.nodeId === undefined || typeof value.nodeId === 'string')
      ? { profileId: value.profileId, nodeId: value.nodeId, cwd: value.cwd } : undefined,
  })
  // An explicit profile/environment change is local to this editing session until a draft exists.
  const [selection, select] = useState<typeof saved>(null)
  const address = selection ?? saved
  const target = address ? { ...address, draftScope } : defaults
  const key = standbyDraftKey({ panel, ...target, purpose: purpose?.key })
  const draft = useStandbyDraft(key)
  const empty = canRestoreStandbyDraft(draft) && !draft.envCustomized && !draft.inputMeta && !draft.model && !draft.thinkingLevel
    && !draft.nextTurnModel && !draft.nextTurnThinkingLevel
  useEffect(() => {
    // The child may have hydrated its saved text in the same commit.
    if (empty && saved && !isStandbyDraftDirty(key)) clear()
    if (!empty && (!saved || (selection && saved !== selection))) save(selection ?? { profileId: target.profileId, nodeId: target.nodeId, cwd: target.cwd })
  }, [empty, target, key, saved, save, clear, selection])
  // Membership can arrive before the submit response. Keep the retryable draft visible.
  const pending = draft.sending || (draft.conversationId !== undefined && draft.error !== null)
  useEffect(() => {
    onPendingDraftChange?.(pending)
    return () => onPendingDraftChange?.(false)
  }, [onPendingDraftChange, pending])
  const onSendingChange = purpose?.onSendingChange
  useEffect(() => { onSendingChange?.(draft.sending) }, [draft.sending, onSendingChange])
  return <AgentStandbyPane {...target} isSplit={isSplit} embedded purpose={purpose && {
    key: purpose.key,
    select: ({ profileId, nodeId, cwd }) => select({ profileId, nodeId, cwd }),
    onAccepted: id => { clear(); purpose.onAccepted(id) },
  }} />
}
