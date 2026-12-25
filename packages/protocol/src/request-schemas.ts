/** Server-only HTTP request TypeBox schemas and shared validation regexes (never exported from `@helmx/protocol/browser`). */
import { Type, type Static } from 'typebox'
import { NODE_ID_PATTERN, NODE_ID_REGEX } from './agent-exec.js'
import type { ProfileStarterPrompt, PromptTemplate, ProviderConfig } from './assets.js'
import { MODEL_REF_PATTERN, PROMPT_MODEL_SCOPES, TEMPLATE_ID_PATTERN } from './assets.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT } from './context-reference.js'
import {
  CONVERSATION_LIST_SORTS,
  CONVERSATION_STATUSES,
  MODEL_THINKING_LEVELS,
  CONVERSATION_LIST_LEVELS,
  CONVERSATION_LIST_OWNERS,
  MAX_CONVERSATION_LIST_LIMIT,
  type ConversationListQuery,
} from './conversation.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { ENV_EXEC_MAX_TIMEOUT_MS, type EnvExecRequest, type NodeUpgradeInput } from './env-rpc.js'
import {
  CONVERSATION_GREP_ROLES, CONVERSATION_GREP_TOOL_PHASES, MAX_CONVERSATION_BULK_DELETE_IDS, MAX_SEARCH_CONVERSATION_IDS,
  type ConversationBulkDeleteRequest, type ConversationGrepOptions, type ConversationRuntimeModelRequest, type ConversationSearchOptions, type SkillSaveRequest,
} from './http.js'
import { HELMX_LOCALES } from './locale.js'
import { OMNIBOX_MAX_QUERY_LIMIT, OMNIBOX_MAX_SURFACE_PARAMS_LENGTH, OMNIBOX_SURFACE_KINDS, type OmniboxSearchQuery, type OmniboxSuggestQuery } from './search.js'
import { SKILL_ID_PATTERN } from './skill-contract.js'
import { SKILL_KIT_PLUGIN_MODES, type SkillKitExportInput, type SkillKitRecordInput } from './skill-kits.js'
import { MAX_SAFE_INT, SIDEBAR_VIEWS_PREFERENCE_SCHEMA, TB, type AssertExact } from './typebox-primitives.js'
import type { UiPreferences } from './ui-preferences.js'
import { ENV_NAME_REGEX } from './utils.js'

export const REQUEST_SCHEMA_PATTERNS = Object.freeze({
  id: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
  templateId: TEMPLATE_ID_PATTERN,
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

const IdString = TB.pattern(REQUEST_SCHEMA_PATTERNS.id)
const TemplateIdString = TB.pattern(REQUEST_SCHEMA_PATTERNS.templateId)
const ModelRefString = TB.pattern(REQUEST_SCHEMA_PATTERNS.modelRef)
const ThinkingLevelSchema = TB.en(['', ...MODEL_THINKING_LEVELS] as const)
const PromptModelScopeSchema = TB.en(PROMPT_MODEL_SCOPES)
const HostString = TB.pattern(REQUEST_SCHEMA_PATTERNS.host, { minLength: 1 })
const PortInt = Type.Integer({ minimum: 1, maximum: 65535 })
const OwnershipSchema = TB.en(['human', 'helmx'] as const)
const OmniboxSurfaceKindSchema = TB.en(OMNIBOX_SURFACE_KINDS)
const OmniboxSurfaceIdSchema = TB.pattern(REQUEST_SCHEMA_PATTERNS.singleLineTrimmed, { minLength: 1, maxLength: 128 })
const OmniboxEntityIdSchema = TB.pattern(REQUEST_SCHEMA_PATTERNS.singleLineTrimmed, { minLength: 1, maxLength: 256 })
const AUTO_SEND_DESC =
  'Submit immediately on trigger when the draft text is empty and the conversation is ready (defaults to false; rejected when prompt contains {{...}} slots)'

const CONVERSATION_COMMON_PROPS = {
  title: TB.optNonEmpty,
  profileId: TB.opt(IdString),
  tags: TB.opt(TB.arr(TB.nonEmpty)),
  nodeId: TB.opt(TB.nodeId),
  cwd: TB.optStr,
}

const CONVERSATION_INPUT_PROPS = {
  text: TB.str,
  meta: TB.opt(TB.obj({}, { additionalProperties: true, description: 'Input metadata for plugin hooks. Omit for ordinary messages.' })),
  whenPendingAsk: TB.opt(TB.en(['supersede', 'reject'] as const)),
  attachments: TB.opt(TB.arr(IdString)),
  references: TB.opt(TB.arr(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT })),
  model: TB.opt(ModelRefString),
  thinkingLevel: TB.opt(ThinkingLevelSchema),
  modelScope: TB.opt(PromptModelScopeSchema),
}

const OMNIBOX_CONTEXT_PROPS = {
  limit: TB.opt(Type.Integer({ minimum: 1, maximum: OMNIBOX_MAX_QUERY_LIMIT })),
  locale: TB.opt(TB.en(HELMX_LOCALES)),
  conversationId: TB.optPosInt,
  pluginId: TB.opt(OmniboxSurfaceIdSchema),
  screenId: TB.opt(OmniboxEntityIdSchema),
  profileId: TB.opt(OmniboxSurfaceIdSchema),
  entityId: TB.opt(OmniboxEntityIdSchema),
  surfaceParams: TB.opt(TB.pattern(REQUEST_SCHEMA_PATTERNS.nonWhitespace, { minLength: 1, maxLength: OMNIBOX_MAX_SURFACE_PARAMS_LENGTH })),
}

const ProfileStarterSchema = TB.strictObj({
  label: TB.str,
  prompt: Type.String({
    description:
      'Starter prompt filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}} (required), {{name=default}} (default value), {{name:opt1|opt2}} (single-select enum, defaults to first option), {{name?}} (optional), and typed controls {{name@directory|file|model|node|profile}}.',
  }),
  pinToEmpty: TB.optBool,
  autoSend: TB.opt(Type.Boolean({ description: AUTO_SEND_DESC })),
  model: TB.optStr,
  thinkingLevel: TB.optStr,
  modelScope: TB.opt(PromptModelScopeSchema),
})

const PROFILE_COMMON_PROPS = {
  name: TB.opt(Type.String({ description: 'Human-readable Profile display name' })),
  model: TB.opt(Type.String({ description: 'Default model ref (provider/model or tier/<id>); omit to follow global default' })),
  thinkingLevel: TB.opt(Type.Enum(['', ...MODEL_THINKING_LEVELS] as const, { description: 'Default reasoning effort for this Profile (empty string clears override)' })),
  nodeId: TB.opt(Type.String({ pattern: NODE_ID_PATTERN, description: 'Default compute node ID ("local" or registered remote node ID)' })),
  cwd: TB.opt(Type.String({ minLength: 1, description: 'Default absolute working directory on nodeId for conversations using this Profile' })),
  tags: TB.opt(TB.arr(TB.nonEmpty, { description: 'Optional default tags applied to conversations created with this Profile' })),
  skills: TB.opt(TB.arr(TB.pattern(REQUEST_SCHEMA_PATTERNS.skillId), { description: 'Optional skill ID allowlist (omit to allow all visible skills; empty array disables skills)' })),
  starters: TB.opt(TB.arr(ProfileStarterSchema, { description: 'Up to 6 starter prompt buttons shown on empty standby sessions' })),
  managedByPlugin: TB.opt(Type.String({ description: 'Plugin ownership marker (reserved for plugin-managed Profiles; rejected for user spoofing)' })),
  restrictToCwd: TB.opt(Type.Boolean({ description: 'Application-layer guardrail restricting file tools and subagent cwd inside the conversation working directory (not an OS sandbox)' })),
  system: TB.opt(Type.String({ description: 'Full Profile SYSTEM.md instructions (role responsibilities, fixed conventions, output format; omit on update to keep existing SYSTEM.md)' })),
}

const ProviderItemSchema = TB.strictObj({
  id: IdString,
  protocol: TB.en(['openai', 'anthropic'] as const),
  baseUrl: TB.pattern(REQUEST_SCHEMA_PATTERNS.httpUrlPrefix),
  models: TB.arr(TB.str),
  label: TB.optStr,
  enabled: TB.bool,
})

/** Single source of truth for validated HTTP request TypeBox schemas across kernel routes and boundary parsers. */
export const REQUEST_SCHEMAS = Object.freeze({
  conversationInit: TB.strictObj({ ...CONVERSATION_COMMON_PROPS, parentConversationId: TB.optPosInt, model: TB.opt(ModelRefString), ownedBy: TB.opt(OwnershipSchema) }),
  conversationPatch: TB.strictObj({
    ...CONVERSATION_COMMON_PROPS,
    model: TB.opt(TB.union([ModelRefString, Type.Null()])),
    thinkingLevel: TB.opt(TB.union([TB.en(MODEL_THINKING_LEVELS), Type.Null()])),
    unread: TB.optBool,
    pinned: TB.optBool,
    clearError: TB.optBool,
  }),
  conversationRuntimeModel: TB.strictObj(
    { model: TB.union([ModelRefString, Type.Null()]), thinkingLevel: TB.opt(ThinkingLevelSchema), resetOnRunEnd: TB.optBool },
    { not: { properties: { model: { const: null } }, anyOf: [{ required: ['thinkingLevel'] }, { required: ['resetOnRunEnd'] }] } },
  ),
  conversationInput: TB.strictObj({
    ...CONVERSATION_INPUT_PROPS,
    whenBusy: TB.opt(TB.en(['steer', 'followUp', 'reject'] as const)),
  }),
  conversationRewrite: TB.strictObj({ ...CONVERSATION_INPUT_PROPS, entryId: TB.safePosInt }),
  askAnswer: TB.strictObj({
    answers: TB.dictOf(TB.unk),
    decision: TB.optNonWhitespace,
    expectedStateSeq: TB.optNonNegInt,
  }),
  conversationReset: TB.strictObj({ handoff: TB.optStr }),
  conversationCompact: TB.strictObj({ instructions: TB.optStr }),
  conversationFork: TB.strictObj({ entryId: TB.optPosInt, title: TB.optNonEmpty, ownedBy: TB.opt(OwnershipSchema) }),
  conversationWithdraw: TB.strictObj({ submissionId: TB.safePosInt }),
  conversationQueuedInput: TB.strictObj({ submissionId: TB.safePosInt }),
  conversationPromote: TB.strictObj({ submissionId: TB.safePosInt }),
  conversationBulkDelete: TB.strictObj({
    ids: TB.arr(TB.safePosInt, { minItems: 1, maxItems: MAX_CONVERSATION_BULK_DELETE_IDS }),
    expectedArchived: TB.opt(Type.Boolean({ description: 'Require each target to be archived (true) or unarchived (false) at deletion. Mismatches fail individually with archive_state_conflict. Omit to accept either state. Child conversations still cascade.' })),
  }),
  conversationGrep: TB.strictObj({
    conversationIds: TB.opt(TB.arr(TB.safePosInt, {
      minItems: 1, maxItems: 20, uniqueItems: true, description: 'Omit to search only the calling conversation (requires conversation context).',
    })),
    pattern: TB.opt(Type.String({ minLength: 1, maxLength: 500, description: 'Case-insensitive literal text' })),
    roles: TB.opt(TB.arr(TB.en(CONVERSATION_GREP_ROLES), {
      minItems: 1, maxItems: CONVERSATION_GREP_ROLES.length, uniqueItems: true,
      description: 'JSON array of user, assistant, tool, thinking (default: user, assistant, tool)',
    })),
    toolName: TB.opt(Type.String({ minLength: 1, maxLength: 256 })),
    toolPhase: TB.opt(TB.en(CONVERSATION_GREP_TOOL_PHASES)),
    toolCallId: TB.opt(Type.String({ minLength: 1, maxLength: 256 })),
    isError: TB.optBool,
    afterResetOnly: TB.opt(Type.Boolean({ description: 'Search only since the last reset. Defaults to true for omitted conversationIds, false for explicit IDs.' })),
    limit: TB.opt(Type.Integer({ minimum: 1, maximum: 100, description: 'Maximum hits per page (default: 20)' })),
    cursor: TB.opt(Type.String({ minLength: 1, maxLength: 512 })),
  }, {
    anyOf: ['pattern', 'roles', 'toolName', 'toolPhase', 'toolCallId', 'isError'].map((field) => ({ type: 'object', required: [field] })),
  }),
  conversationSearchQuery: TB.strictObj({
    q: TB.nonWhitespace,
    conversationId: TB.optPosInt,
    conversationIds: TB.opt(TB.arr(TB.safePosInt, {
      maxItems: MAX_SEARCH_CONVERSATION_IDS,
      description: `JSON array of up to ${MAX_SEARCH_CONVERSATION_IDS} positive conversation IDs. Duplicates count once. [] matches nothing. Mutually exclusive with conversationId.`,
    })),
    limit: TB.opt(Type.Integer({ minimum: 1, maximum: 100, description: 'Maximum hits on this page (default: 20)' })),
    offset: TB.opt(Type.Integer({ minimum: 0, maximum: 10_000 })),
    maxPerConversation: TB.opt(Type.Integer({ minimum: 1, maximum: 20, description: 'Per-conversation cap (default: 2 across conversations, uncapped with --conversation)' })),
    profileId: TB.optNonWhitespace,
    ownedBy: TB.opt(OwnershipSchema),
    topLevelOnly: TB.optBool,
    tag: TB.optNonEmpty,
    updatedAfter: TB.optNonNegInt,
    updatedBefore: TB.optNonNegInt,
  }, { not: { required: ['conversationId', 'conversationIds'] } }),
  omniboxSearchQuery: TB.strictObj({ q: TB.nonWhitespace, surface: TB.opt(OmniboxSurfaceKindSchema), ...OMNIBOX_CONTEXT_PROPS, contextOnly: TB.optBool }),
  omniboxSuggestQuery: TB.strictObj({ surface: OmniboxSurfaceKindSchema, ...OMNIBOX_CONTEXT_PROPS }),
  conversationListQuery: TB.strictObj({
    profileId: TB.optNonWhitespace,
    status: TB.opt(TB.en(CONVERSATION_STATUSES)),
    tag: TB.optNonEmpty,
    ownedBy: TB.opt(Type.Enum(CONVERSATION_LIST_OWNERS, { description: 'Filter ownership (defaults to all)' })),
    parentConversationId: TB.opt(Type.Integer({ minimum: 1, maximum: MAX_SAFE_INT, description: 'Only direct children of this conversation' })),
    level: TB.opt(Type.Enum(CONVERSATION_LIST_LEVELS, { description: 'Filter hierarchy (defaults to all)' })),
    q: TB.opt(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source, description: 'Optional case-insensitive whitespace-tokenized AND filter matching title, cwd, profileId, or tags' })),
    nodeId: TB.opt(Type.String({ pattern: NODE_ID_PATTERN, description: 'Optional compute node ID filter (exact match; unset conversation nodeId defaults to local)' })),
    cwd: TB.opt(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source, description: 'Optional workspace directory filter (exact match or directory prefix)' })),
    conversationIds: TB.opt(TB.arr(TB.safePosInt, {
      maxItems: MAX_CONVERSATION_LIST_LIMIT,
      description: `Restrict to a JSON array of up to ${MAX_CONVERSATION_LIST_LIMIT} positive conversation IDs. Duplicates count once. [] matches nothing.`,
    })),
    sort: TB.opt(Type.Enum(CONVERSATION_LIST_SORTS, { description: 'Order by updatedAt (default), createdAt or id, descending' })),
    limit: TB.opt(Type.Integer({ minimum: 1, maximum: MAX_CONVERSATION_LIST_LIMIT, description: 'Maximum rows per page (default 50)' })),
    cursor: TB.opt(Type.String({ minLength: 1, maxLength: 256, description: 'nextCursor from the previous page with the same sort and filters' })),
  }),
  profileStarter: ProfileStarterSchema,
  templateSave: TB.strictObj({
    label: Type.String({ description: 'Short human-readable display label shown in the template picker' }),
    prompt: Type.String({
      description:
        'Reusable prompt template filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}}, {{name=default}}, {{name:opt1|opt2}}, {{name?}}, and typed controls {{name@directory|file|model|node|profile}}.',
    }),
    autoSend: TB.opt(Type.Boolean({ description: AUTO_SEND_DESC })),
    model: TB.opt(Type.String({ description: 'Optional model override (provider/model or tier/<id>) applied when triggered' })),
    thinkingLevel: TB.opt(Type.Enum(['', ...MODEL_THINKING_LEVELS] as const, { description: 'Optional reasoning effort override (empty string resets to default)' })),
    modelScope: TB.opt(Type.Enum(PROMPT_MODEL_SCOPES, { description: 'How the model override applies: "nextTurn" (one-turn override) or "session" (persists on conversation)' })),
  }),
  profileCreate: TB.strictObj({
    id: Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.id.source, description: 'Unique Profile ID (e.g. code-reviewer; used for @ mentions and CLI)' }),
    ...PROFILE_COMMON_PROPS,
  }),
  profileUpdate: TB.strictObj({
    id: TB.opt(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.id.source, description: 'Target Profile ID (must match path/selector ID when both are provided)' })),
    ...PROFILE_COMMON_PROPS,
  }),
  skillSave: TB.strictObj({
    skillMd: Type.String({
      pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source,
      description: 'Full UTF-8 SKILL.md body including YAML frontmatter (name and description) followed by Markdown instructions',
    }),
    references: TB.opt(TB.dictOf(TB.str, {
      maxProperties: 100,
      description: 'Optional relative reference file map (POSIX relative path such as references/checklist.md -> UTF-8 content; max 100 files)',
    })),
  }),
  skillKitRecord: TB.strictObj({
    conversationId: TB.opt(Type.Integer({ minimum: 1, maximum: MAX_SAFE_INT })),
    nodeId: TB.opt(TB.nodeId),
    cwd: TB.optNonEmpty,
    remove: TB.optBool,
    profiles: TB.opt(TB.arr(IdString)),
    templates: TB.opt(TB.arr(TemplateIdString)),
    plugins: TB.opt(TB.arr(TB.nonEmpty)),
  }),
  skillKitExport: TB.strictObj({
    skillId: TB.pattern(REQUEST_SCHEMA_PATTERNS.skillId),
    name: TB.optNonWhitespace,
    description: TB.optNonWhitespace,
    version: TB.optNonWhitespace,
    profiles: TB.opt(TB.arr(IdString)),
    includeReferencedSkills: TB.optBool,
    templates: TB.opt(TB.arr(TemplateIdString)),
    plugins: TB.opt(TB.arr(TB.strictObj({ id: TB.nonEmpty, mode: TB.en(SKILL_KIT_PLUGIN_MODES), source: TB.optNonWhitespace }))),
    allowSuspectedSecrets: TB.optBool,
  }),
  providersPut: TB.strictObj({ providers: TB.arr(ProviderItemSchema) }),
  credentialPut: TB.strictObj({ value: TB.nonEmpty }),
  actionInvoke: TB.strictObj({ input: TB.unk, conversationId: TB.optPosInt }),
  pluginConfigPut: TB.strictObj({ values: Type.Record(Type.String(), TB.unk) }),
  pluginInstall: TB.strictObj({ source: TB.nonWhitespace, enable: TB.optBool }),
  pluginDisable: TB.strictObj({ force: TB.optBool }),
  pluginUpdate: TB.strictObj({ source: TB.optNonWhitespace }),
  pluginDoctor: TB.strictObj({ path: TB.optNonWhitespace, id: TB.optNonWhitespace }),
  modelsDefaultPut: TB.strictObj(
    {
      model: TB.optStr,
      thinkingLevel: TB.optStr,
      compactionModel: TB.optStr,
      compactionThinkingLevel: TB.optStr,
      modelThinking: TB.optStr,
      modelThinkingLevel: TB.optStr,
      modelThinkingLevels: TB.opt(TB.dictOf(TB.str)),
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
  modelsFilterPut: TB.strictObj({ provider: TB.optStr, disabledModels: TB.arr(TB.str) }),
  // Note: provider/providers intentionally use non-empty (`=== ''`) semantics, not `\S`.
  modelsRefresh: TB.strictObj({ provider: TB.optNonEmpty, providers: TB.opt(TB.arr(TB.nonEmpty)), force: TB.optBool }),
  modelsTest: TB.strictObj({ provider: TB.nonWhitespace }),
  authPassword: TB.strictObj({ password: TB.nonEmpty }),
  nodeIssue: TB.strictObj({ nodeId: TB.nonEmpty, hubUrl: TB.optStr }),
  nodeUpgrade: TB.strictObj({ targetVersion: TB.opt(Type.String({ maxLength: 64 })), registryUrl: TB.optStr, force: TB.optBool }),
  nodeForward: TB.strictObj({ listenHost: HostString, listenPort: PortInt, targetHost: TB.opt(HostString), targetPort: PortInt }),
  envExec: TB.strictObj({
    command: TB.union([TB.nonWhitespace, TB.arr(TB.str, { minItems: 1 })]),
    nodeId: TB.opt(TB.nodeId),
    cwd: TB.optStr,
    conversationId: TB.optPosInt,
    env: TB.opt(TB.dictOf(TB.pattern(REQUEST_SCHEMA_PATTERNS.noNulByte), { propertyNames: { pattern: REQUEST_SCHEMA_PATTERNS.envName.source } })),
    timeoutMs: TB.opt(Type.Integer({ minimum: 1, maximum: ENV_EXEC_MAX_TIMEOUT_MS })),
    stream: TB.optBool,
  }),
  uiPreferencesPut: TB.strictObj({ sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA }),
})

type R = typeof REQUEST_SCHEMAS
type _RequestLocks = [
  AssertExact<Static<R['profileStarter']>, ProfileStarterPrompt>,
  AssertExact<Omit<Static<R['templateSave']>, 'thinkingLevel'>, Omit<PromptTemplate, 'id' | 'thinkingLevel'>>,
  AssertExact<Static<typeof ProviderItemSchema>, ProviderConfig>,
  AssertExact<Static<R['conversationReset']>, { handoff?: string }>,
  AssertExact<Static<R['conversationCompact']>, { instructions?: string }>,
  AssertExact<Static<R['conversationFork']>, { entryId?: number; title?: string; ownedBy?: 'human' | 'helmx' }>,
  AssertExact<Static<R['conversationWithdraw']>, { submissionId: number }>,
  AssertExact<Static<R['conversationPromote']>, { submissionId: number }>,
  AssertExact<Static<R['conversationBulkDelete']>, ConversationBulkDeleteRequest>,
  AssertExact<Static<R['conversationGrep']>, ConversationGrepOptions>,
  AssertExact<Static<R['conversationSearchQuery']>, { q: string } & ConversationSearchOptions>,
  AssertExact<Static<R['omniboxSearchQuery']>, OmniboxSearchQuery>,
  AssertExact<Static<R['omniboxSuggestQuery']>, OmniboxSuggestQuery>,
  AssertExact<Static<R['conversationListQuery']>, ConversationListQuery>,
  AssertExact<Static<R['nodeUpgrade']>, NodeUpgradeInput>,
  AssertExact<Static<R['envExec']>['command'], EnvExecRequest['command']>,
  AssertExact<Static<R['envExec']>['nodeId'], EnvExecRequest['nodeId']>,
  AssertExact<Static<R['envExec']>['cwd'], EnvExecRequest['cwd']>,
  AssertExact<Static<R['envExec']>['conversationId'], EnvExecRequest['conversationId']>,
  AssertExact<Static<R['envExec']>['timeoutMs'], EnvExecRequest['timeoutMs']>,
  AssertExact<Static<R['envExec']>['stream'], EnvExecRequest['stream']>,
  AssertExact<Static<R['pluginConfigPut']>, { values: Record<string, unknown> }>,
  AssertExact<Static<R['conversationRuntimeModel']>, ConversationRuntimeModelRequest>,
  AssertExact<Static<R['skillSave']>['skillMd'], SkillSaveRequest['skillMd']>,
  AssertExact<keyof Static<R['skillSave']>, keyof SkillSaveRequest>,
  AssertExact<Static<R['skillKitRecord']>, Omit<SkillKitRecordInput, 'id'>>,
  AssertExact<Static<R['skillKitExport']>, SkillKitExportInput>,
  AssertExact<keyof Static<R['uiPreferencesPut']>, keyof UiPreferences>,
  AssertExact<keyof Static<typeof SIDEBAR_VIEWS_PREFERENCE_SCHEMA>, keyof UiPreferences['sidebarViews']>,
  AssertExact<Static<typeof SIDEBAR_VIEWS_PREFERENCE_SCHEMA>['pinnedOrder'], UiPreferences['sidebarViews']['pinnedOrder']>,
]
const _assertRequestLocks: _RequestLocks = [
  true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
  true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
]
void _assertRequestLocks
