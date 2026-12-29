/** HTTP input contracts. Browser DTOs consume the inferred types only. */
import { profileResourcesSchema } from './resources.js'
import type { ProfileStarterPrompt, PromptTemplate, ProviderConfig } from './assets.js'
import type { EnvExecRequest } from './env-rpc.js'
import type { SkillSaveRequest } from './http.js'
import type { UiPreferences } from './ui-preferences.js'
import { s, type Infer } from './schema-builder.js'
import { NODE_ID_PATTERN, NODE_ID_REGEX } from './agent-exec.js'
import { MODEL_REF_PATTERN, PROMPT_MODEL_SCOPES } from './assets.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT } from './context-reference.js'
import {
  CONVERSATION_LIST_SORTS,
  CONVERSATION_STATUSES,
  MODEL_THINKING_LEVELS,
  CONVERSATION_LIST_LEVELS,
  CONVERSATION_LIST_OWNERS,
  MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH,
  MAX_CONVERSATION_LIST_LIMIT,
} from './conversation.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { conversationGroupScopeSchema } from './conversation-tree-schemas.js'
import { ENV_EXEC_MAX_TIMEOUT_MS } from './env-rpc.js'
import {
  CONVERSATION_GREP_ROLES, CONVERSATION_GREP_TOOL_PHASES, MAX_CONVERSATION_BULK_DELETE_IDS, MAX_SEARCH_CONVERSATION_IDS,
} from './http.js'
import { HELMX_LOCALES } from './locale.js'
import { OMNIBOX_MAX_QUERY_LIMIT, OMNIBOX_MAX_SURFACE_PARAMS_LENGTH, OMNIBOX_SURFACE_KINDS } from './search.js'
import { SKILL_ID_PATTERN } from './skill-contract.js'
import { field, MAX_SAFE_INT, object, openObject, optional, patternMap, UI_PREFERENCES_SCHEMA } from './wire.js'
import { ENV_NAME_REGEX } from './utils.js'

export const REQUEST_SCHEMA_PATTERNS = Object.freeze({
  id: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
  nodeId: NODE_ID_REGEX,
  skillId: SKILL_ID_PATTERN,
  modelRef: MODEL_REF_PATTERN,
  httpUrlPrefix: /^https?:\/\//,
  nonWhitespace: /\S/,
  host: /^[^\s\x00-\x1f\x7f]+$/,
  envName: ENV_NAME_REGEX,
  noNulByte: /^[^\u0000]*$/,
  singleLineTrimmed: /^\S(?:[^\r\n\t\x00-\x1f\x7f]*\S)?$/,
})

const IdString = field.pattern(REQUEST_SCHEMA_PATTERNS.id)
const ConversationRequestId = s.optional(s.string({
  pattern: REQUEST_SCHEMA_PATTERNS.id,
  description: 'Client-generated UUID. Retry the same operation with the same requestId and payload after a lost response.',
}))
const ModelRefString = field.pattern(REQUEST_SCHEMA_PATTERNS.modelRef)
const ThinkingLevelSchema = field.choice(['', ...MODEL_THINKING_LEVELS] as const)
const PromptModelScopeSchema = field.choice(PROMPT_MODEL_SCOPES)
const HostString = field.pattern(REQUEST_SCHEMA_PATTERNS.host, { minLength: 1 })
const PortInt = s.integer({ minimum: 1, maximum: 65535 })
const OwnershipSchema = field.choice(['human', 'helmx'] as const)
const OmniboxSurfaceKindSchema = field.choice(OMNIBOX_SURFACE_KINDS)
const OmniboxSurfaceIdSchema = field.pattern(REQUEST_SCHEMA_PATTERNS.singleLineTrimmed, { minLength: 1, maxLength: 128 })
const OmniboxEntityIdSchema = field.pattern(REQUEST_SCHEMA_PATTERNS.singleLineTrimmed, { minLength: 1, maxLength: 256 })
const AUTO_SEND_DESC =
  'Submit immediately on trigger when the draft text is empty and the conversation is ready (defaults to false; rejected when prompt contains {{...}} slots)'

const CONVERSATION_COMMON_PROPS = {
  title: field.optNonEmpty,
  profileId: s.optional(IdString),
  tags: s.optional(s.array(field.nonEmpty)),
  nodeId: s.optional(field.nodeId),
  cwd: field.optStr,
}

const CONVERSATION_INPUT_PROPS = {
  text: field.str,
  meta: s.optional(openObject({}, { additionalProperties: true, description: 'Input metadata for plugin hooks. Omit for ordinary messages.' })),
  whenPendingAsk: optional(field.choice(['supersede', 'reject'] as const)),
  attachments: s.optional(s.array(IdString)),
  references: s.optional(s.array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT })),
  model: s.optional(ModelRefString),
  thinkingLevel: optional(ThinkingLevelSchema),
  modelScope: optional(PromptModelScopeSchema),
}

const OMNIBOX_CONTEXT_PROPS = {
  limit: s.optional(s.integer({ minimum: 1, maximum: OMNIBOX_MAX_QUERY_LIMIT })),
  locale: s.optional(field.choice(HELMX_LOCALES)),
  conversationId: field.optPosInt,
  pluginId: s.optional(OmniboxSurfaceIdSchema),
  screenId: s.optional(OmniboxEntityIdSchema),
  profileId: s.optional(OmniboxSurfaceIdSchema),
  entityId: s.optional(OmniboxEntityIdSchema),
  surfaceParams: s.optional(field.pattern(REQUEST_SCHEMA_PATTERNS.nonWhitespace, { minLength: 1, maxLength: OMNIBOX_MAX_SURFACE_PARAMS_LENGTH })),
}

const ProfileStarterSchema = s.object({
  label: field.str,
  prompt: s.string({
    description:
      'Starter prompt filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}} (required), {{name=default}} (default value), {{name:opt1|opt2}} (single-select enum, defaults to first option), {{name?}} (optional), and typed controls {{name@directory|file|model|node|profile}}.',
  }),
  pinToEmpty: field.optBool,
  autoSend: s.optional(s.boolean({ description: AUTO_SEND_DESC })),
  model: field.optStr,
  thinkingLevel: field.optStr,
  modelScope: optional(PromptModelScopeSchema),
})

const PROFILE_COMMON_PROPS = {
  name: s.optional(s.string({ description: 'Human-readable Profile display name' })),
  model: s.optional(s.string({ description: 'Default model ref (provider/model or tier/<id>); omit to follow global default' })),
  thinkingLevel: s.optional(field.choice(['', ...MODEL_THINKING_LEVELS] as const, { description: 'Default reasoning effort for this Profile (empty string clears override)' })),
  nodeId: s.optional(s.string({ pattern: NODE_ID_PATTERN, description: 'Default compute node ID ("local" or registered remote node ID)' })),
  cwd: s.optional(s.string({ minLength: 1, description: 'Default absolute working directory on nodeId for conversations using this Profile' })),
  resources: s.optional(profileResourcesSchema),
  tags: s.optional(s.array(field.nonEmpty, { description: 'Optional default tags applied to conversations created with this Profile' })),
  skills: s.optional(s.array(field.pattern(REQUEST_SCHEMA_PATTERNS.skillId), { description: 'Optional skill ID allowlist (omit to allow all visible skills; empty array disables skills)' })),
  starters: s.optional(s.array(ProfileStarterSchema, { description: 'Up to 6 starter prompt buttons shown on empty standby sessions' })),
  managedByPlugin: s.optional(s.string({ description: 'Plugin ownership marker (reserved for plugin-managed Profiles; rejected for user spoofing)' })),
  restrictToCwd: s.optional(s.boolean({ description: 'Application-layer guardrail restricting file tools and subagent cwd inside the conversation working directory (not an OS sandbox)' })),
  system: s.optional(s.string({ description: 'Full Profile SYSTEM.md instructions (role responsibilities, fixed conventions, output format; omit on update to keep existing SYSTEM.md)' })),
}

const ProviderItemSchema = s.object({
  id: IdString,
  protocol: field.choice(['openai', 'anthropic'] as const),
  baseUrl: field.pattern(REQUEST_SCHEMA_PATTERNS.httpUrlPrefix),
  models: s.array(field.str),
  label: field.optStr,
  enabled: field.bool,
})

const submissionProps = { submissionId: field.safePosInt }
const queuedInputMutation = s.object({
  ...submissionProps,
  requireDirectHuman: s.optional(s.boolean({ description: 'Require input from a direct human sender without a channel, including if already placed. Defaults to false.' })),
})

/** Single source of truth for validated HTTP request JSON schemas across kernel routes and boundary parsers. */
export const REQUEST_SCHEMAS = Object.freeze({
  conversationInit: s.object({
    ...CONVERSATION_COMMON_PROPS, requestId: ConversationRequestId, parentConversationId: field.optPosInt,
    model: s.optional(ModelRefString), ownedBy: s.optional(OwnershipSchema),
    scope: s.optional(s.object({ pluginId: IdString, id: IdString })),
    workspaceId: s.optional(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id, description: 'Workspace of the selected scope. Exclusive with nodeId and cwd.' })),
  }),
  conversationPatch: s.object({
    ...CONVERSATION_COMMON_PROPS,
    model: s.optional(s.union([ModelRefString, s.null()])),
    thinkingLevel: s.optional(s.union([field.choice(MODEL_THINKING_LEVELS), s.null()])),
    unread: field.optBool,
    pinned: field.optBool,
    clearError: field.optBool,
  }),
  conversationRuntimeModel: s.object(
    { model: s.union([ModelRefString, s.null()]), thinkingLevel: optional(ThinkingLevelSchema), resetOnRunEnd: field.optBool },
    { not: { properties: { model: { const: null } }, anyOf: [{ required: ['thinkingLevel'] }, { required: ['resetOnRunEnd'] }] } },
  ),
  conversationInput: object({
    ...CONVERSATION_INPUT_PROPS,
    requestId: ConversationRequestId,
    verifyOnly: optional(s.boolean({ description: 'Only retrieve a previous send with the same requestId and payload. Never submit a new input.' })),
    whenBusy: optional(field.choice(['steer', 'followUp', 'reject'] as const)),
  }),
  conversationRewrite: s.object({ ...CONVERSATION_INPUT_PROPS, entryId: field.safePosInt }),
  askAnswer: s.object({
    answers: field.dictOf(field.unk),
    decision: field.optNonWhitespace,
    expectedStateSeq: field.optNonNegInt,
  }),
  conversationReset: s.object({ handoff: field.optStr }),
  conversationCompact: s.object({ instructions: field.optStr }),
  conversationFork: s.object({ entryId: field.optPosInt, title: field.optNonEmpty, ownedBy: s.optional(OwnershipSchema) }),
  conversationWithdraw: queuedInputMutation,
  conversationQueuedInput: s.object(submissionProps),
  conversationPromote: queuedInputMutation,
  conversationBulkDelete: s.object({
    ids: s.array(field.safePosInt, { minItems: 1, maxItems: MAX_CONVERSATION_BULK_DELETE_IDS }),
    expectedScope: s.optional(conversationGroupScopeSchema),
    expectedArchived: s.optional(s.boolean({ description: 'Require each target to be archived (true) or unarchived (false) at deletion. Mismatches fail individually with archive_state_conflict. Omit to accept either state. Child conversations still cascade.' })),
    expectedSubtrees: s.optional(s.array(s.object({ id: field.safePosInt, revision: s.string({ minLength: 1, maxLength: 64 }) }), {
      minItems: 1, maxItems: MAX_CONVERSATION_BULK_DELETE_IDS,
      description: 'Require the subtreeRevision returned by conversations.query for each requested root. Changes fail individually with conversation_subtree_changed.',
    })),
  }),
  conversationGrep: s.object({
    conversationIds: s.optional(s.array(field.safePosInt, {
      minItems: 1, maxItems: 20, uniqueItems: true, description: 'Omit to search only the calling conversation (requires conversation context).',
    })),
    pattern: s.optional(s.string({ minLength: 1, maxLength: 500, description: 'Case-insensitive literal text' })),
    roles: s.optional(s.array(field.choice(CONVERSATION_GREP_ROLES), {
      minItems: 1, maxItems: CONVERSATION_GREP_ROLES.length, uniqueItems: true,
      description: 'JSON array of user, assistant, tool, thinking (default: user, assistant, tool)',
    })),
    toolName: s.optional(s.string({ minLength: 1, maxLength: 256 })),
    toolPhase: s.optional(field.choice(CONVERSATION_GREP_TOOL_PHASES)),
    toolCallId: s.optional(s.string({ minLength: 1, maxLength: 256 })),
    isError: field.optBool,
    afterResetOnly: s.optional(s.boolean({ description: 'Search only since the last reset. Defaults to true for omitted conversationIds, false for explicit IDs.' })),
    limit: s.optional(s.integer({ minimum: 1, maximum: 100, description: 'Maximum hits per page (default: 20)' })),
    cursor: s.optional(s.string({ minLength: 1, maxLength: 512 })),
  }, {
    anyOf: ['pattern', 'roles', 'toolName', 'toolPhase', 'toolCallId', 'isError'].map((field) => ({ type: 'object', required: [field] })),
  }),
  conversationSearchQuery: s.object({
    q: field.nonWhitespace,
    conversationId: field.optPosInt,
    conversationIds: s.optional(s.array(field.safePosInt, {
      maxItems: MAX_SEARCH_CONVERSATION_IDS,
      description: `JSON array of up to ${MAX_SEARCH_CONVERSATION_IDS} positive conversation IDs. Duplicates count once. [] matches nothing. Mutually exclusive with conversationId.`,
    })),
    limit: s.optional(s.integer({ minimum: 1, maximum: 100, description: 'Maximum hits on this page (default: 20)' })),
    offset: s.optional(s.integer({ minimum: 0, maximum: 10_000 })),
    maxPerConversation: s.optional(s.integer({ minimum: 1, maximum: 20, description: 'Per-conversation cap (default: 2 across conversations, uncapped with --conversation)' })),
    profileId: field.optNonWhitespace,
    ownedBy: s.optional(OwnershipSchema),
    topLevelOnly: field.optBool,
    tag: field.optNonEmpty,
    updatedAfter: field.optNonNegInt,
    updatedBefore: field.optNonNegInt,
  }, { not: { required: ['conversationId', 'conversationIds'] } }),
  omniboxSearchQuery: s.object({ q: field.nonWhitespace, surface: s.optional(OmniboxSurfaceKindSchema), ...OMNIBOX_CONTEXT_PROPS, contextOnly: field.optBool }),
  omniboxSuggestQuery: s.object({ surface: OmniboxSurfaceKindSchema, ...OMNIBOX_CONTEXT_PROPS }),
  conversationListQuery: object({
    profileId: field.optNonWhitespace,
    status: optional(field.choice(CONVERSATION_STATUSES)),
    tag: field.optNonEmpty,
    ownedBy: s.optional(field.choice(CONVERSATION_LIST_OWNERS, { description: 'Filter ownership (defaults to all)' })),
    parentConversationId: s.optional(s.integer({ minimum: 1, maximum: MAX_SAFE_INT, description: 'Only direct children of this conversation' })),
    level: s.optional(field.choice(CONVERSATION_LIST_LEVELS, { description: 'Filter hierarchy (defaults to all)' })),
    pinned: s.optional(s.boolean({ description: 'Filter pinned or unpinned conversations (defaults to both)' })),
    q: s.optional(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source, description: 'Optional case-insensitive whitespace-tokenized AND filter matching title, cwd, profileId, or tags' })),
    fuzzy: s.optional(s.boolean({ description: `Add Pinyin or acronym matching on titles, profiles and tags, and fuzzy title subsequence matching for a single term. Requires q of at most ${MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH} characters.` })),
    nodeId: s.optional(s.string({ pattern: NODE_ID_PATTERN, description: 'Optional compute node ID filter (exact match; unset conversation nodeId defaults to local)' })),
    cwd: s.optional(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source, description: 'Optional workspace directory filter (exact match or directory prefix)' })),
    conversationIds: s.optional(s.array(field.safePosInt, {
      maxItems: MAX_CONVERSATION_LIST_LIMIT,
      description: `Restrict to a JSON array of up to ${MAX_CONVERSATION_LIST_LIMIT} positive conversation IDs. Duplicates count once. [] matches nothing.`,
    })),
    sort: s.optional(field.choice(CONVERSATION_LIST_SORTS, { description: 'Order by updatedAt (default), createdAt or id, descending' })),
    limit: s.optional(s.integer({ minimum: 1, maximum: MAX_CONVERSATION_LIST_LIMIT, description: 'Maximum rows per page (default 50)' })),
    cursor: s.optional(s.string({ minLength: 1, maxLength: 256, description: 'nextCursor from the previous page with the same sort and filters' })),
    withWatermark: s.optional(s.boolean({ description: 'Include the event stream watermark for this page. Requires conversationIds.' })),
    withRevision: s.optional(s.boolean({ description: 'Include a revision of the conversation metadata and order for detecting changes between list pages' })),
  }, { not: { anyOf: [
    { required: ['withWatermark'], properties: { withWatermark: { const: true } }, not: { required: ['conversationIds'] } },
    { required: ['fuzzy'], properties: { fuzzy: { const: true } },
      not: { required: ['q'], properties: { q: { maxLength: MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH } } } },
  ] } }),
  profileStarter: ProfileStarterSchema,
  templateSave: s.object({
    label: s.string({ description: 'Short human-readable display label shown in the template picker' }),
    prompt: s.string({
      description:
        'Reusable prompt template filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}}, {{name=default}}, {{name:opt1|opt2}}, {{name?}}, and typed controls {{name@directory|file|model|node|profile}}.',
    }),
    autoSend: s.optional(s.boolean({ description: AUTO_SEND_DESC })),
    model: s.optional(s.string({ description: 'Optional model override (provider/model or tier/<id>) applied when triggered' })),
    thinkingLevel: s.optional(field.choice(['', ...MODEL_THINKING_LEVELS] as const, { description: 'Optional reasoning effort override (empty string resets to default)' })),
    modelScope: s.optional(field.choice(PROMPT_MODEL_SCOPES, { description: 'How the model override applies: "nextTurn" (one-turn override) or "session" (persists on conversation)' })),
  }),
  profileCreate: s.object({
    id: s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id.source, description: 'Unique Profile ID (e.g. code-reviewer; used for @ mentions and CLI)' }),
    ...PROFILE_COMMON_PROPS,
  }),
  profileUpdate: s.object({
    id: s.optional(s.string({ pattern: REQUEST_SCHEMA_PATTERNS.id.source, description: 'Target Profile ID (must match path/selector ID when both are provided)' })),
    ...PROFILE_COMMON_PROPS,
  }),
  skillSave: s.object({
    skillMd: s.string({
      pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source,
      description: 'Full UTF-8 SKILL.md body including YAML frontmatter (name and description) followed by Markdown instructions',
    }),
    references: s.optional(field.dictOf(field.str, {
      maxProperties: 100,
      description: 'Optional relative reference file map (POSIX relative path such as references/checklist.md -> UTF-8 content; max 100 files)',
    })),
  }),
  providersPut: s.object({ providers: s.array(ProviderItemSchema) }),
  credentialPut: s.object({ value: field.nonEmpty }),
  actionInvoke: s.object({ input: field.unk, conversationId: field.optPosInt }),
  pluginConfigPut: s.object({ values: patternMap('^.*$', field.unk) }),
  pluginInstall: s.object({ source: field.nonWhitespace, enable: field.optBool }),
  pluginDisable: s.object({ force: field.optBool }),
  pluginUpdate: s.object({ source: field.optNonWhitespace }),
  pluginDoctor: s.object({ path: field.optNonWhitespace, id: field.optNonWhitespace }),
  modelsDefaultPut: s.object(
    {
      model: field.optStr,
      thinkingLevel: field.optStr,
      compactionModel: field.optStr,
      compactionThinkingLevel: field.optStr,
      modelThinking: field.optStr,
      modelThinkingLevel: field.optStr,
      modelThinkingLevels: s.optional(field.dictOf(field.str)),
    },
    {
      anyOf: [
        { required: ['model'] },
        { required: ['thinkingLevel'] },
        { required: ['compactionModel'] },
        { required: ['compactionThinkingLevel'] },
        { required: ['modelThinking', 'modelThinkingLevel'] },
        { required: ['modelThinkingLevels'] },
      ],
    },
  ),
  modelsFilterPut: s.object({ provider: field.optStr, disabledModels: s.array(field.str) }),
  // Note: provider/providers intentionally use non-empty (`=== ''`) semantics, not `\S`.
  modelsRefresh: s.object({ provider: field.optNonEmpty, providers: s.optional(s.array(field.nonEmpty)), force: field.optBool }),
  modelsTest: s.object({ provider: field.nonWhitespace }),
  authPassword: s.object({ password: field.nonEmpty }),
  nodeIssue: s.object({ nodeId: field.nonEmpty, hubUrl: field.optStr }),
  nodeUpgrade: s.object({ targetVersion: s.optional(s.string({ maxLength: 64 })), registryUrl: field.optStr, force: field.optBool }),
  nodeForward: s.object({ listenHost: HostString, listenPort: PortInt, targetHost: s.optional(HostString), targetPort: PortInt }),
  envExec: s.object({
    command: s.union([field.nonWhitespace, s.array(field.str, { minItems: 1 })]),
    nodeId: s.optional(field.nodeId),
    cwd: field.optStr,
    conversationId: field.optPosInt,
    env: s.optional(field.dictOf(field.pattern(REQUEST_SCHEMA_PATTERNS.noNulByte), { propertyNames: { pattern: REQUEST_SCHEMA_PATTERNS.envName.source } })),
    timeoutMs: s.optional(s.integer({ minimum: 1, maximum: ENV_EXEC_MAX_TIMEOUT_MS })),
    stream: field.optBool,
  }),
  uiPreferencesPut: s.extend(UI_PREFERENCES_SCHEMA, { expected: s.optional(UI_PREFERENCES_SCHEMA) }),
})

type R = typeof REQUEST_SCHEMAS
export type RequestBody<K extends keyof R> = Infer<R[K]>

// Check independently shaped public inputs, including the transport-only environment overrides.
type Assert<T extends true> = T
type Same<A, B> = [A, B] extends [B, A] ? true : false
type ExecKeys = 'command' | 'nodeId' | 'cwd' | 'conversationId' | 'timeoutMs' | 'stream'
type _RequestChecks = [
  Assert<Same<RequestBody<'profileStarter'>, ProfileStarterPrompt>>,
  Assert<Same<Omit<RequestBody<'templateSave'>, 'thinkingLevel'>, Omit<PromptTemplate, 'id' | 'thinkingLevel'>>>,
  Assert<Same<RequestBody<'providersPut'>['providers'][number], ProviderConfig>>,
  Assert<Same<RequestBody<'conversationReset'>, { handoff?: string }>>,
  Assert<Same<RequestBody<'conversationCompact'>, { instructions?: string }>>,
  Assert<Same<Pick<RequestBody<'envExec'>, ExecKeys>, Pick<EnvExecRequest, ExecKeys>>>,
  Assert<Same<RequestBody<'pluginConfigPut'>, { values: Record<string, unknown> }>>,
  Assert<Same<RequestBody<'skillSave'>, SkillSaveRequest>>,
  Assert<Same<RequestBody<'uiPreferencesPut'>, UiPreferences>>,
]
