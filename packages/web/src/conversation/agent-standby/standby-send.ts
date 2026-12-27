import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { SubmitInputPayload } from '../../lib/api.js'
import {
  DEFAULT_PROFILE_ID, CORE_CONVERSATION_GROUPS, CORE_CONVERSATION_REF_PROVIDER,
  CORE_SELECTION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, type PublicArtifactMetadata, type ContextReference, type ConversationInit,
  type ConversationSummary, type DraftScope, type Profile,
} from '@helmx/protocol/browser'
import type { ConversationDraftAction } from '@helmx/plugin-client'
import { errorText } from '../../lib/error-text.js'
import { composerInput, textRevision, uploadedAttachment } from '../composer-model.js'
import { contextReferenceKey, mergeContextReferences } from '../context-references.js'
import {
  resolveStandbyDraft, standbyEnvError, type StandbyModelDefaultEnv, resolveStandbyDefaultEnv,
  buildStandbyCreateInit,
} from './standby-model.js'
import {
  type StandbyDraftState, type StandbyCoordinate, standbyDraftKey, getStandbyDraft, updateStandbyDraft,
  beginStandbySend, clearStandbyDraft, unanchored,
} from './standby-drafts.js'

export interface StandbySendDeps {
  action?: ConversationDraftAction
  assertIndependent: (conversationId: number) => Promise<void>
  isProviderActive: (pluginId: string) => boolean
  isScopeAvailable: (scope: DraftScope) => boolean
  create: (init: ConversationInit) => Promise<ConversationSummary>
  patchThinkingLevel: (conversationId: number, thinkingLevel: string) => Promise<unknown>
  upload: (conversationId: number, file: File) => Promise<PublicArtifactMetadata>
  submit: (conversationId: number, payload: Pick<SubmitInputPayload, 'text' | 'model' | 'thinkingLevel' | 'meta' | 'attachments' | 'references'>) => Promise<unknown>
  notifyError: (title: string, err: unknown, conversationId?: number) => void
  notifySentInBackground: (conversationId: number) => void
  navigateToConversation: (conversationId: number) => void
  isStillViewing: () => boolean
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
  if (!scope) return
  if (!deps.isScopeAvailable(scope)) throw new Error(`${t('shell.nav.targetNotReady')} · ${scope.pluginId}`)
  if (meta && Object.hasOwn(meta, scope.pluginId)) {
    throw new Error(`${t('shell.nav.invalidTarget')} · draftScope / inputMeta conflict (${scope.pluginId})`)
  }
}

function settleDraft(key: string, submitted: StandbyDraftState, revision: symbol, refs: ContextReference[]): boolean {
  const current = getStandbyDraft(key)
  const textUnchanged = textRevision(current) === revision
  const sentRefs = new Set(refs.map(contextReferenceKey))
  const references = current.references.filter(ref => !sentRefs.has(contextReferenceKey(ref)))
  const sentFiles = new Set(submitted.localFiles.map(file => file.key))
  const localFiles = current.localFiles.filter(file => !sentFiles.has(file.key))
  if (textUnchanged && !references.length && !localFiles.length) {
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
  modelDefaultEnv?: StandbyModelDefaultEnv,
  modelPreflight?: StandbySendModelPreflight,
  profile?: Pick<Profile, 'nodeId' | 'cwd'>,
): Promise<StandbySendResult> {
  const { profileId, draftScope: scope } = coordinate
  const independent = !scope && !coordinate.purpose && profileId === DEFAULT_PROFILE_ID
  const key = standbyDraftKey(coordinate)
  const record = resolveStandbyDraft(getStandbyDraft(key), coordinate)
  const payload = record.text.trim()
  const merged = mergeContextReferences([], record.references)
  const references = merged.references
  const { action } = deps
  if (payload === '' && (action || (!record.localFiles.length && !record.uploaded.length && !references.length))) return 'invalid'
  if (record.sending) return 'busy'
  const envErr = standbyEnvError(record, t)
  if (envErr !== null) {
    deps.notifyError(t('composer.standby.fixEnvFirst'), envErr)
    return 'invalid'
  }
  if (
    record.conversationId === undefined &&
    modelPreflight?.known === true &&
    !record.model && !modelPreflight.baselineModel && !record.nextTurnModel?.trim()
  ) {
    const message = t('composer.standby.noModelSelectedError')
    updateStandbyDraft(key, { error: message })
    deps.notifyError(t('composer.standby.noModelSelectedTitle'), message)
    return 'failed'
  }
  const stale = beginStandbySend(key)
  let conversationId = record.conversationId
  const finish = (id: number, submitted: StandbyDraftState, revision: symbol): StandbySendResult => {
    if (stale()) return 'stale'
    const cleared = settleDraft(key, submitted, revision, references)
    deps.onSubmitted?.({ conversationId: id, text: payload, references })
    if (cleared && deps.isStillViewing()) deps.navigateToConversation(id)
    else deps.notifySentInBackground(id)
    return 'sent'
  }
  try {
    const keys = new Set(references.map(contextReferenceKey))
    if (merged.overflow || record.references.some(ref => ref.quote && !keys.has(contextReferenceKey(ref)))) {
      throw new Error(t('composer.standby.invalidReferences'))
    }
    checkProviders(deps, t, scope, references, record.inputMeta)
    if (stale()) return 'stale'
    if (action) {
      const { model, thinkingLevel, nextTurnModel, nextTurnThinkingLevel } = record
      const environment = action.inheritedEnvironment ? undefined : resolveStandbyDefaultEnv(record, profile, modelDefaultEnv)
      const submitted = getStandbyDraft(key)
      const revision = textRevision(submitted)
      const id = await action.submit({
        text: payload, profileId, ...environment,
        ...(references.length && { references }), ...(model && { model }), ...(thinkingLevel && { thinkingLevel }),
        ...(nextTurnModel && { nextTurnModel }), ...(nextTurnThinkingLevel && { nextTurnThinkingLevel }),
      }, record.localFiles.map(item => item.file))
      return finish(id, submitted, revision)
    }
    if (conversationId === undefined) {
      const created = await deps.create(buildStandbyCreateInit(profileId, record, modelDefaultEnv, profile))
      if (stale()) return 'stale'
      conversationId = created.id
      updateStandbyDraft(key, { conversationId })
      deps.onCreated?.(created.profileId)
    }
    if (stale()) return 'stale'
    if (record.thinkingLevel && !record.thinkingLevelSynced) {
      if (independent) await deps.assertIndependent(conversationId)
      if (stale()) return 'stale'
      await deps.patchThinkingLevel(conversationId, record.thinkingLevel)
      if (stale()) return 'stale'
      updateStandbyDraft(key, { thinkingLevelSynced: true })
    }
    // A different window may have attached the conversation during the previous upload.
    for (const local of record.localFiles) {
      if (independent) await deps.assertIndependent(conversationId)
      if (stale()) return 'stale'
      const meta = await deps.upload(conversationId, local.file)
      if (stale()) return 'stale'
      const current = getStandbyDraft(key)
      updateStandbyDraft(key, {
        localFiles: current.localFiles.filter((i) => i.key !== local.key),
        uploaded: [...current.uploaded, uploadedAttachment(meta)],
      })
    }
    if (stale()) return 'stale'
    if (independent) await deps.assertIndependent(conversationId)
    if (stale()) return 'stale'
    const latest = getStandbyDraft(key)
    // Creation and uploads can outlive the plugin that owns this draft.
    const latestRefs = latest.references === record.references ? references : mergeContextReferences([], latest.references).references
    checkProviders(deps, t, scope, latestRefs, latest.inputMeta)
    if (latest.localFiles.length || latest.text !== record.text || latest.references !== record.references || latest.templateSession !== record.templateSession) return 'stale'
    const meta = scope ? { ...latest.inputMeta, [scope.pluginId]: { scopeId: scope.id } }
      : independent ? { ...latest.inputMeta, [CORE_CONVERSATION_GROUPS]: { scopeId: null } } : latest.inputMeta
    const submitted = textRevision(latest)
    await deps.submit(conversationId, {
      ...composerInput({ text: payload, references }, latest.uploaded, { model: latest.nextTurnModel, thinkingLevel: latest.nextTurnThinkingLevel }),
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
    })
    return finish(conversationId, latest, submitted)
  } catch (err) {
    if (stale()) return 'stale'
    updateStandbyDraft(key, { error: errorText(err) })
    if (action) {
      if (!deps.isStillViewing()) deps.notifyError(action.label, err)
      return 'failed'
    }
    deps.notifyError(t(conversationId !== undefined ? 'composer.standby.sendFailedRetryTitle' : 'composer.standby.createFailedTitle'), err, conversationId)
    return 'failed'
  } finally {
    if (!stale()) updateStandbyDraft(key, { sending: false })
  }
}
