/**
 * Single source of truth for server-side HTTP request TypeBox schemas and shared validation regexes.
 * Exported ONLY from `@helmx/protocol` (never from `@helmx/protocol/browser`).
 */
import { Type, type Static } from 'typebox'
import { NODE_ID_PATTERN, NODE_ID_REGEX } from './agent-exec.js'
import type { ProfileStarterPrompt, PromptTemplate, ProviderConfig } from './assets.js'
import { MODEL_REF_PATTERN, PROMPT_MODEL_SCOPES, TEMPLATE_ID_PATTERN } from './assets.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT } from './context-reference.js'
import {
  CONVERSATION_LIST_SORTS,
  CONVERSATION_STATUSES,
  MODEL_THINKING_LEVELS,
  type ConversationListFilter,
} from './conversation.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { ENV_EXEC_MAX_TIMEOUT_MS, type EnvExecRequest, type NodeUpgradeInput } from './env-rpc.js'
import type { ConversationRuntimeModelRequest, ConversationSearchOptions, SkillSaveRequest } from './http.js'
import { HELMX_LOCALES } from './locale.js'
import type { PluginConfigFieldValue } from './plugin-dto.js'
import { OMNIBOX_SURFACE_KINDS, type OmniboxSearchQuery, type OmniboxSuggestQuery } from './search.js'
import { SKILL_ID_PATTERN } from './skill-contract.js'
import { SKILL_KIT_PLUGIN_MODES, type SkillKitExportInput, type SkillKitRecordInput } from './skill-kits.js'
import { MAX_SAFE_INT, SIDEBAR_VIEWS_PREFERENCE_SCHEMA, TB, type AssertExact } from './typebox-primitives.js'
import type { UiPreferences } from './ui-preferences.js'
import { ENV_NAME_REGEX } from './utils.js'

/** Single source of truth for reusable HTTP request field validation regex patterns. */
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
const ThinkingLevelSchema = Type.Enum(['', ...MODEL_THINKING_LEVELS] as const)
const PromptModelScopeSchema = Type.Enum(PROMPT_MODEL_SCOPES)
const HostString = TB.pattern(REQUEST_SCHEMA_PATTERNS.host, { minLength: 1 })
const PortInt = Type.Integer({ minimum: 1, maximum: 65535 })
const OwnershipSchema = Type.Enum(['human', 'helmx'] as const)

const CONVERSATION_COMMON_PROPS = {
  title: Type.Optional(TB.nonEmpty),
  profileId: Type.Optional(IdString),
  tags: Type.Optional(Type.Array(TB.nonEmpty)),
  nodeId: Type.Optional(TB.nodeId),
  cwd: Type.Optional(Type.String()),
}

const ConversationInitSchema = TB.strictObj({
  ...CONVERSATION_COMMON_PROPS,
  parentConversationId: Type.Optional(TB.safePosInt),
  model: Type.Optional(ModelRefString),
})

const ConversationPatchSchema = TB.strictObj({
  ...CONVERSATION_COMMON_PROPS,
  model: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(ThinkingLevelSchema),
  unread: Type.Optional(Type.Boolean()),
  pinned: Type.Optional(Type.Boolean()),
  clearError: Type.Optional(Type.Boolean()),
})

const ConversationRuntimeModelSchema = TB.strictObj(
  {
    model: Type.Optional(ModelRefString),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    resetOnRunEnd: Type.Optional(Type.Boolean()),
    clear: Type.Optional(Type.Boolean()),
  },
  {
    oneOf: [
      { required: ['model'], not: { required: ['clear'] } },
      {
        required: ['clear'],
        properties: { clear: { const: true } },
        not: { anyOf: [{ required: ['model'] }, { required: ['thinkingLevel'] }, { required: ['resetOnRunEnd'] }] },
      },
    ],
  },
)

const SkillSaveSchema = TB.strictObj({
  skillMd: Type.String({
    pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source,
    description:
      'Full UTF-8 SKILL.md body including YAML frontmatter (name and description) followed by Markdown instructions',
  }),
  references: Type.Optional(
    TB.dictOf(Type.String(), {
      maxProperties: 100,
      description:
        'Optional relative reference file map (POSIX relative path such as references/checklist.md -> UTF-8 content; max 100 files)',
    }),
  ),
})

/** Record route body; `SKILL_CORE_OPERATIONS` adds the path `id` to the `core:skills.kits_record` action input. */
const SkillKitRecordSchema = TB.strictObj({
  nodeId: Type.Optional(TB.nodeId),
  cwd: Type.Optional(TB.nonEmpty),
  remove: Type.Optional(Type.Boolean()),
  profiles: Type.Optional(Type.Array(IdString)),
  templates: Type.Optional(Type.Array(TemplateIdString)),
  plugins: Type.Optional(Type.Array(TB.nonEmpty)),
})

const SkillKitExportPluginSchema = TB.strictObj({
  id: TB.nonEmpty,
  mode: Type.Enum(SKILL_KIT_PLUGIN_MODES),
  source: Type.Optional(TB.nonWhitespace),
})

/** Export route body, also used as the `core:skills.kits_export` action input. */
const SkillKitExportSchema = TB.strictObj({
  skillId: TB.pattern(REQUEST_SCHEMA_PATTERNS.skillId),
  name: Type.Optional(TB.nonWhitespace),
  description: Type.Optional(TB.nonWhitespace),
  version: Type.Optional(TB.nonWhitespace),
  profiles: Type.Optional(Type.Array(IdString)),
  includeReferencedSkills: Type.Optional(Type.Boolean()),
  templates: Type.Optional(Type.Array(TemplateIdString)),
  plugins: Type.Optional(Type.Array(SkillKitExportPluginSchema)),
  allowSuspectedSecrets: Type.Optional(Type.Boolean()),
})

const ConversationInputSchema = TB.strictObj({
  text: Type.String(),
  whenBusy: Type.Optional(Type.Enum(['steer', 'followUp', 'reject'] as const)),
  whenPendingAsk: Type.Optional(Type.Enum(['supersede', 'reject'] as const)),
  origin: Type.Optional(Type.Enum(['human', 'agent', 'trigger'] as const)),
  meta: Type.Optional(Type.Object({}, { additionalProperties: true })),
  attachments: Type.Optional(Type.Array(IdString)),
  references: Type.Optional(
    Type.Array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT }),
  ),
  replaceFromEntryId: Type.Optional(TB.safePosInt),
  model: Type.Optional(ModelRefString),
  thinkingLevel: Type.Optional(ThinkingLevelSchema),
  modelScope: Type.Optional(PromptModelScopeSchema),
})

const AskAnswerValueSchema = Type.Union([Type.String(), Type.Array(TB.nonEmpty, { maxItems: 32 })])
const AskAnswerSchema = TB.strictObj({
  answers: TB.dictOf(AskAnswerValueSchema),
  expectedStateSeq: Type.Optional(TB.safeNonNegInt),
})

const ConversationResetSchema = TB.strictObj({ handoff: Type.Optional(Type.String()) })
const ConversationCompactSchema = TB.strictObj({ instructions: Type.Optional(Type.String()) })
const ConversationForkSchema = TB.strictObj({
  entryId: Type.Optional(TB.safePosInt),
  title: Type.Optional(TB.nonEmpty),
})
const ConversationWithdrawSchema = TB.strictObj({ submissionId: TB.safePosInt })
const ConversationPromoteQueuedSchema = TB.strictObj({ submissionId: TB.safePosInt })
const ConversationBulkDeleteSchema = TB.strictObj({ ids: Type.Array(TB.safePosInt, { minItems: 1, maxItems: 1000 }) })

const ConversationSearchQuerySchema = TB.strictObj({
  q: TB.nonWhitespace,
  conversationId: Type.Optional(TB.safePosInt),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
  maxPerConversation: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  profileId: Type.Optional(TB.nonWhitespace),
  ownedBy: Type.Optional(OwnershipSchema),
  topLevelOnly: Type.Optional(Type.Boolean()),
  tag: Type.Optional(TB.nonEmpty),
  updatedAfter: Type.Optional(TB.safeNonNegInt),
  updatedBefore: Type.Optional(TB.safeNonNegInt),
})

const OmniboxSurfaceKindSchema = Type.Enum(OMNIBOX_SURFACE_KINDS)
const OmniboxSurfaceIdSchema = TB.pattern(REQUEST_SCHEMA_PATTERNS.singleLineTrimmed, { minLength: 1, maxLength: 128 })
const OmniboxEntityIdSchema = TB.pattern(REQUEST_SCHEMA_PATTERNS.singleLineTrimmed, { minLength: 1, maxLength: 256 })

const OMNIBOX_CONTEXT_PROPS = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  locale: Type.Optional(Type.Enum(HELMX_LOCALES)),
  conversationId: Type.Optional(TB.safePosInt),
  pluginId: Type.Optional(OmniboxSurfaceIdSchema),
  screenId: Type.Optional(OmniboxEntityIdSchema),
  profileId: Type.Optional(OmniboxSurfaceIdSchema),
  entityId: Type.Optional(OmniboxEntityIdSchema),
  surfaceParams: Type.Optional(TB.pattern(REQUEST_SCHEMA_PATTERNS.nonWhitespace, { minLength: 1, maxLength: 4096 })),
}

const OmniboxSearchQuerySchema = TB.strictObj({
  q: TB.nonWhitespace,
  surface: Type.Optional(OmniboxSurfaceKindSchema),
  ...OMNIBOX_CONTEXT_PROPS,
  contextOnly: Type.Optional(Type.Boolean()),
})

const OmniboxSuggestQuerySchema = TB.strictObj({
  surface: OmniboxSurfaceKindSchema,
  ...OMNIBOX_CONTEXT_PROPS,
})

const ConversationListQuerySchema = TB.strictObj({
  profileId: Type.Optional(TB.nonWhitespace),
  status: Type.Optional(Type.Enum(CONVERSATION_STATUSES)),
  tag: Type.Optional(TB.nonEmpty),
  ownedBy: Type.Optional(OwnershipSchema),
  parentConversationId: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_SAFE_INT,
      description:
        'Filter direct child conversations of this parent conversation ID (mutually exclusive with topLevelOnly: true and all: true)',
    }),
  ),
  topLevelOnly: Type.Optional(
    Type.Boolean({
      description:
        'Filter top-level conversations only (defaults to true unless parentConversationId or all: true is set; pass false to include child conversations; true is mutually exclusive with parentConversationId and all: true)',
    }),
  ),
  all: Type.Optional(
    Type.Boolean({
      description:
        'List all conversations including child and helmx-owned sessions (mutually exclusive with parentConversationId and topLevelOnly: true)',
    }),
  ),
  q: Type.Optional(
    Type.String({
      pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source,
      description: 'Optional case-insensitive whitespace-tokenized AND filter matching title, cwd, profileId, or tags',
    }),
  ),
  nodeId: Type.Optional(
    Type.String({
      pattern: NODE_ID_PATTERN,
      description: 'Optional compute node ID filter (exact match; unset conversation nodeId defaults to local)',
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source,
      description: 'Optional workspace directory filter (exact match or directory prefix)',
    }),
  ),
  sort: Type.Optional(
    Type.Enum(CONVERSATION_LIST_SORTS, {
      description: "Sort order: 'id' (default, newest created first) or 'updatedAt' (most recently updated first)",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 500,
      description: 'Optional maximum number of conversations to return (1..500; omit to return all matching)',
    }),
  ),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: 100_000,
      description: 'Optional number of conversations to skip after filtering and sorting (0..100000, default 0)',
    }),
  ),
})

const AUTO_SEND_DESC =
  'Submit immediately on trigger when the draft text is empty and the conversation is ready (defaults to false; rejected when prompt contains {{...}} slots)'

const ProfileStarterSchema = TB.strictObj({
  label: Type.String(),
  prompt: Type.String({
    description:
      'Starter prompt filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}} (required), {{name=default}} (default value), {{name:opt1|opt2}} (single-select enum, defaults to first option), {{name?}} (optional), and typed controls {{name@directory|file|model|node|profile}}.',
  }),
  pinToEmpty: Type.Optional(Type.Boolean()),
  autoSend: Type.Optional(Type.Boolean({ description: AUTO_SEND_DESC })),
  model: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
  modelScope: Type.Optional(PromptModelScopeSchema),
})

const TemplateSaveSchema = TB.strictObj({
  label: Type.String({ description: 'Short human-readable display label shown in the template picker' }),
  prompt: Type.String({
    description:
      'Reusable prompt template filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}}, {{name=default}}, {{name:opt1|opt2}}, {{name?}}, and typed controls {{name@directory|file|model|node|profile}}.',
  }),
  autoSend: Type.Optional(Type.Boolean({ description: AUTO_SEND_DESC })),
  model: Type.Optional(
    Type.String({ description: 'Optional model override (provider/model or tier/<id>) applied when triggered' }),
  ),
  thinkingLevel: Type.Optional(
    Type.Enum(['', ...MODEL_THINKING_LEVELS] as const, {
      description: 'Optional reasoning effort override (empty string resets to default)',
    }),
  ),
  modelScope: Type.Optional(
    Type.Enum(PROMPT_MODEL_SCOPES, {
      description: 'How the model override applies: "nextTurn" (one-turn override) or "session" (persists on conversation)',
    }),
  ),
})

const PROFILE_COMMON_PROPS = {
  name: Type.Optional(Type.String({ description: 'Human-readable Profile display name' })),
  model: Type.Optional(
    Type.String({ description: 'Default model ref (provider/model or tier/<id>); omit to follow global default' }),
  ),
  thinkingLevel: Type.Optional(
    Type.Enum(['', ...MODEL_THINKING_LEVELS] as const, {
      description: 'Default reasoning effort for this Profile (empty string clears override)',
    }),
  ),
  nodeId: Type.Optional(
    Type.String({
      pattern: NODE_ID_PATTERN,
      description: 'Default compute node ID ("local" or registered remote node ID)',
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      minLength: 1,
      description: 'Default absolute working directory on nodeId for conversations using this Profile',
    }),
  ),
  tags: Type.Optional(
    Type.Array(TB.nonEmpty, { description: 'Optional default tags applied to conversations created with this Profile' }),
  ),
  skills: Type.Optional(
    Type.Array(TB.pattern(REQUEST_SCHEMA_PATTERNS.skillId), {
      description: 'Optional skill ID allowlist (omit to allow all visible skills; empty array disables skills)',
    }),
  ),
  starters: Type.Optional(
    Type.Array(ProfileStarterSchema, { description: 'Up to 6 starter prompt buttons shown on empty standby sessions' }),
  ),
  managedByPlugin: Type.Optional(
    Type.String({ description: 'Plugin ownership marker (reserved for plugin-managed Profiles; rejected for user spoofing)' }),
  ),
  restrictToCwd: Type.Optional(
    Type.Boolean({
      description:
        'Application-layer guardrail restricting file tools and subagent cwd inside the conversation working directory (not an OS sandbox)',
    }),
  ),
  system: Type.Optional(
    Type.String({
      description:
        'Full Profile SYSTEM.md instructions (role responsibilities, fixed conventions, output format; omit on update to keep existing SYSTEM.md)',
    }),
  ),
}

const ProfileCreateSchema = TB.strictObj({
  id: Type.String({
    pattern: REQUEST_SCHEMA_PATTERNS.id.source,
    description: 'Unique Profile ID (e.g. code-reviewer; used for @ mentions and CLI)',
  }),
  ...PROFILE_COMMON_PROPS,
})
const ProfileUpdateSchema = TB.strictObj({
  id: Type.Optional(
    Type.String({
      pattern: REQUEST_SCHEMA_PATTERNS.id.source,
      description: 'Target Profile ID (must match path/selector ID when both are provided)',
    }),
  ),
  ...PROFILE_COMMON_PROPS,
})

const ProviderItemSchema = TB.strictObj({
  id: IdString,
  protocol: Type.Enum(['openai', 'anthropic'] as const),
  baseUrl: TB.pattern(REQUEST_SCHEMA_PATTERNS.httpUrlPrefix),
  models: Type.Array(Type.String()),
  label: Type.Optional(Type.String()),
  enabled: Type.Boolean(),
})

const ProvidersPutSchema = TB.strictObj({ providers: Type.Array(ProviderItemSchema) })
const CredentialPutSchema = TB.strictObj({ value: TB.nonEmpty })
const ActionInvokeSchema = TB.strictObj({
  // input can be any JSON value (including null); only key presence is required.
  input: Type.Unknown(),
  conversationId: Type.Optional(TB.safePosInt),
})

const PluginConfigValueSchema = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
  Type.Array(Type.String()),
  Type.Null(),
])

const PluginConfigPutSchema = TB.strictObj({ values: TB.dictOf(PluginConfigValueSchema) })
const PluginInstallSchema = TB.strictObj({ source: TB.nonWhitespace, enable: Type.Optional(Type.Boolean()) })
const PluginDisableSchema = TB.strictObj({ force: Type.Optional(Type.Boolean()) })
const PluginUpdateSchema = TB.strictObj({ source: Type.Optional(TB.nonWhitespace) })
const PluginDoctorSchema = TB.strictObj({ path: Type.Optional(TB.nonWhitespace), id: Type.Optional(TB.nonWhitespace) })

const ModelsDefaultPutSchema = TB.strictObj(
  {
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(Type.String()),
    compactionModel: Type.Optional(Type.String()),
    compactionThinkingLevel: Type.Optional(Type.String()),
    modelThinking: Type.Optional(Type.String()),
    modelThinkingLevel: Type.Optional(Type.String()),
    modelThinkingLevels: Type.Optional(TB.dictOf(Type.String())),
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
)

const ModelsFilterPutSchema = TB.strictObj({
  provider: Type.Optional(Type.String()),
  disabledModels: Type.Array(Type.String()),
})

// Note: provider/providers non-emptiness uses `=== ''` semantics (historically allows whitespace strings);
// do not add a `\S` pattern to avoid tightening behavior.
const ModelsRefreshSchema = TB.strictObj({
  provider: Type.Optional(TB.nonEmpty),
  providers: Type.Optional(Type.Array(TB.nonEmpty)),
  force: Type.Optional(Type.Boolean()),
})
const ModelsTestSchema = TB.strictObj({
  provider: TB.nonWhitespace,
})

const AuthPasswordSchema = TB.strictObj({ password: TB.nonEmpty })
const NodeIssueSchema = TB.strictObj({ nodeId: TB.nonEmpty, hubUrl: Type.Optional(Type.String()) })
const NodeUpgradeSchema = TB.strictObj({
  targetVersion: Type.Optional(Type.String({ maxLength: 64 })),
  registryUrl: Type.Optional(Type.String()),
  force: Type.Optional(Type.Boolean()),
})
const NodeForwardSchema = TB.strictObj({
  listenHost: HostString,
  listenPort: PortInt,
  targetHost: Type.Optional(HostString),
  targetPort: PortInt,
})

const EnvExecSchema = TB.strictObj({
  command: Type.Union([TB.nonWhitespace, Type.Array(Type.String(), { minItems: 1 })]),
  nodeId: Type.Optional(TB.nodeId),
  cwd: Type.Optional(Type.String()),
  conversationId: Type.Optional(TB.safePosInt),
  env: Type.Optional(
    TB.dictOf(TB.pattern(REQUEST_SCHEMA_PATTERNS.noNulByte), {
      propertyNames: { pattern: REQUEST_SCHEMA_PATTERNS.envName.source },
    }),
  ),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: ENV_EXEC_MAX_TIMEOUT_MS })),
  stream: Type.Optional(Type.Boolean()),
})

const UiPreferencesPutSchema = TB.strictObj({ sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA })

/** Single source of truth for validated HTTP request TypeBox schemas across kernel routes and boundary parsers. */
export const REQUEST_SCHEMAS = Object.freeze({
  conversationInit: ConversationInitSchema,
  conversationPatch: ConversationPatchSchema,
  conversationRuntimeModel: ConversationRuntimeModelSchema,
  conversationInput: ConversationInputSchema,
  askAnswer: AskAnswerSchema,
  conversationReset: ConversationResetSchema,
  conversationCompact: ConversationCompactSchema,
  conversationFork: ConversationForkSchema,
  conversationWithdraw: ConversationWithdrawSchema,
  conversationPromote: ConversationPromoteQueuedSchema,
  conversationBulkDelete: ConversationBulkDeleteSchema,
  conversationSearchQuery: ConversationSearchQuerySchema,
  omniboxSearchQuery: OmniboxSearchQuerySchema,
  omniboxSuggestQuery: OmniboxSuggestQuerySchema,
  conversationListQuery: ConversationListQuerySchema,
  profileStarter: ProfileStarterSchema,
  templateSave: TemplateSaveSchema,
  profileCreate: ProfileCreateSchema,
  profileUpdate: ProfileUpdateSchema,
  skillSave: SkillSaveSchema,
  skillKitRecord: SkillKitRecordSchema,
  skillKitExport: SkillKitExportSchema,
  providersPut: ProvidersPutSchema,
  credentialPut: CredentialPutSchema,
  actionInvoke: ActionInvokeSchema,
  pluginConfigPut: PluginConfigPutSchema,
  pluginInstall: PluginInstallSchema,
  pluginDisable: PluginDisableSchema,
  pluginUpdate: PluginUpdateSchema,
  pluginDoctor: PluginDoctorSchema,
  modelsDefaultPut: ModelsDefaultPutSchema,
  modelsFilterPut: ModelsFilterPutSchema,
  modelsRefresh: ModelsRefreshSchema,
  modelsTest: ModelsTestSchema,
  authPassword: AuthPasswordSchema,
  nodeIssue: NodeIssueSchema,
  nodeUpgrade: NodeUpgradeSchema,
  nodeForward: NodeForwardSchema,
  envExec: EnvExecSchema,
  uiPreferencesPut: UiPreferencesPutSchema,
})

const _requestSchemaParityLocks: [
  AssertExact<Static<typeof ProfileStarterSchema>, ProfileStarterPrompt>,
  AssertExact<Omit<Static<typeof TemplateSaveSchema>, 'thinkingLevel'>, Omit<PromptTemplate, 'id' | 'thinkingLevel'>>,
  AssertExact<Static<typeof ProviderItemSchema>, ProviderConfig>,
  AssertExact<Static<typeof ConversationResetSchema>, { handoff?: string }>,
  AssertExact<Static<typeof ConversationCompactSchema>, { instructions?: string }>,
  AssertExact<Static<typeof ConversationForkSchema>, { entryId?: number; title?: string }>,
  AssertExact<Static<typeof ConversationWithdrawSchema>, { submissionId: number }>,
  AssertExact<Static<typeof ConversationPromoteQueuedSchema>, { submissionId: number }>,
  AssertExact<Static<typeof ConversationBulkDeleteSchema>, { ids: number[] }>,
  AssertExact<Static<typeof ConversationSearchQuerySchema>, { q: string } & ConversationSearchOptions>,
  AssertExact<Static<typeof OmniboxSearchQuerySchema>, OmniboxSearchQuery>,
  AssertExact<Static<typeof OmniboxSuggestQuerySchema>, OmniboxSuggestQuery>,
  AssertExact<Static<typeof ConversationListQuerySchema>, ConversationListFilter & { all?: boolean }>,
  AssertExact<Static<typeof NodeUpgradeSchema>, NodeUpgradeInput>,
  AssertExact<Static<typeof EnvExecSchema>['command'], EnvExecRequest['command']>,
  AssertExact<Static<typeof EnvExecSchema>['nodeId'], EnvExecRequest['nodeId']>,
  AssertExact<Static<typeof EnvExecSchema>['cwd'], EnvExecRequest['cwd']>,
  AssertExact<Static<typeof EnvExecSchema>['conversationId'], EnvExecRequest['conversationId']>,
  AssertExact<Static<typeof EnvExecSchema>['timeoutMs'], EnvExecRequest['timeoutMs']>,
  AssertExact<Static<typeof EnvExecSchema>['stream'], EnvExecRequest['stream']>,
  AssertExact<Static<typeof PluginConfigValueSchema>, PluginConfigFieldValue | null>,
  AssertExact<Static<typeof ConversationRuntimeModelSchema>, ConversationRuntimeModelRequest>,
  AssertExact<Static<typeof SkillSaveSchema>['skillMd'], SkillSaveRequest['skillMd']>,
  AssertExact<keyof Static<typeof SkillSaveSchema>, keyof SkillSaveRequest>,
  AssertExact<Static<typeof SkillKitRecordSchema>, Omit<SkillKitRecordInput, 'id'>>,
  AssertExact<Static<typeof SkillKitExportSchema>, SkillKitExportInput>,
  AssertExact<keyof Static<typeof UiPreferencesPutSchema>, keyof UiPreferences>,
  AssertExact<keyof Static<typeof SIDEBAR_VIEWS_PREFERENCE_SCHEMA>, keyof UiPreferences['sidebarViews']>,
  AssertExact<
    Static<typeof SIDEBAR_VIEWS_PREFERENCE_SCHEMA>['pinnedOrder'],
    UiPreferences['sidebarViews']['pinnedOrder']
  >,
] = [
  true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
  true, true, true, true, true, true, true, true, true, true,
]
void _requestSchemaParityLocks
