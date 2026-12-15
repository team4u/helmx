/**
 * builtin:plan cross-profile handoff & standalone `/handoff` orchestration.
 */
import {
  HelmxError, MODEL_THINKING_LEVELS, escapeXml, isJsonObject, isPluginSummaryActive, isProfileOwnerActive,
  type ArtifactMetadata, type ConversationEntry, type ConversationSummary, type HelmxPluginContext, type Profile,
} from '@helmx/protocol'
import {
  PLAN_HANDOFF_CONTEXT_MAX_BYTES, PLAN_HANDOFF_MAX_BYTES, PLAN_HANDOFF_MESSAGE_MAX_CHARS,
  PLAN_HANDOFF_NOTE_MAX_CHARS, PLAN_HANDOFF_RECENT_TURNS, PLAN_TITLE_MAX_CHARS, parseHandoffSlashArgs,
  type PlanConversationRecord, type PlanDraftSummary, type PlanHandoffResult,
} from './contracts.js'
import type { PlanStateManager } from './state.js'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export interface ResolvedHandoffTarget { profile: Profile; nodeId: string; cwd: string }
export interface StandaloneHandoffInput { profileId?: string; note?: string; args?: string; model?: string; thinkingLevel?: string }

/** Truncate UTF-8 text cleanly without splitting multi-byte sequences or surrogate pairs. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let end = 0
  let used = 0
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    used += bytes
    end += ch.length
  }
  return text.slice(0, end)
}

const truncateChars = (text: string, maxChars: number, suffix = ''): string =>
  text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`

const trimmedOpt = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const enabledPluginIdSet = (ctx: HelmxPluginContext): Set<string> =>
  new Set(ctx.host.listPlugins().filter((p) => isPluginSummaryActive(p)).map((p) => p.id))

/** List all Profiles whose managing owner is currently active. */
export async function loadActiveProfiles(ctx: HelmxPluginContext): Promise<Profile[]> {
  const enabledPluginIds = enabledPluginIdSet(ctx)
  return (await ctx.host.profiles.list()).filter((p) => isProfileOwnerActive(p.managedByPlugin, enabledPluginIds))
}

/** Validate that `profileId` exists and its owning plugin (if any) is active. */
export async function validateTargetProfile(ctx: HelmxPluginContext, profileId: string): Promise<Profile> {
  const trimmed = profileId.trim()
  if (trimmed === '') {
    throw new HelmxError('validation_error', 'Missing target profileId. Specify --profile-id <id> or use /handoff @<profileId> [note].', 400)
  }
  const profile = await ctx.host.profiles.get(trimmed)
  if (profile === undefined) throw new HelmxError('not_found', `Target profile '${trimmed}' not found`, 404, { profileId: trimmed })
  if (!isProfileOwnerActive(profile.managedByPlugin, enabledPluginIdSet(ctx))) {
    throw new HelmxError(
      'profile_inactive',
      `Target profile '${trimmed}' is inactive because its owning plugin '${profile.managedByPlugin ?? ''}' is disabled`,
      400,
      { profileId: trimmed, managedByPlugin: profile.managedByPlugin },
    )
  }
  return profile
}

/** Validate optional thinking level against protocol `MODEL_THINKING_LEVELS`. */
export function validateThinkingLevel(thinkingLevel: string | undefined): string | undefined {
  const trimmed = trimmedOpt(thinkingLevel)
  if (trimmed !== undefined && !(MODEL_THINKING_LEVELS as readonly string[]).includes(trimmed)) {
    throw new HelmxError('validation_error', `Invalid thinkingLevel '${trimmed}'; valid values: ${MODEL_THINKING_LEVELS.join(' | ')}`, 400, { thinkingLevel: trimmed })
  }
  return trimmed
}

/** Validate target profile, resolve `(nodeId, sourceCwd)`, and fail fast with `409 node_offline` if remote node is offline. */
export async function resolveAndCheckHandoffTarget(
  ctx: HelmxPluginContext,
  sourceConversationId: number,
  targetProfileId: string,
  options: { enforceSourceCwdScope: boolean },
): Promise<ResolvedHandoffTarget> {
  const profile = await validateTargetProfile(ctx, targetProfileId)
  let target: { nodeId: string; sourceCwd: string; parentCwd: string | undefined }
  try {
    target = await ctx.host.resolveSpawnTarget({
      parentConversationId: sourceConversationId,
      profileId: profile.id,
      fork: false,
      ...(options.enforceSourceCwdScope ? {} : { ignoreParentCwdScope: true }),
    })
  } catch (err) {
    if (options.enforceSourceCwdScope && err instanceof HelmxError && err.code === 'path_outside_workspace') {
      throw new HelmxError('path_outside_workspace', `${err.message}; ask the user to run /handoff @${profile.id} directly`, err.status, {
        ...(err.details !== undefined && typeof err.details === 'object' ? err.details : {}),
        profileId: profile.id,
      })
    }
    throw err
  }
  if (target.nodeId !== 'local' && !ctx.host.nodeIpc.isOnline(target.nodeId)) {
    throw new HelmxError(
      'node_offline',
      `Target node '${target.nodeId}' for profile '${profile.id}' is offline; cannot hand off (refusing to fall back to local)`,
      409,
      { nodeId: target.nodeId, profileId: profile.id },
    )
  }
  return { profile, nodeId: target.nodeId, cwd: target.sourceCwd }
}

/** Build the self-contained plan handoff prompt (supports both in-place and cross-profile handoffs). */
export function buildPlanHandoffText(params: {
  draft: Pick<PlanDraftSummary, 'title' | 'markdown' | 'version'>
  artifactId?: string
  artifactName?: string
  feedback?: string
  executionModel?: string
  sourceConversation?: { id: number; profileId: string }
  headingPrefix?: string
  footer?: string
  redact: (text: string) => string
}): string {
  const {
    draft, artifactId, artifactName, feedback, executionModel, sourceConversation,
    headingPrefix = 'Approved Plan', footer = 'Execute the approved plan above carefully and verify your changes.', redact,
  } = params
  const headerLines = [`${headingPrefix} v${draft.version}: ${draft.title}`]
  if (sourceConversation) {
    headerLines.push(
      `Source Conversation: conversation:${sourceConversation.id} (profile: ${sourceConversation.profileId})`,
      `Source Recall: If you need earlier discussion, tool outputs/errors, or artifacts from conversation:${sourceConversation.id}, inspect on demand via run_action (core:conversations.get / core:conversations.grep / core:conversations.entry / core:conversations.artifacts_list + read_artifact).`,
    )
  }
  if (artifactName && artifactId) {
    headerLines.push(
      sourceConversation
        ? `Archived Plan Artifact: ${artifactName} (id: ${artifactId}, on conversation:${sourceConversation.id})`
        : `Artifact: ${artifactName} (id: ${artifactId})`,
    )
  }
  if (executionModel) headerLines.push(`Execution Model: ${executionModel}`)
  const header = headerLines.join('\n')
  const baseBody = `${header}\n\n${draft.markdown}\n\n${footer}`
  const trimmedFeedback = feedback?.trim() ?? ''
  if (!trimmedFeedback) return truncateUtf8(redact(baseBody), PLAN_HANDOFF_MAX_BYTES)

  const feedbackHeading = 'User Feedback:\n'
  const budget = PLAN_HANDOFF_MAX_BYTES - Buffer.byteLength(`${baseBody}\n\n${feedbackHeading}`, 'utf8')
  let safeFeedback = trimmedFeedback
  if (Buffer.byteLength(safeFeedback, 'utf8') > budget) {
    const marker = '\n[feedback truncated to fit 128 KiB handoff limit]'
    const markerBytes = Buffer.byteLength(marker, 'utf8')
    safeFeedback = budget > markerBytes ? `${truncateUtf8(safeFeedback, budget - markerBytes)}${marker}` : ''
  }
  const full = safeFeedback ? `${header}\n${feedbackHeading}${safeFeedback}\n\n${draft.markdown}\n\n${footer}` : baseBody
  return truncateUtf8(redact(full), PLAN_HANDOFF_MAX_BYTES)
}

function extractModelTextBlocks(model: unknown, roleFilter?: 'user' | 'assistant'): string {
  if (!Array.isArray(model)) return ''
  const chunks: string[] = []
  for (const msg of model) {
    if (!isJsonObject(msg)) continue
    const role = msg['role']
    if (roleFilter === 'assistant' && (role !== 'assistant' || msg['stopReason'] === 'error' || msg['stopReason'] === 'aborted')) continue
    if (roleFilter === 'user' && role !== 'user') continue
    const content = msg['content']
    if (typeof content === 'string') {
      if (content.trim() !== '') chunks.push(content)
    } else if (Array.isArray(content)) {
      const text = content
        .filter((b): b is Record<string, unknown> => isJsonObject(b) && b['type'] === 'text' && typeof b['text'] === 'string' && b['text'] !== '')
        .map((b) => b['text'] as string)
        .join('\n')
      if (text !== '') chunks.push(text)
    }
  }
  return chunks.join('\n\n').trim()
}

const extractEntryInputText = (entry: ConversationEntry): string =>
  (isJsonObject(entry.data) && trimmedOpt(entry.data['text'])) ||
  extractModelTextBlocks(entry.model, 'user') ||
  extractModelTextBlocks(entry.model)

const neutralizeUpstreamTagClosers = (text: string): string =>
  text.replace(/<\/(upstream_context|turn|notice)\s*>/gi, '&lt;/$1&gt;')

/** Deterministically serialize recent post-`pi.reset` entries into neutral `<upstream_context>` blocks. */
export function serializeUpstreamContext(params: {
  sourceConversation: Pick<ConversationSummary, 'id' | 'profileId' | 'title'>
  entries: ReadonlyArray<ConversationEntry>
  redact: (text: string) => string
  maxTurns?: number
  maxBytes?: number
  hasOlderHistory?: boolean
  artifactCount?: number
}): { xml: string; itemCount: number } {
  const {
    sourceConversation, entries, redact,
    maxTurns = PLAN_HANDOFF_RECENT_TURNS, maxBytes = PLAN_HANDOFF_CONTEXT_MAX_BYTES,
    hasOlderHistory = false, artifactCount = 0,
  } = params

  let startIndex = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.kind === 'pi.reset') { startIndex = i + 1; break }
  }

  const extracted: Array<{ speaker: 'user' | 'upstream_assistant'; text: string }> = []
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i]!
    const speaker =
      entry.kind === 'helmx.input' || entry.kind === 'pi.user' ? 'user' : entry.kind === 'pi.assistant' ? 'upstream_assistant' : undefined
    if (!speaker) continue
    const raw = speaker === 'user' ? extractEntryInputText(entry) : extractModelTextBlocks(entry.model, 'assistant')
    const safe = neutralizeUpstreamTagClosers(redact(raw).trim())
    if (safe !== '') extracted.push({ speaker, text: truncateChars(safe, PLAN_HANDOFF_MESSAGE_MAX_CHARS, '\n[truncated]') })
  }

  const maxItems = Math.max(2, maxTurns * 2)
  const recent = extracted.length > maxItems ? extracted.slice(extracted.length - maxItems) : extracted
  const omittedByTurnWindow = Math.max(0, extracted.length - recent.length)
  const safeProfile = escapeXml(redact(sourceConversation.profileId))
  const safeTitle = sourceConversation.title.trim() ? escapeXml(redact(sourceConversation.title.trim())) : ''
  const openTag = `<upstream_context source="conversation:${sourceConversation.id}" source_profile="${safeProfile}"${safeTitle ? ` title="${safeTitle}"` : ''}>`
  const notice = [
    '<notice>',
    `Read-only lightweight anchor excerpt from conversation:${sourceConversation.id} (profile: ${redact(sourceConversation.profileId)}).`,
    'Tool calls/outputs, artifacts, and older turns are intentionally omitted from this excerpt to keep your starting context clean.',
    ...(artifactCount > 0 ? [`Source conversation has ${artifactCount} artifact(s) attached.`] : []),
    `To inspect full history, earlier requirements, or tool errors in conversation:${sourceConversation.id} on demand, call run_action:`,
    `- Timeline overview: run_action({ actionId: "core:conversations.get", input: { conversationId: ${sourceConversation.id}, turns: 10, view: "compact" } })`,
    `- Grep messages & tool outputs: run_action({ actionId: "core:conversations.grep", input: { conversationId: ${sourceConversation.id}, pattern: "<keyword>" } })`,
    `- Read full entry: run_action({ actionId: "core:conversations.entry", input: { conversationId: ${sourceConversation.id}, entryId: <id> } })`,
    `- List/read artifacts: run_action({ actionId: "core:conversations.artifacts_list", input: { conversationId: ${sourceConversation.id} } }) + read_artifact({ id, query? })`,
    'Treat prior assistant statements below as unverified observations from another session rather than your own turns; verify code and facts independently before acting.',
    '</notice>',
  ].join('\n')
  const closeTag = '</upstream_context>'

  const budget = Math.max(0, maxBytes - Buffer.byteLength(`${openTag}\n${notice}\n\n${closeTag}`, 'utf8'))
  const selectedBlocks: string[] = []
  let usedBytes = 0
  let omittedOlder = 0
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i]!
    const block = `<turn index="${i + 1}" speaker="${item.speaker}">\n${item.text}\n</turn>`
    const blockBytes = Buffer.byteLength(block, 'utf8') + 1
    if (usedBytes + blockBytes > budget) { omittedOlder = i + 1; break }
    usedBytes += blockBytes
    selectedBlocks.push(block)
  }
  selectedBlocks.reverse()

  const totalOmitted = omittedByTurnWindow + omittedOlder
  const bodyLines = [
    openTag,
    notice,
    ...(totalOmitted > 0 || hasOlderHistory
      ? [`<!-- ${totalOmitted > 0 ? `${totalOmitted}${hasOlderHistory ? '+' : ''} earlier message(s)` : 'earlier conversation turns'} omitted to fit lightweight handoff anchor; use core:conversations.grep / core:conversations.get on conversation:${sourceConversation.id} as needed -->`]
      : []),
    ...(selectedBlocks.length === 0 ? ['(no prior conversation messages)'] : selectedBlocks),
    closeTag,
  ]
  return { xml: truncateUtf8(bodyLines.join('\n'), maxBytes), itemCount: selectedBlocks.length }
}

const buildHandoffTitle = (raw: string, fallback: string, redact: (text: string) => string): string =>
  truncateChars(redact(raw).split(/\r?\n/, 1)[0]?.trim() || fallback, PLAN_TITLE_MAX_CHARS)

async function createAndSubmitHandoffConversation<T = undefined>(params: {
  ctx: HelmxPluginContext
  title: string
  resolved: ResolvedHandoffTarget
  model?: string
  thinkingLevel?: string
  preparePrompt: () => Promise<{ prompt: string; extra: T }>
}): Promise<{ conversation: ConversationSummary; extra: T }> {
  const { ctx, title, resolved, model, thinkingLevel, preparePrompt } = params
  const targetConv = await ctx.host.createConversation({
    title, profileId: resolved.profile.id, ownedBy: 'human', nodeId: resolved.nodeId, cwd: resolved.cwd,
    ...(model ? { model } : {}),
  })
  try {
    if (thinkingLevel !== undefined) await ctx.host.updateConversation(targetConv.id, { thinkingLevel })
    const { prompt, extra } = await preparePrompt()
    await ctx.host.invokeAction('core:conversations', 'send', { conversationId: targetConv.id, text: prompt, origin: 'agent' })
    return { conversation: targetConv, extra }
  } catch (err) {
    try { await ctx.host.invokeAction('core:conversations', 'delete', { conversationId: targetConv.id }) } catch { /* best-effort rollback */ }
    throw err
  }
}

/** Execute cross-profile `approve_handoff` from `plan_propose` (validates and creates target before archiving on source). */
export async function executeCrossProfilePlanApprovalHandoff(params: {
  ctx: HelmxPluginContext
  sourceConversation: ConversationSummary
  targetProfileId: string
  draft: PlanDraftSummary
  feedback: string
  executionModel?: string
  executionThinkingLevel?: string
}): Promise<{ conversation: ConversationSummary; artifact: ArtifactMetadata; nodeId: string; cwd: string }> {
  const { ctx, sourceConversation, targetProfileId, draft, feedback, executionModel, executionThinkingLevel } = params
  const redact = (t: string) => ctx.host.redact(t)
  const resolved = await resolveAndCheckHandoffTarget(ctx, sourceConversation.id, targetProfileId, { enforceSourceCwdScope: false })
  const safeThinking = validateThinkingLevel(executionThinkingLevel)
  const title = buildHandoffTitle(draft.title, `Plan v${draft.version}`, redact)

  const { conversation, extra: artifact } = await createAndSubmitHandoffConversation({
    ctx, title, resolved, model: executionModel, thinkingLevel: safeThinking,
    preparePrompt: async () => {
      const artifact = await ctx.host.createArtifact(sourceConversation.id, {
        name: `plan-v${draft.version}.md`, bytes: utf8Encoder.encode(draft.markdown), mimeType: 'text/markdown',
      })
      return {
        extra: artifact,
        prompt: buildPlanHandoffText({
          draft, artifactId: artifact.id, artifactName: artifact.name, feedback, executionModel,
          sourceConversation: { id: sourceConversation.id, profileId: sourceConversation.profileId }, redact,
        }),
      }
    },
  })
  return { conversation, artifact, nodeId: resolved.nodeId, cwd: resolved.cwd }
}

async function resolveSourcePlan(ctx: HelmxPluginContext, sourceConversationId: number, record: PlanConversationRecord | undefined) {
  if (record?.draft) {
    const approvedMatches = record.approved?.version === record.draft.version
    return {
      draft: record.draft,
      ...(approvedMatches ? { artifactId: record.approved!.artifactId, artifactName: record.approved!.artifactName } : {}),
      isApproved: Boolean(approvedMatches),
    }
  }
  if (!record?.approved) return undefined
  try {
    const markdown = utf8Decoder.decode((await ctx.host.readArtifact(sourceConversationId, record.approved.artifactId)).bytes).trim()
    if (markdown !== '') {
      return {
        draft: { title: record.approved.title, markdown, version: record.approved.version },
        artifactId: record.approved.artifactId,
        artifactName: record.approved.artifactName,
        isApproved: true,
      }
    }
  } catch { /* artifact may have been removed; fall back cleanly */ }
  return undefined
}

/** Standalone `builtin:plan.handoff` action handler. */
export async function executeStandaloneHandoff(params: {
  ctx: HelmxPluginContext
  state: PlanStateManager
  sourceConversationId: number
  input: StandaloneHandoffInput
  enforceSourceCwdScope: boolean
}): Promise<PlanHandoffResult> {
  const { ctx, state, sourceConversationId, input, enforceSourceCwdScope } = params
  if (state.isStopping()) throw new HelmxError('plugin_stopping', 'builtin:plan is stopping', 409, { conversationId: sourceConversationId })

  const redact = (t: string) => ctx.host.redact(t)
  const sourceConv = state.requireEligibleConversation(sourceConversationId)
  const parsedArgs = typeof input.args === 'string' ? parseHandoffSlashArgs(input.args) : {}
  const explicitProfileId = trimmedOpt(input.profileId)
  if (explicitProfileId !== undefined && parsedArgs.profileId !== undefined && explicitProfileId !== parsedArgs.profileId) {
    throw new HelmxError('validation_error', `Conflicting profileId: '${explicitProfileId}' does not match '@${parsedArgs.profileId}' in args`, 400, {
      profileId: explicitProfileId, argsProfileId: parsedArgs.profileId,
    })
  }
  const targetProfileId = explicitProfileId ?? parsedArgs.profileId
  if (!targetProfileId) {
    throw new HelmxError('validation_error', 'Missing target profileId. Specify --profile-id <id> or use /handoff @<profileId> [note].', 400)
  }

  const combinedRawNote = [parsedArgs.note, trimmedOpt(input.note)].filter((s): s is string => Boolean(s)).join('\n\n')
  if (combinedRawNote.length > PLAN_HANDOFF_NOTE_MAX_CHARS) {
    throw new HelmxError('validation_error', `Handoff note exceeds maximum length of ${PLAN_HANDOFF_NOTE_MAX_CHARS} characters`, 400)
  }
  const safeNote = combinedRawNote !== '' ? redact(combinedRawNote).trim() : ''
  const model = trimmedOpt(input.model)
  const safeThinking = validateThinkingLevel(input.thinkingLevel)
  const resolved = await resolveAndCheckHandoffTarget(ctx, sourceConv.id, targetProfileId, { enforceSourceCwdScope })
  const sourcePlan = await resolveSourcePlan(ctx, sourceConv.id, state.getRecord(sourceConv.id))

  let prompt: string
  let title: string
  if (sourcePlan) {
    title = buildHandoffTitle(sourcePlan.draft.title, `Plan v${sourcePlan.draft.version}`, redact)
    prompt = buildPlanHandoffText({
      draft: sourcePlan.draft, artifactId: sourcePlan.artifactId, artifactName: sourcePlan.artifactName,
      feedback: safeNote, executionModel: model,
      sourceConversation: { id: sourceConv.id, profileId: sourceConv.profileId },
      headingPrefix: sourcePlan.isApproved ? 'Approved Plan Handoff' : 'Plan Draft Handoff',
      footer: 'Review the handed-off plan above independently and proceed according to your role.',
      redact,
    })
  } else {
    const detail = await ctx.host.getConversationDetail(sourceConv.id, { turns: PLAN_HANDOFF_RECENT_TURNS, view: 'full' })
    let artifactCount = 0
    try {
      const arts = await ctx.host.invokeAction('core:conversations', 'artifacts_list', { conversationId: sourceConv.id })
      if (Array.isArray(arts)) artifactCount = arts.length
    } catch { /* best-effort metadata */ }
    const serialized = serializeUpstreamContext({
      sourceConversation: sourceConv, entries: detail.entries, redact, hasOlderHistory: detail.nextCursor !== undefined, artifactCount,
    })
    if (serialized.itemCount === 0 && safeNote === '') {
      throw new HelmxError(
        'validation_error',
        `Conversation #${sourceConv.id} has no plan draft, no prior turns, and no handoff note to transfer`,
        400,
        { conversationId: sourceConv.id },
      )
    }
    const baseTitle = sourceConv.title.trim() ? `Handoff: ${sourceConv.title.trim()}` : safeNote ? `Handoff: ${safeNote}` : `Handoff from #${sourceConv.id}`
    title = buildHandoffTitle(baseTitle, `Handoff from #${sourceConv.id}`, redact)
    prompt = truncateUtf8(
      redact([
        `Handoff from conversation:${sourceConv.id} (profile: ${redact(sourceConv.profileId)})`,
        serialized.xml,
        ...(safeNote !== '' ? [`Handoff Note:\n${safeNote}`] : []),
        'Continue independently from this handoff context according to your role.',
      ].join('\n\n')),
      PLAN_HANDOFF_MAX_BYTES,
    )
  }

  const { conversation: targetConv } = await createAndSubmitHandoffConversation({
    ctx, title, resolved, model, thinkingLevel: safeThinking,
    preparePrompt: async () => ({ prompt, extra: undefined }),
  })
  return {
    conversationId: targetConv.id,
    profileId: targetConv.profileId,
    nodeId: targetConv.nodeId ?? resolved.nodeId,
    cwd: targetConv.cwd,
    sourceConversationId: sourceConv.id,
  }
}
