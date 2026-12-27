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
  isProfileOwnerActive,
  type ComposerCompletionItem,
  type ContextReference, type PluginContextResolverInput,
  type ConversationToolPolicy,
  type MaybePromise,
  type PluginSummary,
  type Profile,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'
import { boundMentionContent, buildMentionCompletion, parseMentionReferenceId } from '../mention-reference.js'
import {
  describeHint, describeDispatch, type RoleDispatchTool,
  describePosition,
  activeOwners,
  describeProfile,
  type ProfileCatalogEntry,
} from './catalog.js'

export const PROFILE_REF_PREFIX = 'profile:' as const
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
  collectDispatchTools(activePluginIds: ReadonlySet<string>): RoleDispatchTool[]
  redact: (text: string) => string
}

/** Parse the structured ID used by the profile completion provider. */
export function parseProfileReferenceId(rawId: string): string {
  return parseMentionReferenceId(rawId, PROFILE_REF_PREFIX, 'profile', 'profile:<profileId>', 'profileId')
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
  return buildMentionCompletion({
    id: entry.id,
    label: formatProfileMentionLabel(entry),
    hint: describeHint(entry),
    icon: 'bot',
    provider: pluginId,
    prefix: PROFILE_REF_PREFIX,
    target: `agent:${entry.id.trim()}`,
    redact,
  })
}

export async function resolveProfileContextReference(options: PluginContextResolverInput & {
  host: ProfileContextResolverHost
  toolPolicy?: ConversationToolPolicy
}): Promise<ResolvedContextReferenceContent> {
  const { reference, conversation, maxBytes, signal, host, toolPolicy } = options
  const assertNotAborted = () => {
    if (signal?.aborted) throw new HelmxError('aborted', 'Profile context reference resolution aborted', 499)
  }
  assertNotAborted()

  const profileId = parseProfileReferenceId(reference.id)
  const [profile, pluginSummaries] = await Promise.all([
    host.getProfile(profileId),
    host.listPlugins(),
  ])
  assertNotAborted()
  if (profile === undefined) {
    throw new HelmxError('not_found', `profile does not exist: ${profileId}`, 404, { profileId })
  }

  const activePluginIds = activeOwners(pluginSummaries)
  if (!isProfileOwnerActive(profile.managedByPlugin, activePluginIds)) {
    throw new HelmxError(
      'plugin_disabled',
      `profile '${profileId}' is unavailable because its owning plugin '${profile.managedByPlugin}' is disabled`,
      409,
      { profileId, managedByPlugin: profile.managedByPlugin },
    )
  }

  const entry = await describeProfile(profile, () => host.getProfileSystem(profileId))
  assertNotAborted()

  const safeId = host.redact(entry.id)
  const safeName = host.redact(entry.name)
  const position = describePosition(entry)
  const locationLine =
    position !== undefined
      ? host.redact(position)
      : 'inherits current conversation node and cwd'
  const resource = options.purpose === 'resource'
  const lines = [
    `${resource ? 'Linked role' : 'Explicitly Mentioned Role'}: @${safeId}${safeName !== safeId ? ` (${safeName})` : ''}`,
    `Profile ID: ${safeId}`,
    `Execution Location: ${locationLine}`,
    ...(entry.summary !== undefined ? [`Summary: ${host.redact(entry.summary)}`] : []),
  ]
  if (resource) return boundMentionContent(host.redact(lines.join('\n')), maxBytes, 'Inspect the linked role in Profiles.')
  lines.push('', 'Collaboration Directive:')

  if (profile.id === conversation.profileId) {
    lines.push(
      `- @${safeId} is this conversation's own active profile; handle the user's request directly rather than delegating to yourself.`,
    )
  } else {
    const provided = host.collectDispatchTools(activePluginIds)
    const dispatchTools = toolPolicy ? provided.filter(({ name }) => toolPolicy.allowsTool(name)) : provided
    const dispatchHint = dispatchTools.map(tool => describeDispatch(tool, safeId)).join(' or ')
    lines.push(
      `- The user explicitly selected @${safeId} via the @ completion menu (intentional structured mention, not incidental text).`,
      ...(dispatchHint !== ''
        ? [
            `- When the user asks @${safeId} for work or advice, choose a matching tool available this turn: ${dispatchHint}. A question alone never authorizes changes or a formal assignment. In all cases do NOT impersonate @${safeId}.`,
            '- Provide self-contained context and relevant artifact IDs when delegating (subagents do not inherit full parent history or target MEMORY.md automatically, and cross-node/cwd files do not auto-sync).',
            '- If dispatch tools are stripped in this turn (e.g. read-only /plan mode or subagent depth limit), do NOT fabricate delegation; handle honestly within the current mode (e.g. planning only) or explain the restriction.',
          ]
        : [provided.length
            ? '- Dispatch is unavailable in this conversation. Use the role metadata only and do not impersonate the selected role.'
            : '- No dispatch plugin is currently active. Use the role metadata only and do not claim to have delegated.']),
      `- If the user is only asking about @${safeId}'s metadata/scope or explicitly excluding @${safeId}, follow the user's explicit instruction.`,
    )
  }

  const readMoreHint = toolPolicy && (toolPolicy.readOnlyActions || !toolPolicy.allowsTool('run_action'))
    ? `Open profile '${safeId}' in the Profiles screen for more detail.`
    : `Inspect profile '${safeId}' via run_action({ actionId: "core:profiles.get", input: { id: ${JSON.stringify(safeId)} } }).`
  return boundMentionContent(host.redact(lines.join('\n')), maxBytes, readMoreHint)
}
