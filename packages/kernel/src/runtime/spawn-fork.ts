import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import type { Harness } from '@earendil-works/pi-durable'
import { HelmxError, type AgentSpawnRequest } from '@helmx/protocol'
import { getSdkConversation } from './sdk-ids.js'
import { parseModelRef, resolveClampedThinkingLevel, type ModelRefParts, type ResolvedModelRef } from './models.js'

interface ForkAnchorContextMessage { role?: string; content?: unknown; toolCallId?: string }
interface ForkAnchorContextView { entries: ReadonlyArray<{ id: number | string }>; contributions: ReadonlyArray<ReadonlyArray<ForkAnchorContextMessage>> }

interface ForkModelAndThinkingInput {
  request: Pick<AgentSpawnRequest, 'fork' | 'model' | 'effort'>
  forkSameProfile: boolean
  profile: { model?: string; thinkingLevel?: string }
  parentSummary: { model?: string; thinkingLevel?: string; thinkingLevelOverride?: string } | undefined
  defaultModel: () => ModelRefParts & { tierThinkingLevel?: string }
  resolveModelRef?: (ref: string) => ResolvedModelRef
  defaultThinkingLevel?: () => string | undefined
  modelThinkingLevelOf?: (model: ModelRefParts) => string | undefined
  modelsForClamp?: Models
}

export function assertSpawnForkFields(request: Pick<AgentSpawnRequest, 'fork' | 'resume'>): void {
  if (request.fork !== undefined && typeof request.fork !== 'boolean') {
    throw new HelmxError('validation_error', `fork must be a boolean (received ${typeof request.fork})`, 400, { fork: request.fork })
  }
  if (request.fork === true && request.resume !== undefined) {
    throw new HelmxError('validation_error', 'fork and resume are mutually exclusive: cannot fork from parent conversation while resuming an existing sub-conversation', 400, { resume: request.resume })
  }
}

export function resolveForkMode(
  requestedProfileId: string | undefined, isFork: boolean | undefined, parentProfileId: string | undefined, defaultProfileId = 'assistant',
): { profileId: string; forkSameProfile: boolean } {
  const profileId = (requestedProfileId || undefined) ?? (isFork === true && parentProfileId !== undefined ? parentProfileId : defaultProfileId)
  return { profileId, forkSameProfile: isFork === true && profileId === parentProfileId }
}

export function resolveInheritedModelAndThinking(input: ForkModelAndThinkingInput) {
  const { request, forkSameProfile, profile, parentSummary, defaultModel, resolveModelRef, defaultThinkingLevel, modelThinkingLevelOf, modelsForClamp } = input
  const rawExplicit = request.model || undefined, rawProfile = profile.model || undefined, rawParent = parentSummary?.model || undefined
  const parentModel = rawParent ? parseModelRef(rawParent) : undefined
  const winningRaw = request.fork === true ? (rawExplicit ?? (forkSameProfile ? (rawParent ?? rawProfile) : (rawProfile ?? rawParent))) : (rawExplicit ?? rawProfile)
  const resolved: ReturnType<typeof defaultModel> = winningRaw ? (resolveModelRef ?? parseModelRef)(winningRaw) : defaultModel()
  const resolvedModel: ModelRefParts = { provider: resolved.provider, modelId: resolved.modelId }
  const tierThinking = resolved.tierThinkingLevel

  const sameModelAsParent = parentModel !== undefined && resolvedModel.provider === parentModel.provider && resolvedModel.modelId === parentModel.modelId
  const parentThinking = sameModelAsParent && parentSummary?.thinkingLevelOverride ? parentSummary.thinkingLevelOverride : undefined
  const perModelDefault = modelThinkingLevelOf?.(resolvedModel)
  const candidates = request.fork === true
    ? forkSameProfile
      ? [request.effort, tierThinking, parentThinking, perModelDefault, profile.thinkingLevel, defaultThinkingLevel?.()]
      : [request.effort, tierThinking, perModelDefault, profile.thinkingLevel, parentThinking, defaultThinkingLevel?.()]
    : [request.effort, tierThinking, perModelDefault, profile.thinkingLevel, defaultThinkingLevel?.()]
  const thinkingLevel = resolveClampedThinkingLevel({ candidates, models: modelsForClamp, modelRef: resolvedModel })
  const thinkingLevelOverride = request.effort !== undefined
    ? thinkingLevel
    : thinkingLevel && ((rawExplicit !== undefined && tierThinking !== undefined) || (forkSameProfile && sameModelAsParent && parentSummary?.thinkingLevelOverride !== undefined))
      ? thinkingLevel
      : undefined
  return { resolvedModel, createModelRef: `${resolvedModel.provider}/${resolvedModel.modelId}`, thinkingLevel, thinkingLevelOverride }
}

export function resolveInheritedModelOverride(requestModel: string | undefined, forkSameProfile: boolean, parentModelOverride: string | undefined): string | undefined {
  return requestModel ? requestModel : forkSameProfile ? parentModelOverride : undefined
}

export function selectCleanForkAnchorEntryId(view: ForkAnchorContextView): number | undefined {
  const len = Math.min(view.entries.length, view.contributions.length)
  // Only results after the last assistant message can settle its calls. Cut at the
  // entry boundary even if that entry also contributed earlier messages.
  let firstNonSystem = len
  let lastAssistant = len
  const pending = new Set<string>()
  for (let i = 0; i < len; i++) {
    for (const msg of view.contributions[i] ?? []) {
      if (!msg || typeof msg !== 'object') continue
      if (msg.role !== 'system' && firstNonSystem === len) firstNonSystem = i
      if (msg.role === 'assistant') {
        lastAssistant = i
        pending.clear()
        if (!Array.isArray(msg.content)) continue
        for (const block of msg.content) {
          if (block && typeof block === 'object' && block.type === 'toolCall' && typeof block.id === 'string') pending.add(block.id)
        }
      } else if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') pending.delete(msg.toolCallId)
    }
  }
  const cutIndex = pending.size ? lastAssistant : len
  if (firstNonSystem >= cutIndex) return undefined
  const rawId = view.entries[cutIndex - 1]!.id
  const entryId = typeof rawId === 'number' ? rawId : typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : Number.NaN
  return Number.isSafeInteger(entryId) && entryId > 0 ? entryId : undefined
}

export async function resolveCleanForkAnchor(harness: Harness, parentConversationId: number): Promise<number> {
  const conv = await getSdkConversation(harness, parentConversationId, BACKGROUND_CONTEXT)
  if (!conv) throw new HelmxError('not_found', `Parent conversation not found: ${parentConversationId}`, 404, { parentConversationId })
  const anchor = selectCleanForkAnchorEntryId(await conv.context(BACKGROUND_CONTEXT))
  if (anchor === undefined) {
    throw new HelmxError('fork_empty_history', 'Parent conversation has no completed forkable context entries yet; cannot fork', 409, { parentConversationId })
  }
  return anchor
}
