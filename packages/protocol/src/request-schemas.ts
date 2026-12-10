/**
 * Single source of truth for server-side HTTP request TypeBox schemas and shared validation regexes.
 *
 * Exported ONLY from `@helmx/protocol` (never from `@helmx/protocol/browser`) so browser bundles
 * do not pull in server-side TypeBox schema builders. Consumed by the kernel's transport-agnostic
 * `packages/kernel/src/shared/request-validation.ts` (`assertBodySchema` / `parseBodyWithSchema`), which both
 * `core:*` actions and the `@helmx/hub-http` domain routes share.
 */
import { Type, type Static } from 'typebox'
import { NODE_ID_PATTERN, NODE_ID_REGEX } from './agent-exec.js'
import type { ProfileStarterPrompt, PromptTemplate, ProviderConfig } from './assets.js'
import { MODEL_REF_PATTERN, PROMPT_MODEL_SCOPES, TEMPLATE_ID_PATTERN } from './assets.js'
import {
  CONVERSATION_LIST_SORTS,
  CONVERSATION_STATUSES,
  MODEL_THINKING_LEVELS,
  type ConversationListFilter,
} from './conversation.js'
import { MAX_CONTEXT_REFERENCES_PER_INPUT } from './context-reference.js'
import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { ENV_EXEC_MAX_TIMEOUT_MS, type EnvExecRequest, type NodeUpgradeInput } from './env-rpc.js'
import type {
  ConversationRuntimeModelRequest,
  ConversationSearchOptions,
  SkillSaveRequest,
} from './http.js'
import { HELMX_LOCALES } from './locale.js'
import type { PluginConfigFieldValue } from './plugin-dto.js'
import {
  OMNIBOX_SURFACE_KINDS,
  type OmniboxSearchQuery,
  type OmniboxSuggestQuery,
} from './search.js'
import { SKILL_ID_PATTERN } from './skill-contract.js'
import {
  MAX_SIDEBAR_VIEW_PREF_ENTRIES,
  SIDEBAR_VIEW_SCREEN_KEY_PATTERN,
  type UiPreferences,
} from './ui-preferences.js'
import {
  SKILL_KIT_PLUGIN_MODES,
  type SkillKitExportInput,
  type SkillKitRecordInput,
} from './skill-kits.js'
import { ENV_NAME_REGEX } from './utils.js'

/** Maximum safe JS integer (`Number.MAX_SAFE_INTEGER`) shared with kernel boundary checks. */
const MAX_SAFE_INTEGER = 9007199254740991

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

/** Reusable TypeBox schema primitives (valid JSON Schema consumed by `@helmx/protocol`'s `validateOrThrow` cache). */
const IdString = Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.id.source })
const NodeIdString = Type.String({ pattern: NODE_ID_PATTERN })
const NonEmptyString = Type.String({ minLength: 1 })
const NonWhitespaceString = Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source })
const SafePositiveInt = Type.Integer({ minimum: 1, maximum: MAX_SAFE_INTEGER })
const SafeNonNegativeInt = Type.Integer({ minimum: 0, maximum: MAX_SAFE_INTEGER })
const ThinkingLevelSchema = Type.Enum(['', ...MODEL_THINKING_LEVELS] as const)
const PromptModelScopeSchema = Type.Enum(PROMPT_MODEL_SCOPES)
const HostString = Type.String({ minLength: 1, pattern: REQUEST_SCHEMA_PATTERNS.host.source })
const PortInt = Type.Integer({ minimum: 1, maximum: 65535 })

const CONVERSATION_COMMON_PROPS = {
  title: Type.Optional(NonEmptyString),
  profileId: Type.Optional(IdString),
  tags: Type.Optional(Type.Array(NonEmptyString)),
  nodeId: Type.Optional(NodeIdString),
  cwd: Type.Optional(Type.String()),
}

const ConversationInitSchema = Type.Object(
  {
    ...CONVERSATION_COMMON_PROPS,
    parentConversationId: Type.Optional(SafePositiveInt),
    model: Type.Optional(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.modelRef.source })),
  },
  { additionalProperties: false },
)

const ConversationPatchSchema = Type.Object(
  {
    ...CONVERSATION_COMMON_PROPS,
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    unread: Type.Optional(Type.Boolean()),
    pinned: Type.Optional(Type.Boolean()),
    clearError: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const ConversationRuntimeModelSchema = Type.Object(
  {
    model: Type.Optional(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.modelRef.source })),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    resetOnRunEnd: Type.Optional(Type.Boolean()),
    clear: Type.Optional(Type.Boolean()),
  },
  {
    additionalProperties: false,
    oneOf: [
      {
        required: ['model'],
        not: { required: ['clear'] },
      },
      {
        required: ['clear'],
        properties: { clear: { const: true } },
        not: {
          anyOf: [
            { required: ['model'] },
            { required: ['thinkingLevel'] },
            { required: ['resetOnRunEnd'] },
          ],
        },
      },
    ],
  },
)

const SkillSaveSchema = Type.Object(
  {
    skillMd: NonWhitespaceString,
    references: Type.Optional(
      Type.Object(
        {},
        {
          additionalProperties: Type.String(),
          maxProperties: 100,
        },
      ),
    ),
  },
  { additionalProperties: false },
)

/** Record route body; `SKILL_CORE_OPERATIONS` adds the path `id` to the `core:skills.kits_record` action input. */
const SkillKitRecordSchema = Type.Object(
  {
    nodeId: Type.Optional(NodeIdString),
    cwd: Type.Optional(NonEmptyString),
    remove: Type.Optional(Type.Boolean()),
    profiles: Type.Optional(Type.Array(IdString)),
    templates: Type.Optional(Type.Array(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.templateId.source }))),
    plugins: Type.Optional(Type.Array(NonEmptyString)),
  },
  { additionalProperties: false },
)

const SkillKitExportPluginSchema = Type.Object(
  {
    id: NonEmptyString,
    mode: Type.Enum(SKILL_KIT_PLUGIN_MODES),
    source: Type.Optional(NonWhitespaceString),
  },
  { additionalProperties: false },
)

/** Export route body, also used as the `core:skills.kits_export` action input. */
const SkillKitExportSchema = Type.Object(
  {
    skillId: Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.skillId.source }),
    name: Type.Optional(NonWhitespaceString),
    description: Type.Optional(NonWhitespaceString),
    version: Type.Optional(NonWhitespaceString),
    profiles: Type.Optional(Type.Array(IdString)),
    includeReferencedSkills: Type.Optional(Type.Boolean()),
    templates: Type.Optional(Type.Array(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.templateId.source }))),
    plugins: Type.Optional(Type.Array(SkillKitExportPluginSchema)),
    allowSuspectedSecrets: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const ConversationInputSchema = Type.Object(
  {
    text: Type.String(),
    whenBusy: Type.Optional(Type.Enum(['steer', 'followUp', 'reject'] as const)),
    whenPendingAsk: Type.Optional(Type.Enum(['supersede', 'reject'] as const)),
    origin: Type.Optional(Type.Enum(['human', 'agent', 'trigger'] as const)),
    meta: Type.Optional(Type.Object({}, { additionalProperties: true })),
    attachments: Type.Optional(Type.Array(IdString)),
    references: Type.Optional(
      Type.Array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT }),
    ),
    replaceFromEntryId: Type.Optional(SafePositiveInt),
    model: Type.Optional(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.modelRef.source })),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    modelScope: Type.Optional(PromptModelScopeSchema),
  },
  { additionalProperties: false },
)

const AskAnswerValueSchema = Type.Union([
  Type.String(),
  Type.Array(NonEmptyString, { maxItems: 32 }),
])

const AskAnswerSchema = Type.Object(
  {
    answers: Type.Object({}, { additionalProperties: AskAnswerValueSchema }),
    expectedStateSeq: Type.Optional(SafeNonNegativeInt),
  },
  { additionalProperties: false },
)

const ConversationResetSchema = Type.Object(
  { handoff: Type.Optional(Type.String()) },
  { additionalProperties: false },
)

const ConversationCompactSchema = Type.Object(
  { instructions: Type.Optional(Type.String()) },
  { additionalProperties: false },
)

const ConversationForkSchema = Type.Object(
  {
    entryId: Type.Optional(SafePositiveInt),
    title: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
)

const ConversationWithdrawSchema = Type.Object(
  { submissionId: SafePositiveInt },
  { additionalProperties: false },
)

const ConversationPromoteQueuedSchema = Type.Object(
  { submissionId: SafePositiveInt },
  { additionalProperties: false },
)

const ConversationBulkDeleteSchema = Type.Object(
  { ids: Type.Array(SafePositiveInt, { minItems: 1, maxItems: 1000 }) },
  { additionalProperties: false },
)

const ConversationSearchQuerySchema = Type.Object(
  {
    q: NonWhitespaceString,
    conversationId: Type.Optional(SafePositiveInt),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
    maxPerConversation: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    profileId: Type.Optional(NonWhitespaceString),
    ownedBy: Type.Optional(Type.Enum(['human', 'helmx'] as const)),
    topLevelOnly: Type.Optional(Type.Boolean()),
    tag: Type.Optional(NonEmptyString),
    updatedAfter: Type.Optional(SafeNonNegativeInt),
    updatedBefore: Type.Optional(SafeNonNegativeInt),
  },
  { additionalProperties: false },
)

const OmniboxSurfaceKindSchema = Type.Enum(OMNIBOX_SURFACE_KINDS)
const OmniboxSurfaceIdSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: REQUEST_SCHEMA_PATTERNS.singleLineTrimmed.source,
})
const OmniboxEntityIdSchema = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: REQUEST_SCHEMA_PATTERNS.singleLineTrimmed.source,
})
const OmniboxSurfaceParamsSchema = Type.String({
  minLength: 1,
  maxLength: 4096,
  pattern: REQUEST_SCHEMA_PATTERNS.nonWhitespace.source,
})

const OMNIBOX_CONTEXT_PROPS = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  locale: Type.Optional(Type.Enum(HELMX_LOCALES)),
  conversationId: Type.Optional(SafePositiveInt),
  pluginId: Type.Optional(OmniboxSurfaceIdSchema),
  screenId: Type.Optional(OmniboxEntityIdSchema),
  profileId: Type.Optional(OmniboxSurfaceIdSchema),
  entityId: Type.Optional(OmniboxEntityIdSchema),
  surfaceParams: Type.Optional(OmniboxSurfaceParamsSchema),
}

const OmniboxSearchQuerySchema = Type.Object(
  {
    q: NonWhitespaceString,
    surface: Type.Optional(OmniboxSurfaceKindSchema),
    ...OMNIBOX_CONTEXT_PROPS,
    contextOnly: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const OmniboxSuggestQuerySchema = Type.Object(
  {
    surface: OmniboxSurfaceKindSchema,
    ...OMNIBOX_CONTEXT_PROPS,
  },
  { additionalProperties: false },
)

const ConversationListQuerySchema = Type.Object(
  {
    profileId: Type.Optional(NonWhitespaceString),
    status: Type.Optional(Type.Enum(CONVERSATION_STATUSES)),
    tag: Type.Optional(NonEmptyString),
    ownedBy: Type.Optional(Type.Enum(['human', 'helmx'] as const)),
    parentConversationId: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_SAFE_INTEGER,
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
        description:
          'Optional case-insensitive whitespace-tokenized AND filter matching title, cwd, profileId, or tags',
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
  },
  { additionalProperties: false },
)

const ProfileStarterSchema = Type.Object(
  {
    label: Type.String(),
    prompt: Type.String({
      description:
        'Starter prompt filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}} (required), {{name=default}} (default value), {{name:opt1|opt2}} (single-select enum, defaults to first option), {{name?}} (optional), and typed controls {{name@directory|file|model|node|profile}}.',
    }),
    pinToEmpty: Type.Optional(Type.Boolean()),
    autoSend: Type.Optional(
      Type.Boolean({
        description:
          'Submit immediately on trigger when the draft text is empty and the conversation is ready (defaults to false; rejected when prompt contains {{...}} slots)',
      }),
    ),
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(Type.String()),
    modelScope: Type.Optional(PromptModelScopeSchema),
  },
  { additionalProperties: false },
)

const TemplateSaveSchema = Type.Object(
  {
    label: Type.String(),
    prompt: Type.String({
      description:
        'Reusable prompt template filled into the composer on click (or sent immediately when autoSend is true). Supports interactive template slots: {{name}}, {{name=default}}, {{name:opt1|opt2}}, {{name?}}, and typed controls {{name@directory|file|model|node|profile}}.',
    }),
    autoSend: Type.Optional(
      Type.Boolean({
        description:
          'Submit immediately on trigger when the draft text is empty and the conversation is ready (defaults to false; rejected when prompt contains {{...}} slots)',
      }),
    ),
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    modelScope: Type.Optional(PromptModelScopeSchema),
  },
  { additionalProperties: false },
)

const PROFILE_COMMON_PROPS = {
  name: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(ThinkingLevelSchema),
  nodeId: Type.Optional(NodeIdString),
  cwd: Type.Optional(NonEmptyString),
  tags: Type.Optional(Type.Array(NonEmptyString)),
  skills: Type.Optional(Type.Array(Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.skillId.source }))),
  starters: Type.Optional(Type.Array(ProfileStarterSchema)),
  managedByPlugin: Type.Optional(Type.String()),
  restrictToCwd: Type.Optional(Type.Boolean()),
  system: Type.Optional(Type.String()),
}

const ProfileCreateSchema = Type.Object(
  { id: IdString, ...PROFILE_COMMON_PROPS },
  { additionalProperties: false },
)

const ProfileUpdateSchema = Type.Object(
  { id: Type.Optional(IdString), ...PROFILE_COMMON_PROPS },
  { additionalProperties: false },
)

const ProviderItemSchema = Type.Object(
  {
    id: IdString,
    protocol: Type.Enum(['openai', 'anthropic'] as const),
    baseUrl: Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.httpUrlPrefix.source }),
    models: Type.Array(Type.String()),
    label: Type.Optional(Type.String()),
    enabled: Type.Boolean(),
  },
  { additionalProperties: false },
)

const ProvidersPutSchema = Type.Object(
  { providers: Type.Array(ProviderItemSchema) },
  { additionalProperties: false },
)

const CredentialPutSchema = Type.Object(
  { value: NonEmptyString },
  { additionalProperties: false },
)

const ActionInvokeSchema = Type.Object(
  {
    // input can be any JSON value (including null); only key presence is required.
    input: Type.Unknown(),
    conversationId: Type.Optional(SafePositiveInt),
  },
  { additionalProperties: false },
)

const PluginConfigValueSchema = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
  Type.Array(Type.String()),
  Type.Null(),
])

const PluginConfigPutSchema = Type.Object(
  {
    values: Type.Object(
      {},
      { additionalProperties: PluginConfigValueSchema },
    ),
  },
  { additionalProperties: false },
)

const PluginInstallSchema = Type.Object(
  {
    source: NonWhitespaceString,
    enable: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const PluginDisableSchema = Type.Object(
  { force: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
)

const PluginUpdateSchema = Type.Object(
  { source: Type.Optional(NonWhitespaceString) },
  { additionalProperties: false },
)

const PluginDoctorSchema = Type.Object(
  {
    path: Type.Optional(NonWhitespaceString),
    id: Type.Optional(NonWhitespaceString),
  },
  { additionalProperties: false },
)

// At least one of model, thinkingLevel, compactionModel, compactionThinkingLevel, or the per-model pair
// (modelThinking + modelThinkingLevel together) is required (anyOf); empty string clears the matching override.
const ModelsDefaultPutSchema = Type.Object(
  {
    model: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(Type.String()),
    compactionModel: Type.Optional(Type.String()),
    compactionThinkingLevel: Type.Optional(Type.String()),
    modelThinking: Type.Optional(Type.String()),
    modelThinkingLevel: Type.Optional(Type.String()),
    modelThinkingLevels: Type.Optional(Type.Object({}, { additionalProperties: Type.String() })),
  },
  {
    additionalProperties: false,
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

const ModelsFilterPutSchema = Type.Object(
  {
    provider: Type.Optional(Type.String()),
    disabledModels: Type.Array(Type.String()),
  },
  { additionalProperties: false },
)

// Note: provider/providers non-emptiness uses `=== ''` semantics (historically allows whitespace strings);
// do not add a `\S` pattern to avoid tightening behavior.
const ModelsRefreshSchema = Type.Object(
  {
    provider: Type.Optional(NonEmptyString),
    providers: Type.Optional(Type.Array(NonEmptyString)),
    force: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

// Enforce strict password payload shape without unknown extra properties.
const AuthPasswordSchema = Type.Object(
  { password: NonEmptyString },
  { additionalProperties: false },
)

const NodeIssueSchema = Type.Object(
  {
    nodeId: NonEmptyString,
    hubUrl: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
)

// targetVersion also requires strict SemVer validation (pure ASCII, consistent length bounds);
// registryUrl must be parseable and include a hostname.
const NodeUpgradeSchema = Type.Object(
  {
    targetVersion: Type.Optional(Type.String({ maxLength: 64 })),
    registryUrl: Type.Optional(Type.String()),
    force: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const NodeForwardSchema = Type.Object(
  {
    listenHost: HostString,
    listenPort: PortInt,
    targetHost: Type.Optional(HostString),
    targetPort: PortInt,
  },
  { additionalProperties: false },
)

const EnvExecSchema = Type.Object(
  {
    command: Type.Union([
      NonWhitespaceString,
      Type.Array(Type.String(), { minItems: 1 }),
    ]),
    nodeId: Type.Optional(NodeIdString),
    // Cross-platform cwd absoluteness (POSIX/drive/UNC) is a semantic rule validated explicitly in the handler.
    cwd: Type.Optional(Type.String()),
    conversationId: Type.Optional(SafePositiveInt),
    env: Type.Optional(
      Type.Object(
        {},
        {
          propertyNames: { pattern: REQUEST_SCHEMA_PATTERNS.envName.source },
          additionalProperties: Type.String({ pattern: REQUEST_SCHEMA_PATTERNS.noNulByte.source }),
        },
      ),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: ENV_EXEC_MAX_TIMEOUT_MS })),
    stream: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

const SidebarViewsPreferenceSchema = Type.Object(
  {
    pinnedOverrides: Type.Object(
      {},
      {
        propertyNames: { pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN },
        additionalProperties: Type.Boolean(),
        maxProperties: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
      },
    ),
    pinnedOrder: Type.Array(Type.String({ pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN }), {
      maxItems: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
)

const UiPreferencesPutSchema = Type.Object(
  {
    sidebarViews: SidebarViewsPreferenceSchema,
  },
  { additionalProperties: false },
)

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
  authPassword: AuthPasswordSchema,
  nodeIssue: NodeIssueSchema,
  nodeUpgrade: NodeUpgradeSchema,
  nodeForward: NodeForwardSchema,
  envExec: EnvExecSchema,
  uiPreferencesPut: UiPreferencesPutSchema,
})

// ---------------------------------------------------------------------------
// Bi-directional compile-time locks against protocol DTO interfaces
// ---------------------------------------------------------------------------

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never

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
  AssertExact<keyof Static<typeof SidebarViewsPreferenceSchema>, keyof UiPreferences['sidebarViews']>,
  AssertExact<Static<typeof SidebarViewsPreferenceSchema>['pinnedOrder'], UiPreferences['sidebarViews']['pinnedOrder']>,
] = [
  true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
  true, true, true, true, true, true, true, true, true, true,
]
void _requestSchemaParityLocks
