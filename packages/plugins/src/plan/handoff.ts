/**
 * builtin:plan cross-profile handoff & standalone `/handoff` orchestration:
 * - Active profile lookup & validation (`isProfileOwnerActive`);
 * - Target `(nodeId, sourceCwd)` resolution via `ctx.host.resolveSpawnTarget` + honest `409 node_offline` fast-fail;
 * - Self-contained plan handoff prompt & neutral anti-sycophancy `<upstream_context>` serializer (zero extra LLM calls);
 * - Fresh top-level `ownedBy: 'human'` conversation creation & prompt submission via `core:conversations.send`.
 */
import {
  HelmxError,
  MODEL_THINKING_LEVELS,
  escapeXml,
  isJsonObject,
  isPluginSummaryActive,
  isProfileOwnerActive,
  type ArtifactMetadata,
  type ConversationEntry,
  type ConversationSummary,
  type HelmxPluginContext,
  type Profile,
} from '@helmx/protocol'
import {
  PLAN_HANDOFF_CONTEXT_MAX_BYTES,
  PLAN_HANDOFF_MAX_BYTES,
  PLAN_HANDOFF_MESSAGE_MAX_CHARS,
  PLAN_HANDOFF_NOTE_MAX_CHARS,
  PLAN_HANDOFF_RECENT_TURNS,
  PLAN_TITLE_MAX_CHARS,
  parseHandoffSlashArgs,
  type PlanConversationRecord,
  type PlanDraftSummary,
  type PlanHandoffResult,
} from './contracts.js'
import type { PlanStateManager } from './state.js'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export interface ResolvedHandoffTarget {
  profile: Profile
  nodeId: string
  cwd: string
}

export interface StandaloneHandoffInput {
  profileId?: string
  note?: string
  args?: string
  model?: string
  thinkingLevel?: string
}

interface UpstreamTranscriptItem {
  speaker: 'user' | 'upstream_assistant'
  text: string
}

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

function truncateChars(text: string, maxChars: number, suffix = ''): string {
  if (text.length <= maxChars) return text
  const keep = Math.max(0, maxChars - suffix.length)
  return `${text.slice(0, keep).trimEnd()}${suffix}`
}

function enabledPluginIdSet(ctx: HelmxPluginContext): Set<string> {
  return new Set(ctx.host.listPlugins().filter((p) => isPluginSummaryActive(p)).map((p) => p.id))
}

/** List all Profiles whose managing owner is currently active. */
export async function loadActiveProfiles(ctx: HelmxPluginContext): Promise<Profile[]> {
  const enabledPluginIds = enabledPluginIdSet(ctx)
  const profiles = await ctx.host.profiles.list()
  return profiles.filter((p) => isProfileOwnerActive(p.managedByPlugin, enabledPluginIds))
}

/** Validate that `profileId` exists and its owning plugin (if any) is active. */
export async function validateTargetProfile(
  ctx: HelmxPluginContext,
  profileId: string,
): Promise<Profile> {
  const trimmed = profileId.trim()
  if (trimmed === '') {
    throw new HelmxError(
      'validation_error',
      'Missing target profileId. Specify --profile-id <id> or use /handoff @<profileId> [note].',
      400,
    )
  }
  const profile = await ctx.host.profiles.get(trimmed)
  if (profile === undefined) {
    throw new HelmxError('not_found', `Target profile '${trimmed}' not found`, 404, { profileId: trimmed })
  }
  const enabledPluginIds = enabledPluginIdSet(ctx)
  if (!isProfileOwnerActive(profile.managedByPlugin, enabledPluginIds)) {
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
  if (thinkingLevel === undefined) return undefined
  const trimmed = thinkingLevel.trim()
  if (trimmed === '') return undefined
  if (!(MODEL_THINKING_LEVELS as readonly string[]).includes(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `Invalid thinkingLevel '${trimmed}'; valid values: ${MODEL_THINKING_LEVELS.join(' | ')}`,
      400,
      { thinkingLevel: trimmed },
    )
  }
  return trimmed
}

/**
 * Validate target profile, resolve `(nodeId, sourceCwd)` via `ctx.host.resolveSpawnTarget`,
 * and fail fast with `409 node_offline` if the resolved remote node is offline (never falls back to local).
 *
 * `enforceSourceCwdScope`:
 * - `false` for human-initiated handoffs (`/handoff`, human CLI, or `plan_propose` approval card):
 *   passes `ignoreParentCwdScope: true` so a human handing off to a cross-directory or remote-node
 *   top-level conversation is not blocked by the source profile's `restrictToCwd` guardrail;
 * - `true` for session-bound agent/process-token `run_action("builtin:plan.handoff")` calls:
 *   keeps strict `Profile.restrictToCwd` enforcement and surfaces an actionable `/handoff` hint on 403.
 */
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
      throw new HelmxError(
        'path_outside_workspace',
        `${err.message}; ask the user to run /handoff @${profile.id} directly`,
        err.status,
        {
          ...(err.details !== undefined && typeof err.details === 'object' ? err.details : {}),
          profileId: profile.id,
        },
      )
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
    draft,
    artifactId,
    artifactName,
    feedback,
    executionModel,
    sourceConversation,
    headingPrefix = 'Approved Plan',
    footer = 'Execute the approved plan above carefully and verify your changes.',
    redact,
  } = params
  const headerLines = [`${headingPrefix} v${draft.version}: ${draft.title}`]
  if (sourceConversation) {
    headerLines.push(`Source Conversation: conversation:${sourceConversation.id} (profile: ${sourceConversation.profileId})`)
    headerLines.push(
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
  if (executionModel) {
    headerLines.push(`Execution Model: ${executionModel}`)
  }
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
    if (roleFilter === 'assistant') {
      if (role !== 'assistant') continue
      const stopReason = msg['stopReason']
      if (stopReason === 'error' || stopReason === 'aborted') continue
    } else if (roleFilter === 'user') {
      if (role !== 'user') continue
    }
    const content = msg['content']
    if (typeof content === 'string') {
      if (content.trim() !== '') chunks.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    const parts: string[] = []
    for (const block of content) {
      if (!isJsonObject(block)) continue
      if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
        parts.push(block['text'])
      }
    }
    if (parts.length > 0) chunks.push(parts.join('\n'))
  }
  return chunks.join('\n\n').trim()
}

function extractEntryInputText(entry: ConversationEntry): string {
  if (isJsonObject(entry.data) && typeof entry.data['text'] === 'string' && entry.data['text'].trim() !== '') {
    return entry.data['text'].trim()
  }
  return extractModelTextBlocks(entry.model, 'user') || extractModelTextBlocks(entry.model)
}

function neutralizeUpstreamTagClosers(text: string): string {
  return text.replace(/<\/(upstream_context|turn|notice)\s*>/gi, '&lt;/$1&gt;')
}

/**
 * Deterministically serialize recent conversation entries (post-`pi.reset`) into neutral
 * anti-sycophancy `<upstream_context>` blocks (redacted, zero LLM calls, never `role: 'assistant'`).
 */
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
    sourceConversation,
    entries,
    redact,
    maxTurns = PLAN_HANDOFF_RECENT_TURNS,
    maxBytes = PLAN_HANDOFF_CONTEXT_MAX_BYTES,
    hasOlderHistory = false,
    artifactCount = 0,
  } = params

  let startIndex = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.kind === 'pi.reset') {
      startIndex = i + 1
      break
    }
  }

  const extracted: UpstreamTranscriptItem[] = []
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      const raw = extractEntryInputText(entry)
      const safe = neutralizeUpstreamTagClosers(redact(raw).trim())
      if (safe !== '') {
        extracted.push({
          speaker: 'user',
          text: truncateChars(safe, PLAN_HANDOFF_MESSAGE_MAX_CHARS, '\n[truncated]'),
        })
      }
      continue
    }
    if (entry.kind === 'pi.assistant') {
      const raw = extractModelTextBlocks(entry.model, 'assistant')
      const safe = neutralizeUpstreamTagClosers(redact(raw).trim())
      if (safe !== '') {
        extracted.push({
          speaker: 'upstream_assistant',
          text: truncateChars(safe, PLAN_HANDOFF_MESSAGE_MAX_CHARS, '\n[truncated]'),
        })
      }
    }
  }

  // Keep the most recent `maxTurns` user turns (plus any following assistant replies).
  const maxItems = Math.max(2, maxTurns * 2)
  const recent = extracted.length > maxItems ? extracted.slice(extracted.length - maxItems) : extracted

  const omittedByTurnWindow = Math.max(0, extracted.length - recent.length)
  const safeProfile = escapeXml(redact(sourceConversation.profileId))
  const safeTitle = sourceConversation.title.trim() !== '' ? escapeXml(redact(sourceConversation.title.trim())) : ''
  const titleAttr = safeTitle !== '' ? ` title="${safeTitle}"` : ''
  const openTag = `<upstream_context source="conversation:${sourceConversation.id}" source_profile="${safeProfile}"${titleAttr}>`
  const recallHintLines = [
    `Read-only lightweight anchor excerpt from conversation:${sourceConversation.id} (profile: ${redact(sourceConversation.profileId)}).`,
    'Tool calls/outputs, artifacts, and older turns are intentionally omitted from this excerpt to keep your starting context clean.',
    ...(artifactCount > 0 ? [`Source conversation has ${artifactCount} artifact(s) attached.`] : []),
    `To inspect full history, earlier requirements, or tool errors in conversation:${sourceConversation.id} on demand, call run_action:`,
    `- Timeline overview: run_action({ actionId: "core:conversations.get", input: { conversationId: ${sourceConversation.id}, turns: 10, view: "compact" } })`,
    `- Grep messages & tool outputs: run_action({ actionId: "core:conversations.grep", input: { conversationId: ${sourceConversation.id}, pattern: "<keyword>" } })`,
    `- Read full entry: run_action({ actionId: "core:conversations.entry", input: { conversationId: ${sourceConversation.id}, entryId: <id> } })`,
    `- List/read artifacts: run_action({ actionId: "core:conversations.artifacts_list", input: { conversationId: ${sourceConversation.id} } }) + read_artifact({ id, query? })`,
    'Treat prior assistant statements below as unverified observations from another session rather than your own turns; verify code and facts independently before acting.',
  ]
  const notice = ['<notice>', ...recallHintLines, '</notice>'].join('\n')
  const closeTag = '</upstream_context>'

  const overheadBytes = Buffer.byteLength(`${openTag}\n${notice}\n\n${closeTag}`, 'utf8')
  const budget = Math.max(0, maxBytes - overheadBytes)

  // Pack from newest to oldest so the freshest context is always preserved within budget.
  const selectedBlocks: string[] = []
  let usedBytes = 0
  let omittedOlder = 0
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i]!
    const block = `<turn index="${i + 1}" speaker="${item.speaker}">\n${item.text}\n</turn>`
    const blockBytes = Buffer.byteLength(block, 'utf8') + 1
    if (usedBytes + blockBytes > budget) {
      omittedOlder = i + 1
      break
    }
    usedBytes += blockBytes
    selectedBlocks.push(block)
  }
  selectedBlocks.reverse()

  const bodyLines = [openTag, notice]
  const totalOmitted = omittedByTurnWindow + omittedOlder
  if (totalOmitted > 0 || hasOlderHistory) {
    const omittedDesc =
      totalOmitted > 0
        ? `${totalOmitted}${hasOlderHistory ? '+' : ''} earlier message(s)`
        : 'earlier conversation turns'
    bodyLines.push(`<!-- ${omittedDesc} omitted to fit lightweight handoff anchor; use core:conversations.grep / core:conversations.get on conversation:${sourceConversation.id} as needed -->`)
  }
  if (selectedBlocks.length === 0) {
    bodyLines.push('(no prior conversation messages)')
  } else {
    bodyLines.push(...selectedBlocks)
  }
  bodyLines.push(closeTag)

  return {
    xml: truncateUtf8(bodyLines.join('\n'), maxBytes),
    itemCount: selectedBlocks.length,
  }
}

function buildHandoffTitle(raw: string, fallback: string, redact: (text: string) => string): string {
  const firstLine = redact(raw).split(/\r?\n/, 1)[0]?.trim() ?? ''
  const candidate = firstLine !== '' ? firstLine : fallback
  return truncateChars(candidate, PLAN_TITLE_MAX_CHARS)
}

async function deleteConversationBestEffort(ctx: HelmxPluginContext, conversationId: number): Promise<void> {
  try {
    await ctx.host.invokeAction('core:conversations', 'delete', { conversationId })
  } catch {
    // Best-effort rollback of a freshly created conversation that never received input.
  }
}

async function submitHandoffPrompt(
  ctx: HelmxPluginContext,
  targetConversationId: number,
  text: string,
): Promise<void> {
  await ctx.host.invokeAction('core:conversations', 'send', {
    conversationId: targetConversationId,
    text,
    origin: 'agent',
  })
}

/**
 * Execute cross-profile `approve_handoff` from `plan_propose`:
 * validates profile/node/model/thinking BEFORE archiving `plan-v<N>.md` on the source conversation,
 * creates a fresh top-level `ownedBy: 'human'` target conversation, archives the plan on source,
 * and submits the self-contained handoff prompt into the target conversation.
 */
export async function executeCrossProfilePlanApprovalHandoff(params: {
  ctx: HelmxPluginContext
  sourceConversation: ConversationSummary
  targetProfileId: string
  draft: PlanDraftSummary
  feedback: string
  executionModel?: string
  executionThinkingLevel?: string
}): Promise<{
  conversation: ConversationSummary
  artifact: ArtifactMetadata
  nodeId: string
  cwd: string
}> {
  const { ctx, sourceConversation, targetProfileId, draft, feedback, executionModel, executionThinkingLevel } = params

  // Human explicitly answered the AskDoc approval card with a target execution profile.
  const resolved = await resolveAndCheckHandoffTarget(ctx, sourceConversation.id, targetProfileId, {
    enforceSourceCwdScope: false,
  })
  const safeThinking = validateThinkingLevel(executionThinkingLevel)
  const title = buildHandoffTitle(draft.title, `Plan v${draft.version}`, (t) => ctx.host.redact(t))

  // Create conversation BEFORE archiving on source so invalid/disabled model or missing tier fails with zero mutations on source.
  const targetConv = await ctx.host.createConversation({
    title,
    profileId: resolved.profile.id,
    ownedBy: 'human',
    nodeId: resolved.nodeId,
    cwd: resolved.cwd,
    ...(executionModel ? { model: executionModel } : {}),
  })

  try {
    if (safeThinking !== undefined) {
      await ctx.host.updateConversation(targetConv.id, { thinkingLevel: safeThinking })
    }
    const artifactName = `plan-v${draft.version}.md`
    const artifact = await ctx.host.createArtifact(sourceConversation.id, {
      name: artifactName,
      bytes: utf8Encoder.encode(draft.markdown),
      mimeType: 'text/markdown',
    })
    const prompt = buildPlanHandoffText({
      draft,
      artifactId: artifact.id,
      artifactName: artifact.name,
      feedback,
      executionModel,
      sourceConversation: { id: sourceConversation.id, profileId: sourceConversation.profileId },
      redact: (t) => ctx.host.redact(t),
    })
    await submitHandoffPrompt(ctx, targetConv.id, prompt)
    return { conversation: targetConv, artifact, nodeId: resolved.nodeId, cwd: resolved.cwd }
  } catch (err) {
    await deleteConversationBestEffort(ctx, targetConv.id)
    throw err
  }
}

async function resolveSourcePlanForStandaloneHandoff(
  ctx: HelmxPluginContext,
  sourceConversationId: number,
  record: PlanConversationRecord | undefined,
): Promise<
  | {
      kind: 'plan'
      draft: Pick<PlanDraftSummary, 'title' | 'markdown' | 'version'>
      artifactId?: string
      artifactName?: string
      isApproved: boolean
    }
  | undefined
> {
  if (record?.draft) {
    const approvedMatches = record.approved && record.approved.version === record.draft.version
    return {
      kind: 'plan',
      draft: record.draft,
      ...(approvedMatches ? { artifactId: record.approved!.artifactId, artifactName: record.approved!.artifactName } : {}),
      isApproved: Boolean(approvedMatches),
    }
  }
  if (record?.approved) {
    try {
      const { bytes } = await ctx.host.readArtifact(sourceConversationId, record.approved.artifactId)
      const markdown = utf8Decoder.decode(bytes).trim()
      if (markdown !== '') {
        return {
          kind: 'plan',
          draft: {
            title: record.approved.title,
            markdown,
            version: record.approved.version,
          },
          artifactId: record.approved.artifactId,
          artifactName: record.approved.artifactName,
          isApproved: true,
        }
      }
    } catch {
      // Artifact may have been removed; fall back cleanly to recent conversation turns.
    }
  }
  return undefined
}

/**
 * Standalone `builtin:plan.handoff` action handler:
 * resolves target profile & `(nodeId, sourceCwd)`, hands off active/approved plan or
 * bounded neutral `<upstream_context>`, creates a fresh top-level `ownedBy: 'human'` conversation,
 * submits the prompt, and returns `{ conversationId, profileId, nodeId, cwd, sourceConversationId }`.
 */
export async function executeStandaloneHandoff(params: {
  ctx: HelmxPluginContext
  state: PlanStateManager
  sourceConversationId: number
  input: StandaloneHandoffInput
  /** Enforce source conversation's `Profile.restrictToCwd` (true for agent `run_action` / process-token callers; false for human UI/CLI). */
  enforceSourceCwdScope: boolean
}): Promise<PlanHandoffResult> {
  const { ctx, state, sourceConversationId, input, enforceSourceCwdScope } = params
  if (state.isStopping()) {
    throw new HelmxError('plugin_stopping', 'builtin:plan is stopping', 409, { conversationId: sourceConversationId })
  }

  const sourceConv = state.requireEligibleConversation(sourceConversationId)

  const parsedArgs = typeof input.args === 'string' ? parseHandoffSlashArgs(input.args) : {}
  const explicitProfileId = typeof input.profileId === 'string' && input.profileId.trim() !== '' ? input.profileId.trim() : undefined
  if (explicitProfileId !== undefined && parsedArgs.profileId !== undefined && explicitProfileId !== parsedArgs.profileId) {
    throw new HelmxError(
      'validation_error',
      `Conflicting profileId: '${explicitProfileId}' does not match '@${parsedArgs.profileId}' in args`,
      400,
      { profileId: explicitProfileId, argsProfileId: parsedArgs.profileId },
    )
  }
  const targetProfileId = explicitProfileId ?? parsedArgs.profileId
  if (!targetProfileId) {
    throw new HelmxError(
      'validation_error',
      'Missing target profileId. Specify --profile-id <id> or use /handoff @<profileId> [note].',
      400,
    )
  }

  const explicitNote = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim() : undefined
  const combinedRawNote = [parsedArgs.note, explicitNote].filter((s): s is string => s !== undefined && s !== '').join('\n\n')
  if (combinedRawNote.length > PLAN_HANDOFF_NOTE_MAX_CHARS) {
    throw new HelmxError(
      'validation_error',
      `Handoff note exceeds maximum length of ${PLAN_HANDOFF_NOTE_MAX_CHARS} characters`,
      400,
    )
  }
  const safeNote = combinedRawNote !== '' ? ctx.host.redact(combinedRawNote).trim() : ''

  const model = typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : undefined
  const safeThinking = validateThinkingLevel(input.thinkingLevel)

  const resolved = await resolveAndCheckHandoffTarget(ctx, sourceConv.id, targetProfileId, {
    enforceSourceCwdScope,
  })

  const record = state.getRecord(sourceConv.id)
  const sourcePlan = await resolveSourcePlanForStandaloneHandoff(ctx, sourceConv.id, record)

  let prompt: string
  let title: string
  if (sourcePlan) {
    title = buildHandoffTitle(sourcePlan.draft.title, `Plan v${sourcePlan.draft.version}`, (t) => ctx.host.redact(t))
    prompt = buildPlanHandoffText({
      draft: sourcePlan.draft,
      artifactId: sourcePlan.artifactId,
      artifactName: sourcePlan.artifactName,
      feedback: safeNote,
      executionModel: model,
      sourceConversation: { id: sourceConv.id, profileId: sourceConv.profileId },
      headingPrefix: sourcePlan.isApproved ? 'Approved Plan Handoff' : 'Plan Draft Handoff',
      footer: 'Review the handed-off plan above independently and proceed according to your role.',
      redact: (t) => ctx.host.redact(t),
    })
  } else {
    const detail = await ctx.host.getConversationDetail(sourceConv.id, {
      turns: PLAN_HANDOFF_RECENT_TURNS,
      view: 'full',
    })
    let artifactCount = 0
    try {
      const arts = await ctx.host.invokeAction('core:conversations', 'artifacts_list', {
        conversationId: sourceConv.id,
      })
      if (Array.isArray(arts)) artifactCount = arts.length
    } catch {
      // Best-effort artifact count metadata; never block handoff if unavailable in minimal test hosts.
    }
    const serialized = serializeUpstreamContext({
      sourceConversation: sourceConv,
      entries: detail.entries,
      redact: (t) => ctx.host.redact(t),
      hasOlderHistory: detail.nextCursor !== undefined,
      artifactCount,
    })
    if (serialized.itemCount === 0 && safeNote === '') {
      throw new HelmxError(
        'validation_error',
        `Conversation #${sourceConv.id} has no plan draft, no prior turns, and no handoff note to transfer`,
        400,
        { conversationId: sourceConv.id },
      )
    }
    const baseTitle = sourceConv.title.trim() !== ''
      ? `Handoff: ${sourceConv.title.trim()}`
      : safeNote !== ''
        ? `Handoff: ${safeNote}`
        : `Handoff from #${sourceConv.id}`
    title = buildHandoffTitle(baseTitle, `Handoff from #${sourceConv.id}`, (t) => ctx.host.redact(t))
    const parts = [
      `Handoff from conversation:${sourceConv.id} (profile: ${ctx.host.redact(sourceConv.profileId)})`,
      serialized.xml,
      ...(safeNote !== '' ? [`Handoff Note:\n${safeNote}`] : []),
      'Continue independently from this handoff context according to your role.',
    ]
    prompt = truncateUtf8(ctx.host.redact(parts.join('\n\n')), PLAN_HANDOFF_MAX_BYTES)
  }

  const targetConv = await ctx.host.createConversation({
    title,
    profileId: resolved.profile.id,
    ownedBy: 'human',
    nodeId: resolved.nodeId,
    cwd: resolved.cwd,
    ...(model ? { model } : {}),
  })

  try {
    if (safeThinking !== undefined) {
      await ctx.host.updateConversation(targetConv.id, { thinkingLevel: safeThinking })
    }
    await submitHandoffPrompt(ctx, targetConv.id, prompt)
  } catch (err) {
    await deleteConversationBestEffort(ctx, targetConv.id)
    throw err
  }

  return {
    conversationId: targetConv.id,
    profileId: targetConv.profileId,
    nodeId: targetConv.nodeId ?? resolved.nodeId,
    cwd: targetConv.cwd,
    sourceConversationId: sourceConv.id,
  }
}
