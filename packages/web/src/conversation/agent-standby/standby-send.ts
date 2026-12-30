import type { WebMessageTranslator } from '../../i18n/catalog.js'
import {
  assertJsonSafe, CoreRpcError, CORE_CONVERSATION_REF_PROVIDER,
  CORE_SELECTION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, sameJsonValue, type PublicArtifactMetadata,
  type ContextReference, type ConversationInit, type ConversationSubmissionResult, type ConversationSummary, type DraftScope,
} from '@helmx/protocol/browser'
import type { ConversationDraftAction } from '@helmx/plugin-client'
import { errorText } from '../../lib/error-text.js'
import { isSameResolvedTarget } from '../../lib/types.js'
import { isDraftScope } from '../../lib/target-path-model.js'
import { workspaceReferencesChanged } from '../context-references.js'
import { composerInput, textRevision, uploadedAttachment } from '../composer-model.js'
import { normalizeDroppedArtifact } from '../composer-drag-drop.js'
import {
  resolveStandbyDraft, standbyEnvError, resolveStandbyDefaultEnv,
  buildStandbyCreateInit,
} from './standby-model.js'
import {
  type StandbyDraftState, type StandbyCoordinate, standbyDraftKey, getStandbyDraft, updateStandbyDraft,
  beginStandbySend, clearStandbyDraft, currentTopic, unanchored,
} from './standby-drafts.js'
import {
  newStandbyRequestId, standbyReferences, validStandbyInit, type StandbyPendingRequest, type StandbySubmission,
} from './standby-request.js'

export interface StandbySendDeps {
  action?: ConversationDraftAction
  defaultScope?: DraftScope
  assertTarget?: (nodeId?: string) => void
  isProviderActive: (pluginId: string) => boolean
  isPluginId?: (key: string) => boolean
  isScopeAvailable: (scope: DraftScope) => boolean
  create: (init: ConversationInit) => Promise<ConversationSummary>
  patchThinkingLevel: (conversationId: number, thinkingLevel: string) => Promise<unknown>
  upload: (conversationId: number, file: File) => Promise<PublicArtifactMetadata>
  verify: (conversationId: number, payload: StandbySubmission) => Promise<ConversationSubmissionResult>
  submit: (conversationId: number, payload: StandbySubmission) => Promise<ConversationSubmissionResult | void>
  notifyError: (title: string, err: unknown, conversationId?: number) => void
  notifySentInBackground: (conversationId: number) => void
  navigateToConversation: (conversationId: number) => void
  settleTopic?: (conversationId: number) => boolean
  isStillViewing: () => boolean
  discardIfClosed?: () => void
  onCreated?: (profileId: string) => void
  onSubmitted?: (submitted: { readonly conversationId: number; readonly text: string; readonly references: ContextReference[] }) => void
}
export type StandbySendResult = 'sent' | 'invalid' | 'busy' | 'failed' | 'stale'
export interface StandbySendModelPreflight {
  readonly known: boolean
  readonly baselineModel?: string
}

function checkProviders(
  deps: StandbySendDeps, t: WebMessageTranslator, scope: DraftScope | undefined,
  refs: readonly ContextReference[], meta: StandbyDraftState['inputMeta'],
): void {
  const missing = refs.find(({ provider }) => provider !== CORE_SELECTION_REF_PROVIDER && provider !== CORE_WORKSPACE_REF_PROVIDER
    && provider !== CORE_CONVERSATION_REF_PROVIDER && !deps.isProviderActive(provider))
  if (missing) throw new Error(t('conv.attachment.targetUnavailable', { target: `${missing.label} · ${missing.provider}` }))
  if (scope && (!isDraftScope(scope) || !deps.isScopeAvailable(scope))) {
    throw new Error(`${t('shell.nav.targetNotReady')} · ${scope.pluginId}`)
  }
  for (const key of Object.keys(meta ?? {})) {
    if (key === scope?.pluginId) {
      throw new Error(`${t('shell.nav.invalidTarget')} · draftScope / inputMeta conflict (${key})`)
    }
    if ((key.includes(':') || deps.isPluginId?.(key)) && !deps.isProviderActive(key)) throw new Error(`${t('shell.nav.targetNotReady')} · ${key}`)
  }
}

/** Read synchronously at the HTTP boundary. Never issue a write without its saved request ID. */
export function standbyRequestOptions(key: string, body: ConversationInit | StandbySubmission) {
  const { pendingRequest, sending } = getStandbyDraft(key)
  if (!sending || !pendingRequest || (pendingRequest.kind === 'create' ? pendingRequest.init : pendingRequest.payload) !== body) {
    throw new Error('Standby request no longer owns the draft')
  }
  return { requestId: pendingRequest.requestId }
}

function confirmedRejection(error: unknown): boolean {
  if (!(error instanceof CoreRpcError) || error.status < 400 || error.status >= 500) return false
  // A proxy status or invalid response body cannot prove that the original write was rejected.
  return ['validation_error', 'invalid_request', 'invalid_input', 'input_blocked', 'node_offline', 'node_draining',
    'workspace_changed', 'file_changed', 'conversation_scope_changed', 'project_membership_conflict', 'project_conflict', 'project_not_found', 'project_archived',
    'project_deleting', 'conversation_busy', 'pending_ask', 'not_found'].includes(error.code)
}

// Preserve edit-away-and-back, including across an interrupted submit in this browser session.
const submittedRevisions = new WeakMap<StandbyPendingRequest, symbol>()

function settleDraft(
  key: string, revision: symbol | undefined, refs: ContextReference[], files: StandbyDraftState['localFiles'],
  inputMeta: StandbyDraftState['inputMeta'],
): boolean {
  const current = getStandbyDraft(key)
  const textUnchanged = textRevision(current) === revision
  const references = current.references.filter(ref => !refs.some(sent => sameJsonValue(sent, ref)))
  const sentFiles = new Set(files.map(file => file.key))
  const localFiles = current.localFiles.filter(file => !sentFiles.has(file.key))
  const metadataUnchanged = sameJsonValue(current.inputMeta ?? {}, inputMeta ?? {})
  if (textUnchanged && metadataUnchanged && !references.length && !localFiles.length) {
    clearStandbyDraft(key)
    return true
  }
  updateStandbyDraft(key, {
    ...unanchored(current), references, localFiles,
    ...(textUnchanged && { text: '', templateSession: undefined, templateModelRollback: undefined }),
  })
  return false
}

export async function executeStandbySend(
  coordinate: StandbyCoordinate,
  deps: StandbySendDeps,
  t: WebMessageTranslator,
  project?: { nodeId?: string; cwd?: string },
  modelPreflight?: StandbySendModelPreflight,
): Promise<StandbySendResult> {
  const { profileId, draftScope: scope = deps.defaultScope } = coordinate
  const key = standbyDraftKey(coordinate)
  const draft = getStandbyDraft(key)
  if (draft.sending) return 'busy'
  const record = resolveStandbyDraft(draft, coordinate)
  const { action } = deps
  const { pendingRequest: pending } = record
  const replay = pending?.kind === 'submit' ? pending : undefined
  const text = replay?.payload.text ?? record.text.trim()
  if (!replay && !text && (action || (!record.localFiles.length && !record.uploaded.length && !record.references.length))) return 'invalid'
  const init = buildStandbyCreateInit(profileId, record, scope, draft.envCustomized ? undefined : coordinate.workspaceId)
  const environment = record.anchor ?? resolveStandbyDefaultEnv(record, project)
  const workspaceChanged = !replay && !action?.inheritedEnvironment && (!record.conversationId || !!record.anchor) && workspaceReferencesChanged(record.references, environment)
  const envErr = workspaceChanged ? t('composer.standby.workspaceChanged') : standbyEnvError(record, t) ?? (!action?.inheritedEnvironment && !validStandbyInit(init) ? t('shell.nav.invalidTarget') : null)
  if (envErr !== null) {
    deps.notifyError(t('composer.standby.fixEnvFirst'), envErr)
    return 'invalid'
  }
  if (!pending && record.conversationId === undefined && modelPreflight?.known &&
      !record.model?.trim() && !modelPreflight.baselineModel?.trim() && !record.nextTurnModel?.trim()) {
    const message = t('composer.standby.noModelSelectedError')
    updateStandbyDraft(key, { error: message })
    deps.notifyError(t('composer.standby.noModelSelectedTitle'), message)
    return 'failed'
  }
  const revision = textRevision(draft)
  const stale = beginStandbySend(key)
  let conversationId = record.conversationId
  let inFlight: StandbyPendingRequest | undefined
  try {
    const references = standbyReferences(replay ? replay.payload.references ?? [] : record.references)
    if (!references) throw new Error(t('composer.standby.invalidReferences'))
    const scopeKey = scope?.pluginId
    const membership = scope && { scopeId: scope.id }
    const sourceMeta = replay ? replay.payload.meta : record.inputMeta
    const inputMeta = sourceMeta && assertJsonSafe(sourceMeta, { requirePlainObject: true })
    if (replay && scopeKey) {
      if (!inputMeta || !sameJsonValue(inputMeta[scopeKey], membership)) throw new Error(t('shell.nav.invalidTarget'))
      delete inputMeta[scopeKey]
    }
    if ((action && pending) || (replay && replay.conversationId !== conversationId) ||
        (pending?.kind === 'create' && (conversationId !== undefined || !sameJsonValue(pending.init, init))) ||
        (conversationId === undefined && record.uploaded.length)) throw new Error(t('shell.nav.invalidTarget'))

    let remaining = record.localFiles
    let uploaded = record.uploaded
    const ready = () => {
      if (stale()) return false
      const current = getStandbyDraft(key)
      const topic = currentTopic()
      if (!coordinate.purpose && topic && !isSameResolvedTarget(topic, { kind: 'agent', ...coordinate })) {
        throw new Error(t('shell.nav.invalidTarget'))
      }
      deps.assertTarget?.(action?.inheritedEnvironment ? undefined : environment.nodeId)
      checkProviders(deps, t, scope, references, replay ? inputMeta : current.inputMeta)
      if (current.conversationId !== conversationId) return false
      if (replay) return true
      return textRevision(current) === revision && sameJsonValue(references, current.references) && sameJsonValue(current.inputMeta, inputMeta) &&
        current.localFiles === remaining && current.uploaded === uploaded && current.model === draft.model &&
        current.thinkingLevel === draft.thinkingLevel && current.nextTurnModel === draft.nextTurnModel &&
        current.nextTurnThinkingLevel === draft.nextTurnThinkingLevel && current.envCustomized === draft.envCustomized &&
        current.envNodeId === draft.envNodeId && current.envCwd === draft.envCwd
    }
    const finish = (id: number, submittedRevision: symbol | undefined): StandbySendResult => {
      if (stale()) return 'stale'
      const cleared = settleDraft(key, submittedRevision, references, action ? record.localFiles : [], inputMeta)
      deps.onSubmitted?.({ conversationId: id, text, references })
      if (cleared && !coordinate.purpose && !action && deps.settleTopic) {
        if (!deps.settleTopic(id)) deps.notifySentInBackground(id)
      } else if (cleared && deps.isStillViewing()) deps.navigateToConversation(id)
      else deps.notifySentInBackground(id)
      return 'sent'
    }
    // A committed receipt remains authoritative after a scope, provider or membership change.
    if (replay) {
      try {
        const result = await deps.verify(replay.conversationId, replay.payload)
        if (stale()) return 'stale'
        if (coordinate.purpose && result.status === 'handled') {
          updateStandbyDraft(key, { pendingRequest: undefined, submitRequestId: undefined })
          throw new Error(t('composer.standby.inputHandled'))
        }
        return finish(replay.conversationId, submittedRevisions.get(replay) ?? ((replay.draftText ?? text) === draft.text ? revision : undefined))
      } catch (err) {
        if (stale()) return 'stale'
        if (err instanceof CoreRpcError && err.code === 'not_found' && err.status === 404) {
          updateStandbyDraft(key, unanchored(getStandbyDraft(key)))
        }
        if (!(err instanceof CoreRpcError && err.status === 404 && err.code === 'request_id_missing')) throw err
        // The original request may never have arrived. Only the original key can claim it.
      }
    }
    if (record.anchor && !sameJsonValue(record.anchor.scope, scope)) throw new Error(t('shell.nav.invalidTarget'))
    if (!ready()) return 'stale'
    if (action) {
      const { model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel } = record
      const id = await action.submit({
        text, profileId, ...(!action.inheritedEnvironment && record.envCustomized && environment),
        ...(references.length && { references }), ...(model && { model }), ...(thinkingLevel && { thinkingLevel }),
        ...(nextTurnModel && { nextTurnModel }), ...(nextTurnThinkingLevel && { nextTurnThinkingLevel }),
      }, record.localFiles.map(item => item.file))
      return finish(id, revision)
    }
    if (conversationId === undefined) {
      const request = pending?.kind === 'create' ? pending : { kind: 'create' as const, requestId: newStandbyRequestId(), submitRequestId: newStandbyRequestId(), init }
      updateStandbyDraft(key, { pendingRequest: request })
      if (stale()) return 'stale'
      inFlight = request
      const created = await deps.create(request.init)
      if (stale()) return 'stale'
      inFlight = undefined
      conversationId = created.id
      const anchor = { scope, nodeId: created.nodeId ?? 'local', cwd: created.cwd }
      updateStandbyDraft(key, { conversationId, anchor, pendingRequest: undefined, submitRequestId: request.submitRequestId })
      if (stale()) return 'stale'
      deps.onCreated?.(created.profileId)
      // Project defaults may have changed while the server was creating the conversation.
      if (workspaceReferencesChanged(references, anchor)) {
        throw new Error(t('composer.standby.workspaceChanged'))
      }
    }
    const id = conversationId
    // Recheck mutable ownership and providers immediately before each write, including retries.
    if (stale()) return 'stale'
    if (!replay && record.thinkingLevel && !record.thinkingLevelSynced) {
      if (!ready()) return 'stale'
      await deps.patchThinkingLevel(id, record.thinkingLevel)
      if (stale()) return 'stale'
      updateStandbyDraft(key, { thinkingLevelSynced: getStandbyDraft(key).thinkingLevel === record.thinkingLevel })
    }
    for (const local of replay ? [] : record.localFiles) {
      if (!ready()) return 'stale'
      const meta = await deps.upload(id, local.file)
      if (stale()) return 'stale'
      if (meta?.conversationId !== id || !normalizeDroppedArtifact(meta)) throw new CoreRpcError('invalid_response', 'Invalid upload response', 502)
      const current = getStandbyDraft(key)
      if (current.conversationId !== id || !current.localFiles.includes(local)) return 'stale'
      const edited = current.localFiles !== remaining || current.uploaded !== uploaded
      remaining = current.localFiles.filter(item => item !== local)
      uploaded = [...current.uploaded, uploadedAttachment(meta)]
      updateStandbyDraft(key, { localFiles: remaining, uploaded })
      if (edited) return 'stale'
    }
    if (!ready()) return 'stale'
    const meta = scopeKey && membership ? { ...inputMeta, [scopeKey]: membership } : inputMeta
    const request = replay ?? {
      kind: 'submit' as const, requestId: getStandbyDraft(key).submitRequestId ?? newStandbyRequestId(), conversationId: id,
      ...(draft.text !== text && { draftText: draft.text }),
      payload: {
        ...composerInput({ text, references }, uploaded, { model: record.nextTurnModel, thinkingLevel: record.nextTurnThinkingLevel }),
        ...(meta && Object.keys(meta).length > 0 && { meta }),
      },
    }
    const submittedRevision = submittedRevisions.get(request) ?? ((request.draftText ?? text) === draft.text ? revision : undefined)
    if (submittedRevision) submittedRevisions.set(request, submittedRevision)
    updateStandbyDraft(key, { pendingRequest: request })
    if (stale()) return 'stale'
    inFlight = request
    const result = await deps.submit(id, request.payload)
    if (stale()) return 'stale'
    inFlight = undefined
    if (coordinate.purpose && result?.status === 'handled') {
      updateStandbyDraft(key, { pendingRequest: undefined, submitRequestId: undefined })
      throw new Error(t('composer.standby.inputHandled'))
    }
    return finish(id, submittedRevision)
  } catch (err) {
    if (stale()) return 'stale'
    // A transport failure, timeout or gateway error says nothing about whether the write committed.
    const rejected = inFlight && confirmedRejection(err)
    updateStandbyDraft(key, { error: errorText(err), ...(rejected && { pendingRequest: undefined, submitRequestId: undefined }) })
    if (action) {
      if (!deps.isStillViewing()) deps.notifyError(action.label, err)
      return 'failed'
    }
    const title = inFlight && !rejected ? t('conv.edit.resultUnknown', { path: '' })
      : t(conversationId !== undefined ? 'composer.standby.sendFailedRetryTitle' : 'composer.standby.createFailedTitle')
    deps.notifyError(title, err, conversationId)
    return 'failed'
  } finally {
    if (!stale()) {
      deps.discardIfClosed?.()
      if (!stale()) updateStandbyDraft(key, { sending: false })
    }
  }
}
