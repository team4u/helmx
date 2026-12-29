import { isPlainObject, MODEL_REF_PATTERN, MODEL_THINKING_LEVELS } from '@helmx/protocol/browser'
import type { UiStateStore } from '@helmx/ui'
import { isStandbyRequestId, parseStandbyPendingRequest } from './standby-request.js'
import { isDraftId } from '../../lib/target-path-model.js'
import { formatResolvedTargetToken, parseResolvedTargetToken, type WorkspaceLocationState } from '../../lib/url-hash-model.js'
import { COMPOSER_DRAFT_KEY, draftAddress, parsePersistedSessionDraft, standbyDraftScopeKey } from '../composer-persistence.js'
import { containsSensitiveCredentialPattern } from '../credential-patterns.js'
import {
  getStandbyDraft, isStandbyDraftDirty, registerTopic, resolveTopicDraft, standbyDirtyDraftKeys, subscribeStandbyDrafts,
  topicById, updateStandbyDraft, type StandbyDraftState,
} from './standby-drafts.js'

const address = (id: string) => draftAddress(standbyDraftScopeKey(id))
const session = { tier: 'session' } as const

function savedTopic(raw: unknown) {
  if (!isPlainObject(raw) || typeof raw.target !== 'string' || typeof raw.text !== 'string') return
  const target = parseResolvedTargetToken(raw.target)
  if (target?.kind !== 'agent' || !isDraftId(target.draftId) || !Array.isArray(raw.references) || !Array.isArray(raw.attachments)) return
  const content = parsePersistedSessionDraft(raw, true)
  if (!content || content.references.length !== raw.references.length || (content.attachments?.length ?? 0) !== raw.attachments.length) return
  const { conversationId, model, nextTurnModel, thinkingLevel, nextTurnThinkingLevel, envNodeId, envCwd } = raw
  for (const ref of [model, nextTurnModel]) if (ref !== undefined && (typeof ref !== 'string' || !MODEL_REF_PATTERN.test(ref))) return
  for (const level of [thinkingLevel, nextTurnThinkingLevel]) if (level !== undefined && !MODEL_THINKING_LEVELS.some(v => v === level)) return
  if (conversationId !== undefined && (typeof conversationId !== 'number' || !Number.isSafeInteger(conversationId) || conversationId <= 0)) return
  if (raw.attachments.length && !conversationId) return
  if (envNodeId !== undefined && typeof envNodeId !== 'string' || envCwd !== undefined && typeof envCwd !== 'string') return
  if (raw.referenceEnvironment !== undefined && typeof raw.referenceEnvironment !== 'string') return
  const pendingRequest = parseStandbyPendingRequest(raw.pendingRequest, conversationId)
  if (raw.pendingRequest !== undefined && !pendingRequest) return
  const submitRequestId = raw.submitRequestId
  if (submitRequestId !== undefined && (!conversationId || !isStandbyRequestId(submitRequestId) ||
      (pendingRequest && pendingRequest.requestId !== submitRequestId))) return
  const result = {
    pendingRequest, submitRequestId,
    referenceEnvironment: raw.referenceEnvironment,
    ...content, attachments: content.attachments ?? [], target: raw.target, conversationId, model: model as string | undefined, nextTurnModel: nextTurnModel as string | undefined,
    thinkingLevel: thinkingLevel as string | undefined, nextTurnThinkingLevel: nextTurnThinkingLevel as string | undefined,
    envCustomized: raw.envCustomized === true, envNodeId, envCwd, thinkingLevelSynced: raw.thinkingLevelSynced === true,
  }
  return containsSensitiveCredentialPattern(JSON.stringify(result)) ? undefined : result
}

export function restoreTopicSession(store: UiStateStore, location: WorkspaceLocationState): WorkspaceLocationState {
  for (const scopeKey of store.scopes({ owner: 'host', key: COMPOSER_DRAFT_KEY }, 'session')) {
    if (!scopeKey.startsWith('standby:')) continue
    const id = scopeKey.slice(8)
    if (!isDraftId(id) || isStandbyDraftDirty(id)) continue
    const saved = savedTopic(store.get<unknown>(address(id), undefined, session))
    if (!saved) continue
    const { target: token, updatedAt: _, attachments, modelOverride: _preset, ...fields } = saved
    const target = parseResolvedTargetToken(token)
    if (target?.kind !== 'agent' || target.draftId !== id) continue
    registerTopic(target)
    updateStandbyDraft(id, { ...fields, uploaded: attachments ?? [], restored: true })
  }
  const { primaryTarget, rightFrame } = location
  return {
    ...location,
    primaryTarget: primaryTarget.kind === 'agent' ? resolveTopicDraft(primaryTarget) : primaryTarget,
    rightFrame: rightFrame?.kind === 'agent' ? resolveTopicDraft(rightFrame) : rightFrame,
  }
}

/** A submit may keep advancing after the tab that started it has unmounted. */
export function watchTopicSession(store: UiStateStore, policy: () => 'save' | 'offline' | 'protected') {
  const deferred = new Set<string>()
  function persist(id: string, draft?: StandbyDraftState) {
    const target = topicById(id)
    deferred.delete(id)
    if (!target) return
    const key = address(id)
    const mode = policy()
    if (mode === 'offline' && draft?.pendingRequest) deferred.add(id)
    if (!draft || mode !== 'save' || !isStandbyDraftDirty(id) || draft.templateSession || draft.uneditedPrefill || draft.inputMeta) {
      store.clear(key, session)
      return
    }
    const { text, references, uploaded, conversationId, model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel,
      envCustomized, envNodeId, envCwd, thinkingLevelSynced } = draft
    const saved = savedTopic({ text, references, pendingRequest: draft.pendingRequest, submitRequestId: draft.submitRequestId, referenceEnvironment: draft.referenceEnvironment, target: formatResolvedTargetToken(target), attachments: uploaded, conversationId,
      model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel, envCustomized, envNodeId, envCwd, thinkingLevelSynced })
    if (saved) store.set(key, saved, session)
    else store.clear(key, session)
  }
  const dispose = subscribeStandbyDrafts(({ drafts }, previous) => {
    for (const [id, draft] of drafts) {
      const before = previous.drafts.get(id)
      if (before === draft) continue
      // Losing SSE alongside the HTTP response must not erase the request already saved before dispatch.
      if (before && draft.pendingRequest && before.pendingRequest === draft.pendingRequest &&
          before.text === draft.text && before.references === draft.references && before.localFiles === draft.localFiles &&
          before.uploaded === draft.uploaded && before.inputMeta === draft.inputMeta && before.templateSession === draft.templateSession) continue
      if (!draft.selection || draft.selection === before?.selection) persist(id, draft)
    }
    if (drafts.size < previous.drafts.size) for (const id of previous.drafts.keys()) if (!drafts.has(id)) persist(id)
  })
  return {
    dispose,
    protect() {
      deferred.clear()
      for (const id of standbyDirtyDraftKeys()) store.clear(address(id), session)
    },
    reconnect() {
      for (const id of [...deferred]) persist(id, getStandbyDraft(id))
    },
  }
}

export function guardTopicUnload(store: UiStateStore) {
  const guard = (event: BeforeUnloadEvent) => {
    const unsafe = standbyDirtyDraftKeys().some(id => {
      const d = getStandbyDraft(id)
      return d.sending || d.localFiles.length || d.templateSession || d.inputMeta || !store.isSaved(address(id), 'session')
    })
    if (unsafe) { event.preventDefault(); event.returnValue = true }
  }
  window.addEventListener('beforeunload', guard)
  return () => window.removeEventListener('beforeunload', guard)
}
