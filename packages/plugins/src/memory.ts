/**
 * builtin:memory: autonomous per-Profile hierarchical long-term memory plugin
 * (L0 `MEMORY.md`, L1 `memory/<topic>.md`, `update_memory`, and daily Dream).
 */
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  PROFILE_DETAIL_SECTION_SLOT,
  s,
  type ExternalAgentContextCapability,
  type ExternalAgentContextContribution,
  type ExternalAgentContextMcpInfo,
  type ExternalAgentMcpActionTool,
  type HelmxHostProfilesPort,
  type Infer,
  type PluginActionContext,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { reportPluginError } from './shared-helpers.js'
import {
  assertTopicId,
  collapseTopicDescription,
  isMemorySessionEligible,
  MEMORY_PLUGIN_ID,
  MAX_MEMORY_CHARS,
  MAX_TOPIC_CHARS,
  MemoryStore,
  type MemoryTopicSummary,
} from './memory/store.js'
import {
  createDreamEngine,
  defaultDreamTimezone,
  type DreamDoc,
  type DreamEngineOptions,
  type DreamRunSummary,
  type DreamStatusView,
} from './memory/dream.js'

export const MEMORY_SKILL_ID = 'memory' as const
export {
  assertTopicId,
  collapseTopicDescription,
  deriveTopicDescription,
  isMemorySessionEligible,
  isValidTopicId,
  MEMORY_PLUGIN_ID,
  MAX_MEMORY_CHARS,
  MAX_TOPIC_CHARS,
  MAX_TOPIC_DESCRIPTION_CHARS,
  MAX_TOPICS_PER_PROFILE,
  TOPIC_ID_RE,
  MEMORY_DEFAULT,
  MemoryStore,
  parseTopicMarkdown,
  serializeTopicMarkdown,
  type DreamCommitResult,
  type DreamMemoryCommitPatch,
  type DreamTopicPatch,
  type MemorySearchMatch,
  type MemorySnapshot,
  type MemoryTopicDetail,
  type MemoryTopicSummary,
} from './memory/store.js'
export {
  AUTO_TRIGGER_FAILURE_COOLDOWN_MS,
  boundHeadTailExcerpt,
  buildDreamCompactSystemPrompt,
  buildDreamSystemPrompt,
  candidatePayloadChars,
  createDreamEngine,
  dreamBudgetChars,
  dreamSafeTargetChars,
  parseDreamModelOutput,
  pruneCandidatesToCap,
  selectCandidatesForDream,
  selectTopicsForDreamPrompt,
  validateDreamModelOutput,
  nextDailyRunAt,
  looksLikeLowValueHumanInput,
  stripExcerptNoise,
  stripFencedCodeBlocks,
  DREAM_AUTO_TRIGGER_CANDIDATES,
  DREAM_CANDIDATE_SEND_BUDGET_CHARS,
  DREAM_MAX_TOKENS,
  DREAM_TARGET_CHARS,
  DREAM_TOPIC_TARGET_CHARS,
  DREAM_TOPICS_READ_BUDGET_CHARS,
  MAX_CANDIDATE_ASSISTANT_CHARS,
  MAX_CANDIDATE_HUMAN_CHARS,
  type DreamCandidate,
  type DreamClock,
  type DreamConfig,
  type DreamDoc,
  type DreamHostPorts,
  type DreamOutputRejectionReason,
  type DreamProfileRunRecord,
  type DreamRunSummary,
  type DreamRuntime,
  type DreamStatusView,
  type DreamTriggerSource,
  type ValidateDreamOutputOptions,
  type ValidateDreamOutputResult,
} from './memory/dream.js'

export interface MemoryPluginDoc {
  disabledProfiles: string[]
  initializedProfiles: string[]
}

const MEMORY_TRUNCATION_NOTE = `\n[ helmx note: MEMORY.md exceeds the ${MAX_MEMORY_CHARS}-character cap; the above is the first ${MAX_MEMORY_CHARS} characters; use update_memory(mode='replace') to consolidate and trim memory ]`
const EXTERNAL_MEMORY_TRUNCATION_NOTE = `\n[ helmx note: MEMORY.md exceeds the ${MAX_MEMORY_CHARS}-character cap; the above is the first ${MAX_MEMORY_CHARS} characters ]`
const MEMORY_USAGE_NOTE = `Follow <memory> (user overrides). Call \`update_memory\` only for explicit remember/forget or durable corrections (prefer \`mode="replace"\`; read L1 via \`builtin:memory.get\` first). L0 <=${MAX_MEMORY_CHARS}, L1 \`target\` <=8k (recurring domains only). Never store task progress/status, workspace/live facts, or memory meta-rules.`

const OPT_PROFILE_ID = s.optional(
  s.string({
    minLength: 1,
    description:
      'Target Profile ID (omit inside a conversation or CLI --current to use the current conversation Profile)',
  }),
)
const PROFILE_SELECTOR_INPUT = s.object({ profileId: OPT_PROFILE_ID })
const TOPIC_SUMMARY_SCHEMA = s.object({ topic: s.string(), description: s.string(), chars: s.number(), updatedAt: s.number() })
const DREAM_CONFIG_OUTPUT = s.object({ enabled: s.boolean(), hour: s.number(), timezone: s.string(), nextRunAt: s.optional(s.number()) })

const MEMORY_GET_INPUT_SCHEMA = s.object({
  profileId: OPT_PROFILE_ID,
  topic: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional L1 topic kebab-case slug to read its full body (omit to read L0 MEMORY.md plus the L1 topic index)',
    }),
  ),
})
const MEMORY_GET_OUTPUT_SCHEMA = s.object({
  profileId: s.string(),
  enabled: s.boolean(),
  content: s.string(),
  initialized: s.boolean(),
  topics: s.array(TOPIC_SUMMARY_SCHEMA),
  topic: s.optional(s.string()),
  description: s.optional(s.string()),
})

const MEMORY_SET_INPUT_SCHEMA = s.object({
  profileId: OPT_PROFILE_ID,
  topic: s.optional(
    s.string({
      minLength: 1,
      description:
        'Optional L1 topic kebab-case slug (omit to write L0 MEMORY.md). Only create or update an L1 topic for a recurring cross-session domain — never for a one-off task; read an existing topic via builtin:memory.get before replacing it',
    }),
  ),
  description: s.optional(
    s.string({
      description: 'Optional single-line L1 topic summary (<= 120 chars, shown in <memory_topics> index; only valid when topic is provided)',
    }),
  ),
  text: s.string({
    description:
      `Markdown content to write (L0 cap ${MAX_MEMORY_CHARS} chars; L1 topic cap ${MAX_TOPIC_CHARS} chars). Store only durable cross-session preferences, guardrails, decisions, or non-derivable pitfalls that still matter 30 days later; NEVER store task progress/completion status ("saved", "verified", "not yet triggered"), workspace code/docs facts, live-queryable state, long write-ups that belong in builtin:notes, or meta-rules about maintaining memory`,
  }),
  mode: s.optional(
    s.enum(['replace', 'append'] as const, {
      description: 'Write mode: "replace" (default; prefer replace when updating or correcting rules so stale lines do not accumulate) or "append"',
    }),
  ),
})
const MEMORY_SET_OUTPUT_SCHEMA = s.object({
  profileId: s.string(),
  updated: s.boolean(),
  length: s.number(),
  topic: s.optional(s.string()),
  description: s.optional(s.string()),
})

const MEMORY_DELETE_INPUT_SCHEMA = s.object({
  profileId: OPT_PROFILE_ID,
  topic: s.string({
    minLength: 1,
    description: 'Existing L1 topic kebab-case slug to delete (cannot delete core MEMORY.md)',
  }),
})
const MEMORY_DELETE_OUTPUT_SCHEMA = s.object({ profileId: s.string(), deleted: s.boolean(), topic: s.string() })

const MEMORY_SEARCH_INPUT_SCHEMA = s.object({
  profileId: OPT_PROFILE_ID,
  allProfiles: s.optional(
    s.boolean({
      description: 'When true, search memories across all Profiles (mutually exclusive with profileId)',
    }),
  ),
  query: s.string({
    minLength: 1,
    description: 'Case-insensitive multi-term AND search query (supports quoted phrases)',
  }),
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: 200,
      description: 'Maximum number of matching memory files to return (defaults to 30, max 200)',
    }),
  ),
})
const MEMORY_SEARCH_OUTPUT_SCHEMA = s.object({
  profileId: s.optional(s.string()),
  query: s.string(),
  results: s.array(
    s.object({
      profileId: s.optional(s.string()),
      target: s.string(),
      description: s.optional(s.string()),
      matches: s.array(s.object({ line: s.number(), preview: s.string() })),
    }),
  ),
  hasMore: s.boolean(),
})

const MEMORY_CONFIGURE_INPUT_SCHEMA = s.object({
  profileId: OPT_PROFILE_ID,
  enabled: s.boolean({
    description: 'Whether long-term memory injection, writes, search, and Dream are enabled for this Profile',
  }),
  text: s.optional(
    s.string({
      description: `Optional full L0 MEMORY.md replacement text (cap ${MAX_MEMORY_CHARS} chars) applied atomically before toggling enabled`,
    }),
  ),
})
const MEMORY_CONFIGURE_OUTPUT_SCHEMA = s.object({ profileId: s.string(), enabled: s.boolean() })

const UPDATE_MEMORY_INPUT_SCHEMA = s.object({
  target: s.optional(
    s.string({
      minLength: 1,
      description: 'Omit (or "MEMORY.md") for L0 core memory, or pass a kebab-case L1 topic slug (recurring domains only, never one-off tasks)',
    }),
  ),
  mode: s.enum(['append', 'replace', 'delete'] as const, {
    description: 'Prefer "replace" when updating/correcting rules; "delete" is only valid for L1 topic targets',
  }),
  description: s.optional(
    s.string({
      description: 'Optional single-line L1 topic summary (<= 120 chars; only valid for topic append/replace)',
    }),
  ),
  text: s.optional(
    s.string({
      description: 'Durable memory markdown (required for append/replace; omit for delete; never store task progress, workspace facts, or memory meta-rules)',
    }),
  ),
})

const DREAM_RUN_OUTPUT_SCHEMA = s.object({
  profileId: s.string(),
  ran: s.boolean(),
  reason: s.optional(s.string()),
  applied: s.optional(s.boolean()),
  conflict: s.optional(s.boolean()),
  candidateCount: s.number(),
  beforeChars: s.optional(s.number()),
  afterChars: s.optional(s.number()),
  sentCount: s.optional(s.number()),
  consumed: s.optional(s.number()),
  topicsUpserted: s.optional(s.number()),
  topicsDeleted: s.optional(s.number()),
  topicCount: s.optional(s.number()),
  trigger: s.optional(s.string()),
})

const DREAM_STATUS_OUTPUT_SCHEMA = s.object({
  profileId: s.optional(s.string()),
  config: s.object({ enabled: s.boolean(), hour: s.number(), timezone: s.string() }),
  nextRunAt: s.optional(s.number()),
  running: s.array(s.string()),
  profiles: s.array(
    s.object({
      profileId: s.string(),
      enabled: s.boolean(),
      candidateCount: s.number(),
      memoryChars: s.nullable(s.number()),
      topicCount: s.number(),
      lastRun: s.optional(s.anyObject()),
    }),
  ),
})

const DREAM_CONFIGURE_INPUT_SCHEMA = s.object({
  enabled: s.optional(
    s.boolean({
      description: 'Enable or pause global automatic Dream consolidation across all Profiles (manual Dream and candidate collection stay active)',
    }),
  ),
  hour: s.optional(
    s.integer({
      minimum: 0,
      maximum: 23,
      description: 'Local daily Dream consolidation hour in 24-hour clock (0..23)',
    }),
  ),
  timezone: s.optional(
    s.string({
      minLength: 1,
      description: 'IANA timezone name for the daily Dream schedule (e.g. Asia/Shanghai, UTC)',
    }),
  ),
})

export const isProfileMemoryEnabled = (
  doc: Pick<MemoryPluginDoc, 'disabledProfiles'> | undefined,
  profileId: string,
): boolean => !(doc?.disabledProfiles ?? []).includes(profileId)

async function requireProfile(profiles: HelmxHostProfilesPort, profileId: string): Promise<void> {
  if ((await profiles.get(profileId)) === undefined) {
    throw new HelmxError('profile_not_found', `Profile '${profileId}' does not exist`, 404, { profileId })
  }
}

function resolveActionProfileId(
  explicitProfileId: string | undefined,
  context: PluginActionContext,
  getConversation: (id: number) => { profileId: string },
): string {
  if (explicitProfileId !== undefined) return explicitProfileId
  if (context.conversationId !== undefined) return getConversation(context.conversationId).profileId
  throw new HelmxError('validation_error', 'Missing Profile target: provide --profile-id or a conversation context (CLI uses --current)', 400)
}

const disabledError = (profileId: string, action: string): HelmxError =>
  new HelmxError('memory_disabled_for_profile', `Profile '${profileId}' has long-term memory disabled; ${action} is forbidden`, 403, { profileId })

const buildTopicsSectionText = (topics: MemoryTopicSummary[]): string =>
  [
    '<memory_topics>',
    'When the task involves any topic below and its details are not yet in this conversation, read it first via `run_action({ actionId: "builtin:memory.get", input: { topic: "<topic>" } })` (or search across memories via `builtin:memory.search`) instead of guessing:',
    ...topics.map((t) => `- \`${t.topic}\`: ${collapseTopicDescription(t.description) || t.topic}`),
    '</memory_topics>',
  ].join('\n')

function formatExternalMcpTool(tool: ExternalAgentMcpActionTool): string {
  return tool.kind === 'direct'
    ? tool.toolName
    : `${tool.metaToolName}({ actionId: "${tool.actionId}", ... })`
}

function buildExternalMemoryMcpGuideLines(mcp: ExternalAgentContextMcpInfo): string[] {
  if (!mcp.connected) return []
  const getTool = mcp.resolveActionTool(`${MEMORY_PLUGIN_ID}.get`)
  const searchTool = mcp.resolveActionTool(`${MEMORY_PLUGIN_ID}.search`)
  const setTool = mcp.resolveActionTool(`${MEMORY_PLUGIN_ID}.set`)
  const deleteTool = mcp.resolveActionTool(`${MEMORY_PLUGIN_ID}.delete`)
  const lines: string[] = []
  if (getTool !== undefined && searchTool !== undefined) {
    lines.push(
      `To read L1 topic bodies (\`topic: "<slug>"\`), call \`${formatExternalMcpTool(getTool)}\`; to search across memories, call \`${formatExternalMcpTool(searchTool)}\`.`,
    )
  } else if (getTool !== undefined) {
    lines.push(`To read L1 topic bodies (\`topic: "<slug>"\`), call \`${formatExternalMcpTool(getTool)}\`.`)
  } else if (searchTool !== undefined) {
    lines.push(`To search across memories, call \`${formatExternalMcpTool(searchTool)}\`.`)
  }
  if (setTool !== undefined && deleteTool !== undefined) {
    lines.push(
      `When not in read-only mode, on explicit user requests to remember, forget, or correct durable cross-session preferences, guardrails, or non-derivable pitfalls, update Helmx Profile memory via \`${formatExternalMcpTool(setTool)}\` (or delete topics via \`${formatExternalMcpTool(deleteTool)}\`) rather than only agent-local memory; never store task progress/completion status, workspace code/docs facts, live-queryable state, one-off task topics, or meta-rules about maintaining memory.`,
    )
  } else if (setTool !== undefined) {
    lines.push(
      `When not in read-only mode, on explicit user requests to remember, forget, or correct durable cross-session preferences, guardrails, or non-derivable pitfalls, update Helmx Profile memory via \`${formatExternalMcpTool(setTool)}\` rather than only agent-local memory; never store task progress/completion status, workspace code/docs facts, live-queryable state, one-off task topics, or meta-rules about maintaining memory.`,
    )
  } else if (deleteTool !== undefined) {
    lines.push(
      `When not in read-only mode, on explicit user requests to forget a durable topic preference, remove it from Helmx Profile memory via \`${formatExternalMcpTool(deleteTool)}\` rather than only agent-local memory.`,
    )
  }
  return lines
}

const buildExternalTopicsSectionText = (topics: readonly MemoryTopicSummary[]): string =>
  [
    '<memory_topics>',
    'Read an L1 topic body on demand only when the task actually touches that domain:',
    ...topics.map((t) => `- \`${t.topic}\`: ${collapseTopicDescription(t.description) || t.topic}`),
    '</memory_topics>',
  ].join('\n')

export function createMemoryPlugin(options: { dream?: DreamEngineOptions } = {}): PluginDefinition {
  return {
    id: MEMORY_PLUGIN_ID,
    name: { en: 'Long-term Memory', 'zh-CN': '长期记忆' },
    description: {
      en: 'Autonomous hierarchical long-term memory: manages L0 MEMORY.md, L1 memory/<topic>.md, update_memory tool, and daily Dream.',
      'zh-CN': '自主分层长期记忆：按 Profile 管理 L0 MEMORY.md、L1 主题记忆、update_memory 工具与每日 Dream 整理。',
    },
    icon: 'sparkles',
    version: '0.1.0',
    ...resolvePluginClientAssets(MEMORY_PLUGIN_ID, 'memory', 'memory_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.configSchema({
        dreamModel: {
          type: 'string',
          format: 'model',
          default: '',
          label: { en: 'Dream model', 'zh-CN': 'Dream 整理模型' },
          description: {
            en: 'Optional model used for memory Dream consolidation (leave default to follow the conversation/Profile model).',
            'zh-CN': '记忆 Dream 整理使用的模型（留空则沿用会话/Profile 生效模型）。',
          },
        },
      })
      const { profiles } = ctx.host
      const store = new MemoryStore(ctx.host)
      const stateDoc = ctx.doc<MemoryPluginDoc>('state', { disabledProfiles: [], initializedProfiles: [] })
      const missingNotified = new Set<string>()

      const isEnabled = (profileId: string): boolean => isProfileMemoryEnabled(stateDoc.get(), profileId)
      const isInitialized = (profileId: string): boolean => stateDoc.get().initializedProfiles.includes(profileId)
      const markInitialized = (profileId: string): void => {
        stateDoc.update((c) => (c.initializedProfiles.includes(profileId) ? c : { ...c, initializedProfiles: [...c.initializedProfiles, profileId] }))
      }
      const pruneDeletedProfile = (profileId: string): void => {
        missingNotified.delete(profileId)
        stateDoc.update((c) =>
          !c.disabledProfiles.includes(profileId) && !c.initializedProfiles.includes(profileId)
            ? c
            : {
                ...c,
                disabledProfiles: c.disabledProfiles.filter((id) => id !== profileId),
                initializedProfiles: c.initializedProfiles.filter((id) => id !== profileId),
              },
        )
      }
      const reconcileDeletedProfiles = async (): Promise<void> => {
        const snapshot = stateDoc.get()
        if (snapshot.disabledProfiles.length === 0 && snapshot.initializedProfiles.length === 0 && missingNotified.size === 0) return
        const existingIds = new Set((await profiles.list()).map((p) => p.id))
        for (const id of [...missingNotified]) if (!existingIds.has(id)) missingNotified.delete(id)
        stateDoc.update((c) => {
          const disabledProfiles = c.disabledProfiles.filter((id) => existingIds.has(id))
          const initializedProfiles = c.initializedProfiles.filter((id) => existingIds.has(id))
          return disabledProfiles.length === c.disabledProfiles.length && initializedProfiles.length === c.initializedProfiles.length
            ? c
            : { ...c, disabledProfiles, initializedProfiles }
        })
      }
      const resolveAndRequire = async (explicit: string | undefined, context: PluginActionContext): Promise<string> => {
        const profileId = resolveActionProfileId(explicit, context, (id) => ctx.host.getConversation(id))
        await requireProfile(profiles, profileId)
        return profileId
      }

      ctx.action<Infer<typeof MEMORY_GET_INPUT_SCHEMA>, Infer<typeof MEMORY_GET_OUTPUT_SCHEMA>>({
        id: 'get',
        description:
          'Read a Profile L0 MEMORY.md plus its L1 topic index, or read one L1 topic body when topic is provided',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: MEMORY_GET_INPUT_SCHEMA,
        outputSchema: MEMORY_GET_OUTPUT_SCHEMA,
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          const topics = await store.listTopics(profileId)
          const base = { profileId, enabled: isEnabled(profileId), initialized: isInitialized(profileId), topics }
          if (input.topic !== undefined) {
            const detail = await store.getTopic(profileId, assertTopicId(input.topic))
            return { ...base, content: detail.content, topic: detail.topic, description: detail.description }
          }
          let content = ''
          try {
            content = await store.getMemory(profileId)
          } catch (err) {
            if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
          }
          return { ...base, content }
        },
      })

      ctx.action<Infer<typeof MEMORY_SET_INPUT_SCHEMA>, Infer<typeof MEMORY_SET_OUTPUT_SCHEMA>>({
        id: 'set',
        description:
          'Write Profile L0 MEMORY.md or an L1 topic memory; store only durable cross-session preferences, corrections, or non-derivable pitfalls (never task progress/status, workspace-documented or live-queryable facts, one-off task topics, or memory meta-rules)',
        exposeToPrompt: false,
        inputSchema: MEMORY_SET_INPUT_SCHEMA,
        outputSchema: MEMORY_SET_OUTPUT_SCHEMA,
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (!isEnabled(profileId)) throw disabledError(profileId, 'writing memory')
          if (input.topic !== undefined) {
            const saved = await store.updateTopic(profileId, input.topic, {
              text: input.text,
              mode: input.mode ?? 'replace',
              description: input.description,
            })
            return { profileId, updated: true, length: saved.chars, topic: saved.topic, description: saved.description }
          }
          if (input.description !== undefined) {
            throw new HelmxError('validation_error', 'description is only supported when writing a topic (--topic)', 400, {})
          }
          const written = await store.updateMemory(profileId, input.text, input.mode ?? 'replace')
          markInitialized(profileId)
          return { profileId, updated: true, length: written.length }
        },
      })

      ctx.action<Infer<typeof MEMORY_DELETE_INPUT_SCHEMA>, Infer<typeof MEMORY_DELETE_OUTPUT_SCHEMA>>({
        id: 'delete',
        description:
          'Delete an obsolete or empty L1 topic memory file (memory/<topic>.md); cannot delete core MEMORY.md',
        exposeToPrompt: false,
        inputSchema: MEMORY_DELETE_INPUT_SCHEMA,
        outputSchema: MEMORY_DELETE_OUTPUT_SCHEMA,
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (!isEnabled(profileId)) throw disabledError(profileId, 'deleting topic memory')
          const res = await store.deleteTopic(profileId, input.topic)
          return { profileId, deleted: res.deleted, topic: res.topic }
        },
      })

      ctx.action<Infer<typeof MEMORY_SEARCH_INPUT_SCHEMA>, Infer<typeof MEMORY_SEARCH_OUTPUT_SCHEMA>>({
        id: 'search',
        description:
          'Search memory files with case-insensitive multi-term AND matching (supports optional allProfiles and limit)',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: MEMORY_SEARCH_INPUT_SCHEMA,
        outputSchema: MEMORY_SEARCH_OUTPUT_SCHEMA,
        async handler(input, context) {
          if (input.allProfiles === true && input.profileId !== undefined) {
            throw new HelmxError(
              'validation_error',
              'allProfiles and profileId are mutually exclusive',
              400,
            )
          }
          const maxResults = input.limit ?? 30
          if (input.allProfiles === true) {
            const profiles = (await ctx.host.profiles.list()).slice().sort((a, b) => a.id.localeCompare(b.id))
            const combined: Array<{
              profileId: string
              target: string
              description?: string
              matches: Array<{ line: number; preview: string }>
            }> = []
            let hasMore = false
            for (const profile of profiles) {
              const remaining = maxResults - combined.length
              if (remaining <= 0) {
                const probe = await store.searchMemoryPage(profile.id, input.query, { limit: 1 })
                if (probe.results.length > 0) {
                  hasMore = true
                  break
                }
                continue
              }
              const page = await store.searchMemoryPage(profile.id, input.query, { limit: remaining })
              for (const item of page.results) {
                combined.push({ ...item, profileId: profile.id })
              }
              if (page.hasMore) {
                hasMore = true
                break
              }
            }
            return { query: input.query.trim(), results: combined, hasMore }
          }
          const profileId = await resolveAndRequire(input.profileId, context)
          const page = await store.searchMemoryPage(profileId, input.query, { limit: maxResults })
          return { profileId, query: input.query.trim(), results: page.results, hasMore: page.hasMore }
        },
      })

      ctx.action<Infer<typeof MEMORY_CONFIGURE_INPUT_SCHEMA>, Infer<typeof MEMORY_CONFIGURE_OUTPUT_SCHEMA>>({
        id: 'configure',
        description:
          'Enable or disable long-term memory for a Profile (disabling suppresses injection/writes while keeping files on disk; optionally replaces MEMORY.md atomically)',
        exposeToPrompt: false,
        inputSchema: MEMORY_CONFIGURE_INPUT_SCHEMA,
        outputSchema: MEMORY_CONFIGURE_OUTPUT_SCHEMA,
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (input.text !== undefined) {
            if (!isEnabled(profileId) && !input.enabled) throw disabledError(profileId, 'writing MEMORY.md')
            await store.updateMemory(profileId, input.text, 'replace')
            markInitialized(profileId)
          }
          if (input.enabled && !isInitialized(profileId)) {
            await store.ensureMemory(profileId)
            markInitialized(profileId)
          }
          stateDoc.update((c) => ({
            ...c,
            disabledProfiles: input.enabled
              ? c.disabledProfiles.filter((id) => id !== profileId)
              : c.disabledProfiles.includes(profileId)
                ? c.disabledProfiles
                : [...c.disabledProfiles, profileId],
          }))
          return { profileId, enabled: input.enabled }
        },
      })

      const loadProfileMemoryForPrompt = async (
        profileId: string,
      ): Promise<{ rawMemory: string; missingAfterInit: boolean }> => {
        try {
          const rawMemory = await store.getMemory(profileId)
          missingNotified.delete(profileId)
          if (!isInitialized(profileId)) markInitialized(profileId)
          return { rawMemory, missingAfterInit: false }
        } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
          if (!isInitialized(profileId)) {
            const rawMemory = await store.ensureMemory(profileId)
            markInitialized(profileId)
            return { rawMemory, missingAfterInit: false }
          }
          if (!missingNotified.has(profileId)) {
            await ctx.host.emitEvent('notification', {
              type: 'notification',
              level: 'warning',
              title: `Long-term memory file missing: ${profileId}/MEMORY.md`,
              body: `Profile '${profileId}' MEMORY.md once existed but was deleted externally; this turn proceeds without memory and self-heals after the next update_memory write or file restoration`,
            })
            missingNotified.add(profileId)
          }
          return { rawMemory: '', missingAfterInit: true }
        }
      }

      ctx.hook.onBeforeTurn(async (turn) => {
        const profileId = turn.conversation.profileId
        if (!isEnabled(profileId) || !isMemorySessionEligible(turn.conversation)) {
          if (!turn.tools.some((t) => t.name === 'update_memory')) return { action: 'continue' }
          return { action: 'transform', value: { ...turn, tools: turn.tools.filter((t) => t.name !== 'update_memory') } }
        }
        const sections = [...turn.sections]
        const { rawMemory, missingAfterInit } = await loadProfileMemoryForPrompt(profileId)
        if (missingAfterInit) {
          sections.push({
            id: 'memory.assets-missing',
            text: `<memory_assets_missing>\n[Warning] Long-term memory asset missing (${profileId}/MEMORY.md existed but was deleted).\nPlease remind the user to check the profiles directory or rebuild via update_memory; until then you have no long-term memory.\n</memory_assets_missing>`,
          })
        }
        if (rawMemory.trim()) {
          const memory = rawMemory.length > MAX_MEMORY_CHARS ? `${rawMemory.slice(0, MAX_MEMORY_CHARS)}${MEMORY_TRUNCATION_NOTE}` : rawMemory
          sections.push({ id: 'memory.content', text: `<memory>\n${memory}\n</memory>\n${MEMORY_USAGE_NOTE}` })
        } else {
          sections.push({ id: 'memory.guide', text: MEMORY_USAGE_NOTE })
        }
        const topics = await store.listTopics(profileId)
        if (topics.length > 0) sections.push({ id: 'memory.topics', text: buildTopicsSectionText(topics) })
        return { action: 'transform', value: { ...turn, sections } }
      })

      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        async buildContext(input) {
          const profileId = input.conversation.profileId
          if (!input.isTopLevel || !isEnabled(profileId) || !isMemorySessionEligible(input.conversation)) {
            return []
          }
          const contributions: ExternalAgentContextContribution[] = []
          const { rawMemory, missingAfterInit } = await loadProfileMemoryForPrompt(profileId)
          if (missingAfterInit) {
            contributions.push({
              id: 'memory.assets-missing',
              scope: 'session_open',
              priority: 100,
              text: `<memory_assets_missing>\n[Warning] Long-term memory asset missing (${profileId}/MEMORY.md existed but was deleted).\nPlease remind the user to check the profiles directory or restore ${profileId}/MEMORY.md; until then you have no long-term memory.\n</memory_assets_missing>`,
            })
          }
          const mcpGuideLines = buildExternalMemoryMcpGuideLines(input.mcp)
          const hasMemory = rawMemory.trim().length > 0
          if (hasMemory) {
            const boundedMemory =
              rawMemory.length > MAX_MEMORY_CHARS
                ? `${rawMemory.slice(0, MAX_MEMORY_CHARS)}${EXTERNAL_MEMORY_TRUNCATION_NOTE}`
                : rawMemory
            const text =
              mcpGuideLines.length > 0
                ? `<memory>\n${boundedMemory}\n</memory>\n${mcpGuideLines.join('\n')}`
                : `<memory>\n${boundedMemory}\n</memory>`
            contributions.push({ id: 'memory.content', scope: 'session_open', priority: 100, text })
          } else if (mcpGuideLines.length > 0) {
            contributions.push({
              id: 'memory.guide',
              scope: 'session_open',
              priority: 100,
              text: `<memory_guide>\n${mcpGuideLines.join('\n')}\n</memory_guide>`,
            })
          }
          const topics = await store.listTopics(profileId)
          if (topics.length > 0) {
            contributions.push({
              id: 'memory.topics',
              scope: 'session_open',
              priority: 100,
              text: buildExternalTopicsSectionText(topics),
            })
          }
          return contributions
        },
      })

      ctx.tool<Infer<typeof UPDATE_MEMORY_INPUT_SCHEMA>>({
        name: 'update_memory',
        description: `Update the current top-level Profile's L0 MEMORY.md (cap ${MAX_MEMORY_CHARS} chars) or an L1 topic memory file (target="<kebab-slug>", cap ${MAX_TOPIC_CHARS} chars; mode="append"|"replace"|"delete"). Store only durable cross-session preferences, corrections, or non-derivable pitfalls; never store task progress/completion status, workspace code/docs facts, live-queryable state, one-off task topics, or meta-rules about maintaining memory. Prefer mode="replace" to update/correct existing rules; read an existing L1 topic via builtin:memory.get before replacing it.`,
        inputSchema: UPDATE_MEMORY_INPUT_SCHEMA,
        async execute(input, context) {
          const conversation = ctx.host.getConversation(context.conversationId)
          if (!isMemorySessionEligible(conversation)) {
            throw new HelmxError(
              'memory_session_not_eligible',
              `Conversation ${conversation.id} is a child conversation; calling update_memory is only allowed in top-level conversations`,
              403,
              { conversationId: conversation.id, profileId: conversation.profileId },
            )
          }
          if (!isEnabled(conversation.profileId)) throw disabledError(conversation.profileId, 'calling update_memory')

          const target = input.target
          if (target === undefined || target === 'MEMORY.md') {
            if (input.mode === 'delete') {
              throw new HelmxError('validation_error', 'cannot delete core MEMORY.md; pass a topic slug as target to delete a topic', 400, {})
            }
            if (input.description !== undefined) {
              throw new HelmxError('validation_error', 'description is only valid when updating a topic target', 400, {})
            }
            if (typeof input.text !== 'string') {
              throw new HelmxError('validation_error', 'text is required when updating MEMORY.md', 400, {})
            }
            const content = await store.updateMemory(conversation.profileId, input.text, input.mode)
            markInitialized(conversation.profileId)
            return { updated: true, profileId: conversation.profileId, target: 'MEMORY.md', length: content.length }
          }

          const slug = assertTopicId(target)
          if (input.mode === 'delete') {
            if (input.text !== undefined || input.description !== undefined) {
              throw new HelmxError('validation_error', 'text and description must be omitted when mode is delete', 400, { target: slug })
            }
            const deleted = await store.deleteTopic(conversation.profileId, slug)
            return { deleted: deleted.deleted, profileId: conversation.profileId, target: deleted.topic }
          }
          if (typeof input.text !== 'string') {
            throw new HelmxError('validation_error', 'text is required when mode is append or replace', 400, { target: slug })
          }
          const saved = await store.updateTopic(conversation.profileId, slug, {
            text: input.text,
            mode: input.mode,
            description: input.description,
          })
          return { updated: true, profileId: conversation.profileId, target: saved.topic, description: saved.description, length: saved.chars }
        },
      })

      const dreamDoc = ctx.doc<DreamDoc>('dream', {
        version: 1,
        config: { enabled: true, hour: 3, timezone: defaultDreamTimezone() },
        runs: {},
      })
      const reportDream = (level: 'error' | 'warning') => (title: string, detail: unknown): void => {
        reportPluginError(ctx.host, { logTag: 'memory-dream', bodyPrefix: '[memory-dream]', title, detail, level })
      }

      const dream = createDreamEngine(
        {
          dataDir: ctx.dataDir,
          doc: dreamDoc,
          redact: (t) => ctx.host.redact(t),
          atomicWriteFile: (p, c) => ctx.host.atomicWriteFile(p, c),
          completeText: (i) => ctx.host.completeText(i),
          getDreamModel: () => {
            const raw = (ctx.getConfig() as { dreamModel?: unknown }).dreamModel
            return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
          },
          listModels: () => ctx.host.listModels(),
          listConversations: (f) => ctx.host.listConversations(f),
          store,
          profiles: { list: async () => ctx.host.profiles.list() },
          isMemoryEnabled: isEnabled,
          emitError: reportDream('error'),
          emitWarning: reportDream('warning'),
        },
        options.dream,
      )

      ctx.host.onEvent('profile.changed', (event) => {
        if (event && typeof event === 'object' && (event as { type?: unknown }).type === 'profile.changed' && (event as { removed?: unknown }).removed === true) {
          const profileId = (event as { profile?: { id?: unknown } }).profile?.id
          if (typeof profileId === 'string' && profileId !== '') pruneDeletedProfile(profileId)
        }
      })
      ctx.hook.onTurnSettled((payload) => dream.collectFromSettledTurn(payload))
      ctx.service({
        id: 'memory-dream',
        liveTasks: () => dream.liveTasks(),
        async start() {
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: MEMORY_PLUGIN_ID,
              skillId: MEMORY_SKILL_ID,
              relativeDir: 'memory/skill',
              missingErrorCode: 'memory_skill_missing',
            }),
          )
          await reconcileDeletedProfiles()
          await dream.start()
        },
        stop: () => dream.stop(),
      })

      ctx.action<Infer<typeof PROFILE_SELECTOR_INPUT>, DreamRunSummary>({
        id: 'dream',
        description:
          'Run Dream memory consolidation immediately for a Profile to filter settled-turn candidates into L0/L1 memory',
        exposeToPrompt: false,
        cli: { timeoutMs: 0 },
        inputSchema: PROFILE_SELECTOR_INPUT,
        outputSchema: DREAM_RUN_OUTPUT_SCHEMA,
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (!isEnabled(profileId)) throw disabledError(profileId, 'dreaming (which writes MEMORY.md)')
          return dream.dreamFor(profileId, 'manual')
        },
      })

      ctx.action<Infer<typeof PROFILE_SELECTOR_INPUT>, DreamStatusView & { profileId?: string }>({
        id: 'dream_status',
        description:
          'Inspect global Dream schedule, next run time, active runs, and per-Profile memory, topic, and candidate counts',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: PROFILE_SELECTOR_INPUT,
        outputSchema: DREAM_STATUS_OUTPUT_SCHEMA,
        async handler(input, context) {
          const focus =
            input.profileId ?? (context.conversationId !== undefined ? ctx.host.getConversation(context.conversationId).profileId : undefined)
          if (focus !== undefined) await requireProfile(profiles, focus)
          const view = await dream.status(focus)
          return focus === undefined ? view : { ...view, profileId: focus }
        },
      })

      ctx.action<Infer<typeof DREAM_CONFIGURE_INPUT_SCHEMA>, Infer<typeof DREAM_CONFIG_OUTPUT>>({
        id: 'dream_configure',
        description:
          'Update global daily Dream consolidation schedule (enabled flag, daily hour 0..23, and IANA timezone)',
        exposeToPrompt: false,
        inputSchema: DREAM_CONFIGURE_INPUT_SCHEMA,
        outputSchema: DREAM_CONFIG_OUTPUT,
        handler: (input) => dream.configure(input),
      })

      ctx.ui.slot({
        id: 'profile-memory-section',
        target: PROFILE_DETAIL_SECTION_SLOT,
        order: 10,
        client: { module: 'index.tsx', export: 'ProfileMemorySection' },
      })
    },
  }
}
