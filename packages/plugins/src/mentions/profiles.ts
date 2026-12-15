/**
 * Profile (`@` role mention) completion & bounded context-reference resolution for `builtin:mentions`.
 *
 * Security & honesty invariants:
 * - Strictly parses `profile:<profileId>` (rejecting whitespace, slashes, `..`, and control characters
 *   with `400 validation_error`);
 * - Fails explicitly when the referenced Profile does not exist (`404 not_found`) or when its
 *   `managedByPlugin` owner is inactive (`409 plugin_disabled`);
 * - Redacts display labels, hints, locations, and `SYSTEM.md` summaries via `SecretStash` and bounds
 *   resolved content within the caller's UTF-8 `maxBytes` budget;
 * - Provides explicit structured delegation directives while staying honest about turn-time tool
 *   restrictions (such as `/plan` read-only mode or subagent depth limits).
 */
import {
  HelmxError,
  isPluginSummaryActive,
  isProfileOwnerActive,
  type ComposerCompletionItem,
  type ContextReference,
  type ConversationSummary,
  type MaybePromise,
  type PluginSummary,
  type Profile,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'
import {
  describeHint,
  describePosition,
  extractSystemSummary,
  toCatalogEntry,
  type ProfileCatalogEntry,
} from './catalog.js'

export const PROFILE_REF_PREFIX = 'profile:' as const
const MAX_LABEL_LENGTH = 256
const MAX_HINT_LENGTH = 512
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WHITESPACE_RE = /\s/

export interface ProfileCompletionItem extends ComposerCompletionItem {
  hint: string
  icon: 'bot'
  reference: ContextReference & {
    hint: string
    icon: 'bot'
    target: string
  }
}

export interface ProfileContextResolverHost {
  getProfile(profileId: string): Promise<Profile | undefined>
  getProfileSystem(profileId: string): Promise<string>
  listPlugins(): MaybePromise<ReadonlyArray<PluginSummary>>
  collectDispatchToolNames(activePluginIds: ReadonlySet<string>): string[]
  redact: (text: string) => string
}

function sanitizeSingleLine(raw: string, fallback: string, maxLength: number): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
  const base = cleaned !== '' ? cleaned : fallback
  if (base.length <= maxLength) return base
  return `${base.slice(0, maxLength - 3)}...`
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + utf8Len > maxBytes) break
    bytes += utf8Len
    i += charLen
    cutIndex = i
  }
  return text.slice(0, cutIndex)
}

/**
 * Strictly parse a `builtin:mentions` profile reference ID (`profile:<profileId>`).
 * Rejects empty IDs, whitespace, path separators, traversal sequences, and control characters.
 */
export function parseProfileReferenceId(rawId: string): string {
  if (typeof rawId !== 'string' || CONTROL_CHAR_RE.test(rawId)) {
    throw new HelmxError(
      'validation_error',
      `invalid profile reference id '${String(rawId)}': expected 'profile:<profileId>'`,
      400,
      { id: rawId },
    )
  }
  const trimmed = rawId.trim()
  if (!trimmed.startsWith(PROFILE_REF_PREFIX)) {
    throw new HelmxError(
      'validation_error',
      `invalid profile reference id '${rawId}': expected 'profile:<profileId>'`,
      400,
      { id: rawId },
    )
  }
  const profileId = trimmed.slice(PROFILE_REF_PREFIX.length)
  if (
    profileId === '' ||
    WHITESPACE_RE.test(profileId) ||
    profileId.includes('/') ||
    profileId.includes('\\') ||
    profileId.includes('..')
  ) {
    throw new HelmxError(
      'validation_error',
      `invalid profile reference id '${rawId}': profileId must be non-empty without whitespace or path segments`,
      400,
      { id: rawId },
    )
  }
  return profileId
}

export function formatProfileMentionLabel(entry: Pick<ProfileCatalogEntry, 'id' | 'name'>): string {
  const name = entry.name.trim()
  return name !== '' && name !== entry.id ? `@${entry.id} · ${name}` : `@${entry.id}`
}

export function toProfileCompletionItem(
  entry: ProfileCatalogEntry,
  pluginId: string,
  redact: (text: string) => string = (text) => text,
): ProfileCompletionItem {
  const safeId = entry.id.trim()
  const label = sanitizeSingleLine(redact(formatProfileMentionLabel(entry)), `@${safeId}`, MAX_LABEL_LENGTH)
  const hint = sanitizeSingleLine(redact(describeHint(entry)), safeId, MAX_HINT_LENGTH)
  const refId = `${PROFILE_REF_PREFIX}${safeId}`
  const target = `agent:${safeId}`
  return {
    id: safeId,
    label,
    insertText: '',
    hint,
    icon: 'bot',
    reference: {
      provider: pluginId,
      id: refId,
      label,
      hint,
      icon: 'bot',
      target,
    },
  }
}

function formatDispatchToolGuidance(profileId: string, dispatchToolNames: readonly string[]): string {
  const hasSwarmDispatch = dispatchToolNames.includes('swarm_dispatch_worker')
  const hasSubagent = dispatchToolNames.includes('subagent')
  const hasWorkflow = dispatchToolNames.includes('SubagentWorkflow')
  const parts: string[] = []
  if (hasSubagent || hasWorkflow) {
    const names = [hasSubagent ? 'subagent' : null, hasWorkflow ? 'SubagentWorkflow' : null]
      .filter((n): n is string => n !== null)
      .join(' / ')
    parts.push(`${names} with agentType="${profileId}"`)
  }
  if (hasSwarmDispatch) {
    parts.push(`swarm_dispatch_worker with profileId="${profileId}"`)
  }
  for (const name of dispatchToolNames) {
    if (name !== 'subagent' && name !== 'SubagentWorkflow' && name !== 'swarm_dispatch_worker') {
      parts.push(`${name} targeting "${profileId}"`)
    }
  }
  return parts.join(' or ')
}

export async function resolveProfileContextReference(options: {
  reference: ContextReference
  conversation: ConversationSummary
  maxBytes: number
  signal?: AbortSignal
  host: ProfileContextResolverHost
}): Promise<ResolvedContextReferenceContent> {
  const { reference, conversation, maxBytes, signal, host } = options
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'Profile context reference resolution aborted', 499)
  }

  const profileId = parseProfileReferenceId(reference.id)
  const [profile, pluginSummaries] = await Promise.all([
    host.getProfile(profileId),
    host.listPlugins(),
  ])
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'Profile context reference resolution aborted', 499)
  }
  if (profile === undefined) {
    throw new HelmxError('not_found', `profile does not exist: ${profileId}`, 404, { profileId })
  }

  const activePluginIds = new Set(pluginSummaries.filter(isPluginSummaryActive).map((p) => p.id))
  if (!isProfileOwnerActive(profile.managedByPlugin, activePluginIds)) {
    throw new HelmxError(
      'plugin_disabled',
      `profile '${profileId}' is unavailable because its owning plugin '${profile.managedByPlugin}' is disabled`,
      409,
      { profileId, managedByPlugin: profile.managedByPlugin },
    )
  }

  let summary: string | undefined
  try {
    summary = extractSystemSummary(await host.getProfileSystem(profileId))
  } catch (err) {
    if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
  }
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'Profile context reference resolution aborted', 499)
  }

  const entry: ProfileCatalogEntry = { ...toCatalogEntry(profile), summary }
  const safeId = host.redact(entry.id)
  const safeName = host.redact(entry.name)
  const position = describePosition(entry)
  const locationLine =
    position !== undefined
      ? host.redact(position)
      : 'inherits current conversation node and cwd'
  const lines = [
    `Explicitly Mentioned Role: @${safeId}${safeName !== safeId ? ` (${safeName})` : ''}`,
    `Profile ID: ${safeId}`,
    `Execution Location: ${locationLine}`,
    ...(entry.summary !== undefined ? [`Summary: ${host.redact(entry.summary)}`] : []),
    '',
  ]

  if (profile.id === conversation.profileId) {
    lines.push(
      'Collaboration Directive:',
      `- @${safeId} is this conversation's own active profile; handle the user's request directly rather than delegating to yourself.`,
    )
  } else {
    const dispatchTools = host.collectDispatchToolNames(activePluginIds)
    const dispatchHint = formatDispatchToolGuidance(safeId, dispatchTools)
    lines.push(
      'Collaboration Directive:',
      `- The user explicitly selected @${safeId} via the @ completion menu (intentional structured mention, not incidental text).`,
      ...(dispatchHint !== ''
        ? [
            `- If the user is asking @${safeId} to perform or review a task and a dispatch tool is available in this turn, delegate via ${dispatchHint}; do NOT impersonate @${safeId} or answer on its behalf without delegating.`,
            '- Provide self-contained context and relevant artifact IDs when delegating (subagents do not inherit full parent history or target MEMORY.md automatically, and cross-node/cwd files do not auto-sync).',
            '- If dispatch tools are stripped in this turn (e.g. read-only /plan mode or subagent depth limit), do NOT fabricate delegation; handle honestly within the current mode (e.g. planning only) or explain the restriction.',
          ]
        : [
            '- No dispatch plugin is currently active, so you cannot delegate to this role right now; do NOT fabricate a delegation — answer honestly based on available metadata or inform the user that a dispatch plugin (e.g. workflow or swarm) must be enabled.',
          ]),
      `- If the user is only asking about @${safeId}'s metadata/scope or explicitly excluding @${safeId}, follow the user's explicit instruction.`,
    )
  }

  const fullContent = host.redact(lines.join('\n'))
  const totalBytes = Buffer.byteLength(fullContent, 'utf8')
  const readMoreHint = `Inspect profile '${safeId}' via run_action({ actionId: "core:profiles.get", input: { id: ${JSON.stringify(safeId)} } }).`
  if (totalBytes <= maxBytes) {
    return { content: fullContent, totalBytes, readMoreHint }
  }
  return {
    content: truncateUtf8Safe(fullContent, maxBytes),
    totalBytes,
    readMoreHint,
  }
}
