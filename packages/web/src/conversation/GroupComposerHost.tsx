import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Button, Callout, LoadingState, usePersistedState } from '@helmx/ui'
import type { GroupComposerPurpose } from '@helmx/plugin-client'
import { isPlainObject, type DraftScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isDraftId } from '../lib/target-path-model.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePluginDocsSubset, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import {
  canRestoreStandbyDraft, isStandbyDraftDirty, matchingTopic, resolveTopicDraft, standbyDraftKey, subscribeStandbyDrafts, topicById, useStandbyDraft,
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
  const { profilesLoaded, assetsLoaded } = useProfilesSlice()
  const { openTarget } = useStoreActions()
  const docs = usePluginDocsSubset(sidebarItems.flatMap(({ pluginId, spec }) => pluginId === draftScope.pluginId && spec.conversationGroups
    ? [`${pluginId}/${spec.conversationGroups.doc}`] : []))
  const group = draftGroup(draftScope, sidebarItems, key => docs[key])
  if (!profilesLoaded || (!purpose && !assetsLoaded)) return <LoadingState label={t('composer.standby.loadingProfile')} />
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
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  // Keep only the address. The editor and the full standby page share the actual draft.
  const panel = isSplit ? 'split' : 'primary'
  const [saved, save, clear] = usePersistedState<(Pick<typeof defaults, 'profileId' | 'cwd' | 'nodeId'> & { draftId?: string }) | null>('group-draft-target', null, {
    scopeKey: purpose ? JSON.stringify([draftScope.pluginId, draftScope.id, purpose.key]) : `${draftScope.pluginId}/${draftScope.id}`, tier: 'session',
    parse: value => isPlainObject(value) && typeof value.profileId === 'string' && value.profileId
      && (value.cwd === undefined || typeof value.cwd === 'string') && (value.nodeId === undefined || typeof value.nodeId === 'string')
      && (purpose ? value.draftId === undefined : isDraftId(value.draftId))
      ? { profileId: value.profileId, nodeId: value.nodeId, cwd: value.cwd, draftId: value.draftId as string | undefined } : undefined,
  })
  // An explicit profile/environment change is local to this editing session until a draft exists.
  const [selection, select] = useState<typeof saved>(null)
  const address = selection ?? saved
  const { profileId, nodeId, cwd } = defaults
  const held = address?.draftId ? topicById(address.draftId) : undefined
  const catalog = useHelmxSelector(state => state.hostModelsSlice)
  const initial = useMemo(() => {
    const destination = { kind: 'agent' as const, profileId, nodeId, cwd, draftScope }
    if (purpose) return { ...destination, ...address }
    if (held && held.draftScope?.pluginId === draftScope.pluginId && held.draftScope.id === draftScope.id) return held
    return resolveTopicDraft(destination, store)
  }, [purpose?.key, profileId, nodeId, cwd, draftScope.pluginId, draftScope.id, address, held, store, catalog])
  const target = useSyncExternalStore(subscribeStandbyDrafts,
    () => initial ?? matchingTopic({ kind: 'agent', ...defaults }, store), () => initial)
  const key = target && standbyDraftKey({ panel, ...target, purpose: purpose?.key })
  const draft = useStandbyDraft(key)
  const empty = canRestoreStandbyDraft(draft)
  useEffect(() => {
    if (!target || !key) return
    // The child may have hydrated its saved text in the same commit.
    if (empty && saved && !isStandbyDraftDirty(key)) clear()
    if (!empty && (!saved || saved.draftId !== target.draftId || (selection && saved !== selection))) {
      save(selection ?? { draftId: target.draftId, profileId: target.profileId, nodeId: target.nodeId, cwd: target.cwd })
    }
  }, [empty, target, key, saved, save, clear, selection])
  // Membership can arrive before the submit response. Keep the retryable draft visible.
  const pending = draft.sending || !!draft.pendingRequest || draft.conversationId !== undefined
  useEffect(() => {
    onPendingDraftChange?.(pending)
    return () => onPendingDraftChange?.(false)
  }, [onPendingDraftChange, pending])
  const onSendingChange = purpose?.onSendingChange
  useEffect(() => { onSendingChange?.(draft.sending) }, [draft.sending, onSendingChange])
  if (!target) return <Callout tone="warn">{t('composer.standby.ambiguousTarget')}</Callout>
  return <AgentStandbyPane {...target} isSplit={isSplit} embedded purpose={purpose && {
    key: purpose.key,
    select: ({ profileId, nodeId, cwd }) => select({ profileId, nodeId, cwd }),
    onAccepted: id => { clear(); purpose.onAccepted(id) },
  }} />
}
