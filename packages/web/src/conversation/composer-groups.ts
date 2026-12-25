import { isPlainObject, type DraftScope } from '@helmx/protocol/browser'
import { useUiStateStore } from '@helmx/ui'
import { useMemo } from 'react'
import { draftGroup, readGroupDirectory } from '../lib/conversation-directory.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { isDraftScope } from '../lib/target-path-model.js'
import { conversationDraftProviders } from './agent-standby/conversation-draft-scope.js'
import {
  COMPOSER_DRAFT_KEY, parsePersistedSessionDraft, useComposerDraftPersistence, type PersistedSessionDraft,
} from './conversation-stores.js'

export function readComposerGroups(store: HelmxExternalStore | null, conversationId: number) {
  const providers = new Map<string, string | null>()
  if (store) {
    for (const { pluginId, doc } of conversationDraftProviders(store)) {
      const directory = readGroupDirectory(store.getPluginDoc(`${pluginId}/${doc}`))
      const group = directory?.byConversation.get(conversationId)
      if (group || !providers.has(pluginId)) providers.set(pluginId, group?.id ?? null)
    }
  }
  // Empty providers still guard against a stale unlinked snapshot, but do not change the draft's identity.
  const groups: DraftScope[] = []
  for (const [pluginId, id] of providers) if (id !== null) groups.push({ pluginId, id })
  const meta = Object.fromEntries(Array.from(providers, ([pluginId, scopeId]) => [pluginId, { scopeId }]))
  return { groups, input: providers.size ? { meta } : {} }
}

export function sameComposerGroups(a: readonly DraftScope[], b: readonly DraftScope[]): boolean {
  return a.length === b.length && a.every(scope => b.some(other => scope.pluginId === other.pluginId && scope.id === other.id))
}

export function composerGroupLabels(store: HelmxExternalStore | null, groups: readonly DraftScope[]): string {
  return groups.map(scope => {
    const group = store && draftGroup(scope, store.getGroupedUi().sidebarItems, store.getPluginDoc)
    return group?.label ?? scope.id
  }).join(', ')
}

export type ConversationSessionDraft = PersistedSessionDraft & { groups?: DraftScope[] }

function parseConversationDraft(raw: unknown): ConversationSessionDraft | undefined {
  const draft = parsePersistedSessionDraft(raw)
  if (!draft || !isPlainObject(raw)) return
  const groups = raw.groups
  if (!Array.isArray(groups) || !groups.every(isDraftScope)) return draft
  return { ...draft, groups: groups.map(({ pluginId, id }) => ({ pluginId, id })) }
}

/** Keep membership and content in the same session record, including across an explicit restore. */
export function useConversationDraftPersistence() {
  const persistence = useComposerDraftPersistence()
  const store = useUiStateStore()
  return useMemo(() => {
    const address = (scopeKey: string) => ({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey })
    return {
      ...persistence,
      readSavedDraft: (scopeKey: string) => store?.get(address(scopeKey), null, { tier: 'session', parse: parseConversationDraft }) ?? null,
      writeSavedDraft(scopeKey: string, draft: Omit<ConversationSessionDraft, 'updatedAt'>) {
        const saved = parseConversationDraft({ ...draft, updatedAt: Date.now() })
        if (saved) store?.set(address(scopeKey), saved, { tier: 'session', debounceMs: 250 })
        else persistence.clearSavedDraft(scopeKey)
      },
    }
  }, [persistence, store])
}
