/**
 * builtin:memory: autonomous Profile and project hierarchical long-term memory plugin
 * (L0 `MEMORY.md`, L1 `memory/<topic>.md`, `update_memory`, and daily Dream).
 */
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, PROFILE_DETAIL_SECTION_SLOT, s,
  type ExternalAgentContextCapability, type ExternalAgentContextContribution, type ExternalAgentContextMcpInfo,
  type ExternalAgentMcpActionTool, type HelmxHostProfilesPort, type Infer, type PluginActionContext, type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_MEMORY_SLOT, PROJECTS_PLUGIN_ID } from './contracts.js'
import { ProjectMemory, PROJECT_ID_PATTERN, disabledError, projectKey, projectIdOf, memoryTarget } from './memory/project.js'
import { reportPluginError } from './shared-helpers.js'
import {
  assertTopicId, collapseTopicDescription, isMemoryNotFoundError, isMemorySessionEligible,
  MEMORY_PLUGIN_ID, MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPICS_PER_PROFILE, MemoryStore, type MemoryTopicSummary,
} from './memory/store.js'
import {
  createDreamEngine, defaultDreamTimezone, type DreamDoc, type DreamEngineOptions,
} from './memory/dream.js'

export const MEMORY_SKILL_ID = 'memory' as const
export {
  assertTopicId, collapseTopicDescription, deriveTopicDescription, isMemorySessionEligible, isValidTopicId,
  MEMORY_PLUGIN_ID, MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPIC_DESCRIPTION_CHARS, MAX_TOPICS_PER_PROFILE,
  TOPIC_ID_RE, MEMORY_DEFAULT, MemoryStore, parseTopicMarkdown, serializeTopicMarkdown,
  type DreamCommitResult, type DreamMemoryCommitPatch, type DreamTopicPatch, type MemorySearchMatch,
  type MemorySnapshot, type MemoryTopicDetail, type MemoryTopicSummary,
} from './memory/store.js'
export {
  AUTO_TRIGGER_FAILURE_COOLDOWN_MS, boundHeadTailExcerpt, buildDreamCompactSystemPrompt, buildDreamSystemPrompt,
  candidatePayloadChars, createDreamEngine, dreamBudgetChars, dreamSafeTargetChars, parseDreamModelOutput,
  pruneCandidatesToCap, selectCandidatesForDream, selectTopicsForDreamPrompt, validateDreamModelOutput,
  nextDailyRunAt, looksLikeLowValueHumanInput, stripExcerptNoise, stripFencedCodeBlocks,
  DREAM_AUTO_TRIGGER_CANDIDATES, DREAM_CANDIDATE_SEND_BUDGET_CHARS, DREAM_MAX_TOKENS, DREAM_TARGET_CHARS,
  DREAM_TOPIC_TARGET_CHARS, DREAM_TOPICS_READ_BUDGET_CHARS, MAX_CANDIDATE_ASSISTANT_CHARS, MAX_CANDIDATE_HUMAN_CHARS,
  type DreamCandidate, type DreamClock, type DreamConfig, type DreamDoc, type DreamHostPorts,
  type DreamOutputRejectionReason, type DreamProfileRunRecord, type DreamRunSummary, type DreamRuntime,
  type DreamStatusView, type DreamTriggerSource, type ValidateDreamOutputOptions, type ValidateDreamOutputResult,
} from './memory/dream.js'

export interface MemoryPluginDoc { disabledProfiles: string[]; initializedProfiles: string[] }

const MEMORY_TRUNCATION_NOTE = `\n[ helmx note: MEMORY.md exceeds the ${MAX_MEMORY_CHARS}-character cap; the above is the first ${MAX_MEMORY_CHARS} characters; use update_memory(mode='replace') to consolidate and trim memory ]`
const EXTERNAL_MEMORY_TRUNCATION_NOTE = `\n[ helmx note: MEMORY.md exceeds the ${MAX_MEMORY_CHARS}-character cap; the above is the first ${MAX_MEMORY_CHARS} characters ]`
const MEMORY_USAGE_NOTE = `Follow <memory> (user overrides). Call \`update_memory\` only for explicit remember/forget or durable corrections (prefer \`mode="replace"\`; read L1 via \`builtin:memory.get\` first). L0 <=${MAX_MEMORY_CHARS}, L1 \`target\` <=8k (recurring domains only). Never store task progress/status, workspace/live facts, or memory meta-rules.`

const OPT_PROFILE_ID = s.optional(s.string({ minLength: 1, description: 'Target Profile ID (omit inside a conversation or CLI --current to use the current conversation Profile)' }))
const OPT_PROJECT_ID = s.optional(s.string({ pattern: PROJECT_ID_PATTERN, description: 'Explicit project UUID, mutually exclusive with profileId' }))
const SCOPE = s.optional(s.enum(['profile', 'project'] as const, { description: 'Resolve the current conversation scope. Explicit IDs take precedence. Actions default to profile.' }))
const SELECTOR = { profileId: OPT_PROFILE_ID, projectId: OPT_PROJECT_ID, scope: SCOPE }
const SELECTOR_INPUT = s.object(SELECTOR)
const TARGET_OUTPUT = { profileId: s.optional(s.string()), projectId: s.optional(s.string()) }
const TOPIC_SUMMARY_SCHEMA = s.object({ topic: s.string(), description: s.string(), chars: s.number(), updatedAt: s.number() })
const DREAM_CONFIG_OUTPUT = s.object({ enabled: s.boolean(), hour: s.number(), timezone: s.string(), nextRunAt: s.optional(s.number()) })

const MEMORY_GET_INPUT_SCHEMA = s.object({
  ...SELECTOR,
  topic: s.optional(s.string({ minLength: 1, description: 'Optional L1 topic kebab-case slug to read its full body (omit to read L0 MEMORY.md plus the L1 topic index)' })),
})
const MEMORY_GET_OUTPUT_SCHEMA = s.object({
  ...TARGET_OUTPUT, enabled: s.boolean(), content: s.string(), initialized: s.boolean(),
  topics: s.array(TOPIC_SUMMARY_SCHEMA), topic: s.optional(s.string()), description: s.optional(s.string()),
})
const MEMORY_SET_INPUT_SCHEMA = s.object({
  ...SELECTOR,
  topic: s.optional(s.string({ minLength: 1, description: 'Optional L1 topic kebab-case slug (omit to write L0 MEMORY.md). Only create or update an L1 topic for a recurring cross-session domain — never for a one-off task; read an existing topic via builtin:memory.get before replacing it' })),
  description: s.optional(s.string({ description: 'Optional single-line L1 topic summary (<= 120 chars, shown in <memory_topics> index; only valid when topic is provided)' })),
  text: s.string({ description: `Markdown content to write (L0 cap ${MAX_MEMORY_CHARS} chars; L1 topic cap ${MAX_TOPIC_CHARS} chars). Store only durable cross-session preferences, guardrails, decisions, or non-derivable pitfalls that still matter 30 days later; NEVER store task progress/completion status ("saved", "verified", "not yet triggered"), workspace code/docs facts, live-queryable state, long write-ups that belong in builtin:notes, or meta-rules about maintaining memory` }),
  mode: s.optional(s.enum(['replace', 'append'] as const, { description: 'Write mode: "replace" (default; prefer replace when updating or correcting rules so stale lines do not accumulate) or "append"' })),
})
const MEMORY_SET_OUTPUT_SCHEMA = s.object({
  ...TARGET_OUTPUT, updated: s.boolean(), length: s.number(), topic: s.optional(s.string()), description: s.optional(s.string()),
})
const MEMORY_DELETE_INPUT_SCHEMA = s.object({
  ...SELECTOR,
  topic: s.string({ minLength: 1, description: 'Existing L1 topic kebab-case slug to delete (cannot delete core MEMORY.md)' }),
})
const MEMORY_DELETE_OUTPUT_SCHEMA = s.object({ ...TARGET_OUTPUT, deleted: s.boolean(), topic: s.string() })
const MEMORY_SEARCH_INPUT_SCHEMA = s.object({
  ...SELECTOR,
  allProfiles: s.optional(s.boolean({ description: 'When true, search memories across all Profiles (mutually exclusive with profileId and project targeting)' })),
  query: s.string({ minLength: 1, description: 'Case-insensitive multi-term AND search query (supports quoted phrases)' }),
  limit: s.optional(s.integer({ minimum: 1, maximum: 200, description: 'Maximum number of matching memory files to return (defaults to 30, max 200)' })),
})
const MEMORY_SEARCH_OUTPUT_SCHEMA = s.object({
  ...TARGET_OUTPUT, query: s.string(), hasMore: s.boolean(),
  results: s.array(s.object({
    profileId: s.optional(s.string()), target: s.string(), description: s.optional(s.string()),
    matches: s.array(s.object({ line: s.number(), preview: s.string() })),
  })),
})
const MEMORY_CONFIGURE_INPUT_SCHEMA = s.object({
  ...SELECTOR,
  enabled: s.boolean({ description: 'Whether long-term memory injection, writes, and Dream are enabled for this Profile or project' }),
  text: s.optional(s.string({ description: `Optional full L0 MEMORY.md replacement text (cap ${MAX_MEMORY_CHARS} chars) applied atomically before toggling enabled` })),
})
const MEMORY_CONFIGURE_OUTPUT_SCHEMA = s.object({ ...TARGET_OUTPUT, enabled: s.boolean() })
const UPDATE_MEMORY_INPUT_SCHEMA = s.object({
  scope: s.optional(s.enum(['profile', 'project'] as const, { description: 'Defaults to project in project conversations. Use profile only for explicit general preferences.' })),
  target: s.optional(s.string({ minLength: 1, description: 'Omit (or "MEMORY.md") for L0 core memory, or pass a kebab-case L1 topic slug (recurring domains only, never one-off tasks)' })),
  mode: s.enum(['append', 'replace', 'delete'] as const, { description: 'Prefer "replace" when updating/correcting rules; "delete" is only valid for L1 topic targets' }),
  description: s.optional(s.string({ description: 'Optional single-line L1 topic summary (<= 120 chars; only valid for topic append/replace)' })),
  text: s.optional(s.string({ description: 'Durable memory markdown (required for append/replace; omit for delete; never store task progress, workspace facts, or memory meta-rules)' })),
})
const DREAM_RUN_OUTPUT_SCHEMA = s.object({
  ...TARGET_OUTPUT, ran: s.boolean(), reason: s.optional(s.string()), applied: s.optional(s.boolean()),
  conflict: s.optional(s.boolean()), candidateCount: s.number(), beforeChars: s.optional(s.number()),
  afterChars: s.optional(s.number()), sentCount: s.optional(s.number()), consumed: s.optional(s.number()),
  topicsUpserted: s.optional(s.number()), topicsDeleted: s.optional(s.number()), topicCount: s.optional(s.number()),
  trigger: s.optional(s.string()),
})
const DREAM_COUNTS = {
  enabled: s.boolean(), candidateCount: s.number(), memoryChars: s.nullable(s.number()),
  topicCount: s.number(), lastRun: s.optional(s.anyObject()),
}
const DREAM_STATUS_OUTPUT_SCHEMA = s.object({
  ...TARGET_OUTPUT,
  globalEnabled: s.optional(s.boolean({ description: 'Global Dream schedule switch before applying the project setting' })),
  config: s.object({
    enabled: s.boolean({ description: 'Effective automatic Dream schedule after applying the global and project switches' }),
    hour: s.number(), timezone: s.string(),
  }),
  nextRunAt: s.optional(s.number()), running: s.array(s.string()),
  profiles: s.optional(s.array(s.object({ profileId: s.string(), ...DREAM_COUNTS }))),
  projects: s.optional(s.array(s.object({
    projectId: s.string(), ...DREAM_COUNTS,
    autoEnabled: s.boolean({ description: 'Project automatic Dream switch independent of the global schedule' }),
    lastChange: s.optional(s.object({ before: s.string(), after: s.string(), truncated: s.boolean(), at: s.number() })),
  }))),
})
const DREAM_CONFIGURE_INPUT_SCHEMA = s.object({
  projectId: OPT_PROJECT_ID,
  enabled: s.optional(s.boolean({ description: 'Enable or pause global automatic Dream consolidation across Profiles and projects, or toggle one project (manual Dream and candidate collection stay active)' })),
  hour: s.optional(s.integer({ minimum: 0, maximum: 23, description: 'Local daily Dream consolidation hour in 24-hour clock (0..23)' })),
  timezone: s.optional(s.string({ minLength: 1, description: 'IANA timezone name for the daily Dream schedule (e.g. Asia/Shanghai, UTC)' })),
})

export const isProfileMemoryEnabled = (doc: Pick<MemoryPluginDoc, 'disabledProfiles'> | undefined, profileId: string): boolean =>
  !(doc?.disabledProfiles ?? []).includes(profileId)

async function requireProfile(profiles: HelmxHostProfilesPort, profileId: string): Promise<void> {
  if ((await profiles.get(profileId)) === undefined) throw new HelmxError('profile_not_found', `Profile '${profileId}' does not exist`, 404, { profileId })
}

function resolveActionProfileId(explicitProfileId: string | undefined, context: PluginActionContext, getConversation: (id: number) => { profileId: string }): string {
  if (explicitProfileId !== undefined) return explicitProfileId
  if (context.conversationId !== undefined) return getConversation(context.conversationId).profileId
  throw new HelmxError('validation_error', 'Missing Profile target: provide --profile-id or a conversation context (CLI uses --current)', 400)
}

const formatTopicsXml = (header: string, topics: readonly MemoryTopicSummary[]): string =>
  ['<memory_topics>', header, ...topics.map((t) => `- \`${t.topic}\`: ${collapseTopicDescription(t.description) || t.topic}`), '</memory_topics>'].join('\n')

const formatExternalMcpTool = (tool: ExternalAgentMcpActionTool): string =>
  tool.kind === 'direct' ? tool.toolName : `${tool.metaToolName}({ actionId: "${tool.actionId}", ... })`

function buildExternalMemoryMcpGuideLines(mcp: ExternalAgentContextMcpInfo): string[] {
  if (!mcp.connected) return []
  const [getTool, searchTool, setTool, deleteTool] = ['get', 'search', 'set', 'delete'].map((id) => mcp.resolveActionTool(`${MEMORY_PLUGIN_ID}.${id}`))
  const lines: string[] = []
  if (getTool && searchTool) lines.push(`To read L1 topic bodies (\`topic: "<slug>"\`), call \`${formatExternalMcpTool(getTool)}\`; to search across memories, call \`${formatExternalMcpTool(searchTool)}\`.`)
  else if (getTool) lines.push(`To read L1 topic bodies (\`topic: "<slug>"\`), call \`${formatExternalMcpTool(getTool)}\`.`)
  else if (searchTool) lines.push(`To search across memories, call \`${formatExternalMcpTool(searchTool)}\`.`)
  if (setTool) {
    const delClause = deleteTool ? ` (or delete topics via \`${formatExternalMcpTool(deleteTool)}\`)` : ''
    lines.push(`When not in read-only mode, on explicit user requests to remember, forget, or correct durable cross-session preferences, guardrails, or non-derivable pitfalls, update Helmx memory via \`${formatExternalMcpTool(setTool)}\`${delClause} rather than only agent-local memory; never store task progress/completion status, workspace code/docs facts, live-queryable state, one-off task topics, or meta-rules about maintaining memory.`)
  } else if (deleteTool) {
    lines.push(`When not in read-only mode, on explicit user requests to forget a durable topic preference, remove it from Helmx memory via \`${formatExternalMcpTool(deleteTool)}\` rather than only agent-local memory.`)
  }
  return lines
}

export function createMemoryPlugin(options: { dream?: DreamEngineOptions } = {}): PluginDefinition {
  return {
    id: MEMORY_PLUGIN_ID,
    name: { en: 'Long-term Memory', 'zh-CN': '长期记忆' },
    description: {
      en: 'Autonomous hierarchical long-term memory: manages L0 MEMORY.md, L1 memory/<topic>.md, update_memory tool, and daily Dream.',
      'zh-CN': '自主分层长期记忆：按角色和项目管理 L0 MEMORY.md、L1 主题记忆、update_memory 工具与每日 Dream 整理。',
    },
    icon: 'sparkles',
    version: '0.1.0',
    ...resolvePluginClientAssets(MEMORY_PLUGIN_ID, 'memory', 'memory_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        dreamModel: s.optional(s.string({
          format: 'model',
          default: '',
          'x-helmx': {
            title: { en: 'Dream model', 'zh-CN': 'Dream 整理模型' },
            description: { en: 'Optional model used for memory Dream consolidation (leave default to follow the conversation/Profile model).', 'zh-CN': '记忆 Dream 整理使用的模型（留空则沿用会话/Profile 生效模型）。' },
          },
        })),
      }))
      const { profiles } = ctx.host
      const projects = new ProjectMemory(ctx)
      const store = new MemoryStore(ctx.host, projects)
      const stateDoc = ctx.doc<MemoryPluginDoc>('state', { disabledProfiles: [], initializedProfiles: [] })
      const missingNotified = new Set<string>()

      const isEnabled = (key: string): boolean => {
        const id = projectIdOf(key)
        return id ? !!projects.provider?.get(id) && projects.read(id).enabled !== false : isProfileMemoryEnabled(stateDoc.get(), key)
      }
      const isInitialized = (key: string): boolean => {
        const id = projectIdOf(key)
        return id ? !!projects.read(id).initialized : stateDoc.get().initializedProfiles.includes(key)
      }
      const markInitialized = (profileId: string): void => {
        const id = projectIdOf(profileId)
        if (id) return projects.update(id, { initialized: true })
        stateDoc.update((c) => (c.initializedProfiles.includes(profileId) ? c : { ...c, initializedProfiles: [...c.initializedProfiles, profileId] }))
      }
      const pruneDeletedProfile = (profileId: string): void => {
        missingNotified.delete(profileId)
        stateDoc.update((c) =>
          !c.disabledProfiles.includes(profileId) && !c.initializedProfiles.includes(profileId)
            ? c
            : { ...c, disabledProfiles: c.disabledProfiles.filter((id) => id !== profileId), initializedProfiles: c.initializedProfiles.filter((id) => id !== profileId) },
        )
      }
      const reconcileDeletedProfiles = async (): Promise<void> => {
        const snap = stateDoc.get()
        if (!snap.disabledProfiles.length && !snap.initializedProfiles.length && !missingNotified.size) return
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
      const resolveAndRequire = async (input: Infer<typeof SELECTOR_INPUT>, context: PluginActionContext): Promise<string> => {
        if (input.projectId !== undefined) {
          if (input.profileId !== undefined) throw new HelmxError('validation_error', 'projectId and profileId are mutually exclusive', 400)
          return projects.require(input.projectId)
        }
        if (!input.profileId && input.scope === 'project') {
          if (context.conversationId === undefined) throw new HelmxError('validation_error', 'Project scope requires a conversation or projectId', 400)
          return projects.require(projects.resolve(context.conversationId))
        }
        const profileId = resolveActionProfileId(input.profileId, context, (id) => ctx.host.getConversation(id))
        await requireProfile(profiles, profileId)
        return profileId
      }

      ctx.action<Infer<typeof MEMORY_GET_INPUT_SCHEMA>, Infer<typeof MEMORY_GET_OUTPUT_SCHEMA>>({
        id: 'get', exposeToPrompt: false, idempotent: true,
        description: 'Read Profile or project L0 MEMORY.md plus its L1 topic index, or read one L1 topic body when topic is provided',
        inputSchema: MEMORY_GET_INPUT_SCHEMA, outputSchema: MEMORY_GET_OUTPUT_SCHEMA,
        async handler(input, context) {
          const key = await resolveAndRequire(input, context)
          const topics = await store.listTopics(key)
          const base = { ...memoryTarget(key), enabled: isEnabled(key), initialized: isInitialized(key), topics }
          if (input.topic !== undefined) {
            const detail = await store.getTopic(key, assertTopicId(input.topic))
            return { ...base, content: detail.content, topic: detail.topic, description: detail.description }
          }
          const content = await store.getMemory(key).catch((err: unknown) => { if (isMemoryNotFoundError(err)) return ''; throw err })
          return { ...base, content }
        },
      })

      ctx.action<Infer<typeof MEMORY_SET_INPUT_SCHEMA>, Infer<typeof MEMORY_SET_OUTPUT_SCHEMA>>({
        id: 'set', exposeToPrompt: false,
        description: 'Write Profile or project L0 MEMORY.md or an L1 topic memory; store only durable cross-session preferences, corrections, or non-derivable pitfalls (never task progress/status, workspace-documented or live-queryable facts, one-off task topics, or memory meta-rules)',
        inputSchema: MEMORY_SET_INPUT_SCHEMA, outputSchema: MEMORY_SET_OUTPUT_SCHEMA,
        async handler(input, context) {
          const key = await resolveAndRequire(input, context)
          if (!isEnabled(key)) throw disabledError(key, 'writing memory')
          if (input.topic !== undefined) {
            const saved = await store.updateTopic(key, input.topic, { text: input.text, mode: input.mode ?? 'replace', description: input.description })
            return { ...memoryTarget(key), updated: true, length: saved.chars, topic: saved.topic, description: saved.description }
          }
          if (input.description !== undefined) throw new HelmxError('validation_error', 'description is only supported when writing a topic (--topic)', 400, {})
          const written = await store.updateMemory(key, input.text, input.mode ?? 'replace')
          markInitialized(key)
          return { ...memoryTarget(key), updated: true, length: written.length }
        },
      })

      ctx.action<Infer<typeof MEMORY_DELETE_INPUT_SCHEMA>, Infer<typeof MEMORY_DELETE_OUTPUT_SCHEMA>>({
        id: 'delete', exposeToPrompt: false,
        description: 'Delete an obsolete or empty L1 topic memory file (memory/<topic>.md); cannot delete core MEMORY.md',
        inputSchema: MEMORY_DELETE_INPUT_SCHEMA, outputSchema: MEMORY_DELETE_OUTPUT_SCHEMA,
        async handler(input, context) {
          const key = await resolveAndRequire(input, context)
          if (!isEnabled(key)) throw disabledError(key, 'deleting topic memory')
          const res = await store.deleteTopic(key, input.topic)
          return { ...memoryTarget(key), deleted: res.deleted, topic: res.topic }
        },
      })

      ctx.action<Infer<typeof MEMORY_SEARCH_INPUT_SCHEMA>, Infer<typeof MEMORY_SEARCH_OUTPUT_SCHEMA>>({
        id: 'search', exposeToPrompt: false, idempotent: true,
        description: 'Search memory files with case-insensitive multi-term AND matching (supports optional allProfiles and limit)',
        inputSchema: MEMORY_SEARCH_INPUT_SCHEMA, outputSchema: MEMORY_SEARCH_OUTPUT_SCHEMA,
        async handler(input, context) {
          if (input.allProfiles === true && (input.profileId !== undefined || input.projectId !== undefined || input.scope === 'project')) throw new HelmxError('validation_error', 'allProfiles cannot target a specific Profile or project', 400)
          const maxResults = input.limit ?? 30
          if (input.allProfiles === true) {
            const results: Array<{ profileId: string; target: string; description?: string; matches: Array<{ line: number; preview: string }> }> = []
            let hasMore = false
            for (const profile of (await ctx.host.profiles.list()).slice().sort((a, b) => a.id.localeCompare(b.id))) {
              const remaining = maxResults - results.length
              if (remaining <= 0) {
                if ((await store.searchMemoryPage(profile.id, input.query, { limit: 1 })).results.length > 0) { hasMore = true; break }
                continue
              }
              const page = await store.searchMemoryPage(profile.id, input.query, { limit: remaining })
              for (const item of page.results) results.push({ ...item, profileId: profile.id })
              if (page.hasMore) { hasMore = true; break }
            }
            return { query: input.query.trim(), results, hasMore }
          }
          const key = await resolveAndRequire(input, context)
          const page = await store.searchMemoryPage(key, input.query, { limit: maxResults })
          return { ...memoryTarget(key), query: input.query.trim(), results: page.results, hasMore: page.hasMore }
        },
      })

      ctx.action<Infer<typeof MEMORY_CONFIGURE_INPUT_SCHEMA>, Infer<typeof MEMORY_CONFIGURE_OUTPUT_SCHEMA>>({
        id: 'configure', exposeToPrompt: false,
        description: 'Enable or disable long-term memory for a Profile or project (disabling suppresses injection/writes while keeping files on disk; optionally replaces MEMORY.md atomically)',
        inputSchema: MEMORY_CONFIGURE_INPUT_SCHEMA, outputSchema: MEMORY_CONFIGURE_OUTPUT_SCHEMA,
        async handler(input, context) {
          const key = await resolveAndRequire(input, context)
          if (input.text !== undefined) {
            if (!isEnabled(key) && !input.enabled) throw disabledError(key, 'writing MEMORY.md')
            await store.updateMemory(key, input.text, 'replace', input.enabled ? 'enable' : 'edit')
            markInitialized(key)
          }
          if (input.enabled && !isInitialized(key)) {
            await store.ensureMemory(key, 'enable')
            markInitialized(key)
          }
          const projectId = projectIdOf(key)
          if (projectId) await projects.configure(projectId, { enabled: input.enabled })
          else stateDoc.update((c) => ({
            ...c,
            disabledProfiles: input.enabled
              ? c.disabledProfiles.filter((id) => id !== key)
              : c.disabledProfiles.includes(key) ? c.disabledProfiles : [...c.disabledProfiles, key],
          }))
          return { ...memoryTarget(key), enabled: input.enabled }
        },
      })

      const loadMemoryForPrompt = async (key: string): Promise<{ rawMemory: string; missingAfterInit: boolean }> => {
        try {
          const rawMemory = await store.getMemory(key)
          missingNotified.delete(key)
          if (!isInitialized(key)) markInitialized(key)
          return { rawMemory, missingAfterInit: false }
        } catch (err) {
          if (!isMemoryNotFoundError(err)) throw err
          if (!isInitialized(key)) {
            const rawMemory = await store.ensureMemory(key)
            markInitialized(key)
            return { rawMemory, missingAfterInit: false }
          }
          if (!missingNotified.has(key)) {
            await ctx.host.emitEvent('notification', {
              type: 'notification', level: 'warning',
              title: `Long-term memory file missing: ${key}/MEMORY.md`,
              body: `Scope '${key}' MEMORY.md once existed but was deleted externally; this turn proceeds without memory and self-heals after the next update_memory write or file restoration`,
            })
            missingNotified.add(key)
          }
          return { rawMemory: '', missingAfterInit: true }
        }
      }

      const buildMemorySections = async (
        key: string,
        opts: { missingHint: string; truncationNote: string; guideText: string; wrapEmptyGuide?: boolean; topicsHeader: string },
      ): Promise<Array<{ id: string; text: string }>> => {
        const out: Array<{ id: string; text: string }> = []
        const { rawMemory, missingAfterInit } = await loadMemoryForPrompt(key)
        if (missingAfterInit) {
          out.push({
            id: 'memory.assets-missing',
            text: `<memory_assets_missing>\n[Warning] Long-term memory asset missing (${key}/MEMORY.md existed but was deleted).\nPlease remind the user to check the memory directory or ${opts.missingHint}; until then this scope has no core memory.\n</memory_assets_missing>`,
          })
        }
        if (rawMemory.trim()) {
          const memory = rawMemory.length > MAX_MEMORY_CHARS ? `${rawMemory.slice(0, MAX_MEMORY_CHARS)}${opts.truncationNote}` : rawMemory
          out.push({ id: 'memory.content', text: opts.guideText ? `<memory>\n${memory}\n</memory>\n${opts.guideText}` : `<memory>\n${memory}\n</memory>` })
        } else if (opts.guideText) {
          out.push({ id: 'memory.guide', text: opts.wrapEmptyGuide ? `<memory_guide>\n${opts.guideText}\n</memory_guide>` : opts.guideText })
        }
        const topics = await store.listTopics(key)
        if (topics.length > 0) out.push({ id: 'memory.topics', text: formatTopicsXml(opts.topicsHeader, topics.slice(0, MAX_TOPICS_PER_PROFILE)) })
        return out
      }

      const sectionsFor = async (conv: { id: number; profileId: string; parentConversationId?: number }, mcp?: ExternalAgentContextMcpInfo) => {
        if (!isMemorySessionEligible(conv)) return []
        const projectId = projects.resolve(conv.id)
        const keys = [conv.profileId, ...(projectId ? [projectKey(projectId)] : [])].filter(isEnabled)
        const sections: Array<{ id: string; text: string }> = []
        const guide = mcp ? buildExternalMemoryMcpGuideLines(mcp).join('\n') : MEMORY_USAGE_NOTE
        for (const key of keys) {
          const project = !!projectIdOf(key)
          const scope = project ? 'project' : 'profile'
          let scopedGuide = key === keys[0] ? guide : ''
          if (scopedGuide && projectId) {
            scopedGuide += ' Use scope="project" for project memory. Use scope="profile" only for explicit general preferences. Never copy project facts to Profile memory.'
          } else if (scopedGuide && projectId === null) {
            scopedGuide += ' Project context is unavailable. Only use scope="profile" for explicit general preferences.'
          }
          const added = await buildMemorySections(key, {
            missingHint: mcp ? `restore ${key}/MEMORY.md` : 'rebuild via update_memory',
            truncationNote: mcp ? EXTERNAL_MEMORY_TRUNCATION_NOTE : MEMORY_TRUNCATION_NOTE,
            guideText: scopedGuide, wrapEmptyGuide: !!mcp,
            topicsHeader: mcp ? 'Read an L1 topic body on demand only when the task actually touches that domain:'
              : `Read relevant L1 topics via builtin:memory.get with scope="${scope}" and topic="<slug>" before use:`,
          })
          for (const section of added) sections.push({
            id: project ? section.id.replace('memory.', 'memory.project.') : section.id,
            text: projectId ? `[${scope} memory: ${project ? projectId : conv.profileId}]\n${section.text}` : section.text,
          })
        }
        return sections
      }

      ctx.hook.onBeforeTurn(async (turn) => {
        const added = await sectionsFor(turn.conversation)
        if (!added.length) {
          if (!turn.tools.some((t) => t.name === 'update_memory')) return { action: 'continue' }
          return { action: 'transform', value: { ...turn, tools: turn.tools.filter((t) => t.name !== 'update_memory') } }
        }
        return { action: 'transform', value: { ...turn, sections: [...turn.sections, ...added] } }
      })

      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        async buildContext(input): Promise<ExternalAgentContextContribution[]> {
          if (!input.isTopLevel) return []
          const sections = await sectionsFor(input.conversation, input.mcp)
          return sections.map((sec) => ({ ...sec, scope: 'session_open', priority: 100 }))
        },
      })

      ctx.tool<Infer<typeof UPDATE_MEMORY_INPUT_SCHEMA>>({
        name: 'update_memory',
        description: `Update top-level memory (project by default in project conversations, scope=profile for explicit general preferences). Write L0 MEMORY.md (cap ${MAX_MEMORY_CHARS} chars) or an L1 topic memory file (target="<kebab-slug>", cap ${MAX_TOPIC_CHARS} chars; mode="append"|"replace"|"delete"). Store only durable cross-session preferences, corrections, or non-derivable pitfalls; never store task progress/completion status, workspace code/docs facts, live-queryable state, one-off task topics, or meta-rules about maintaining memory. Prefer mode="replace" to update/correct existing rules; read an existing L1 topic via builtin:memory.get before replacing it.`,
        inputSchema: UPDATE_MEMORY_INPUT_SCHEMA,
        presentationMetaSchema: s.object({ ...TARGET_OUTPUT, target: s.string(), changed: s.boolean() }),
        async execute(input, context) {
          const conv = ctx.host.getConversation(context.conversationId)
          if (!isMemorySessionEligible(conv)) {
            throw new HelmxError('memory_session_not_eligible', `Conversation ${conv.id} is a child conversation; calling update_memory is only allowed in top-level conversations`, 403, { conversationId: conv.id, profileId: conv.profileId })
          }
          const id = input.scope === 'profile' ? undefined : projects.resolve(conv.id)
          const key = id !== undefined || input.scope === 'project' ? projects.require(id) : conv.profileId
          if (!isEnabled(key)) throw disabledError(key, 'calling update_memory')

          const result = (target: string, fields: { updated: true; length: number; description?: string } | { deleted: boolean }) => {
            const location = { ...memoryTarget(key), target }
            return { output: JSON.stringify({ ...fields, ...location }), presentationMeta: { ...location, changed: 'updated' in fields || fields.deleted } }
          }
          if (input.target === undefined || input.target === 'MEMORY.md') {
            if (input.mode === 'delete') throw new HelmxError('validation_error', 'cannot delete core MEMORY.md; pass a topic slug as target to delete a topic', 400, {})
            if (input.description !== undefined) throw new HelmxError('validation_error', 'description is only valid when updating a topic target', 400, {})
            if (typeof input.text !== 'string') throw new HelmxError('validation_error', 'text is required when updating MEMORY.md', 400, {})
            const content = await store.updateMemory(key, input.text, input.mode)
            markInitialized(key)
            return result('MEMORY.md', { updated: true, length: content.length })
          }

          const slug = assertTopicId(input.target)
          if (input.mode === 'delete') {
            if (input.text !== undefined || input.description !== undefined) {
              throw new HelmxError('validation_error', 'text and description must be omitted when mode is delete', 400, { target: slug })
            }
            const deleted = await store.deleteTopic(key, slug)
            return result(deleted.topic, { deleted: deleted.deleted })
          }
          if (typeof input.text !== 'string') throw new HelmxError('validation_error', 'text is required when mode is append or replace', 400, { target: slug })
          const saved = await store.updateTopic(key, slug, { text: input.text, mode: input.mode, description: input.description })
          return result(saved.topic, { updated: true, description: saved.description, length: saved.chars })
        },
      })

      const dreamDoc = ctx.doc<DreamDoc>('dream', { version: 1, config: { enabled: true, hour: 3, timezone: defaultDreamTimezone() }, runs: {} })
      const reportDream = (level: 'error' | 'warning') => (title: string, detail: unknown): void => {
        reportPluginError(ctx.host, { logTag: 'memory-dream', bodyPrefix: '[memory-dream]', title, detail, level })
      }
      const dream = createDreamEngine({
        dataDir: ctx.dataDir, doc: dreamDoc, store, projects, isMemoryEnabled: isEnabled,
        redact: (t) => ctx.host.redact(t), atomicWriteFile: (p, c) => ctx.host.atomicWriteFile(p, c),
        completeText: (i) => ctx.host.completeText(i), listModels: () => ctx.host.listModels(),
        listConversations: (f) => ctx.host.listConversations(f), profiles: { list: async () => ctx.host.profiles.list() },
        getDreamModel: () => { const raw = (ctx.getConfig() as { dreamModel?: unknown }).dreamModel; return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined },
        emitError: reportDream('error'), emitWarning: reportDream('warning'),
      }, options.dream)

      ctx.host.onEvent('profile.changed', (event) => {
        if (event && typeof event === 'object' && (event as { type?: unknown }).type === 'profile.changed' && (event as { removed?: unknown }).removed === true) {
          const profileId = (event as { profile?: { id?: unknown } }).profile?.id
          if (typeof profileId === 'string' && profileId !== '') pruneDeletedProfile(profileId)
        }
      })
      const forget = (key: string) => {
        missingNotified.delete(key)
        dream.forget(key)
      }
      const reconcile = () => projects.reconcile(forget)
      ctx.host.onEvent(PROJECT_DELETED_EVENT, async (event) => {
        if (event && typeof event === 'object' && 'projectId' in event && typeof event.projectId === 'string') {
          await projects.removeIfDeleted(event.projectId, forget)
        }
      })
      ctx.onCapabilityChanged(PROJECT_CONTEXT_CAPABILITY_ID, () => {
        void reconcile().catch((err) => {
          // The host also releases capabilities during disposal, when host ports are already closed.
          if (err instanceof HelmxError && (err.code === 'plugin_host_disposed' || err.code === 'plugin_context_expired')) return
          reportDream('error')('Project memory reconciliation failed', err)
        })
      })
      ctx.hook.onTurnSettled((payload) => dream.collectFromSettledTurn(payload))
      ctx.service({
        id: 'memory-dream', reconcile, reconcileAfter: [PROJECTS_PLUGIN_ID], liveTasks: () => dream.liveTasks(), stop: () => dream.stop(),
        async start() {
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({ pluginId: MEMORY_PLUGIN_ID, skillId: MEMORY_SKILL_ID, relativeDir: 'memory/skill', missingErrorCode: 'memory_skill_missing' }))
          await reconcileDeletedProfiles()
          await dream.start()
        },
      })

      ctx.action<Infer<typeof SELECTOR_INPUT>, Infer<typeof DREAM_RUN_OUTPUT_SCHEMA>>({
        id: 'dream', exposeToPrompt: false, cli: { timeoutMs: 0 },
        description: 'Run Dream memory consolidation immediately for a Profile or project to filter settled-turn candidates into L0/L1 memory',
        inputSchema: SELECTOR_INPUT, outputSchema: DREAM_RUN_OUTPUT_SCHEMA,
        async handler(input, context) {
          const key = await resolveAndRequire(input, context)
          if (!isEnabled(key)) throw disabledError(key, 'dreaming (which writes MEMORY.md)')
          const { profileId: _key, ...result } = await dream.dreamFor(key, 'manual')
          return { ...memoryTarget(key), ...result }
        },
      })

      ctx.action<Infer<typeof SELECTOR_INPUT>, Infer<typeof DREAM_STATUS_OUTPUT_SCHEMA>>({
        id: 'dream_status', exposeToPrompt: false, idempotent: true,
        description: 'Inspect global Dream schedule, next run time, active runs, and Profile or project memory, topic, and candidate counts',
        inputSchema: SELECTOR_INPUT, outputSchema: DREAM_STATUS_OUTPUT_SCHEMA,
        async handler(input, context) {
          if (!input.projectId && !input.profileId && !input.scope && context.conversationId === undefined) return dream.status()
          const focus = await resolveAndRequire(input, context)
          const projectId = projectIdOf(focus)
          if (projectId) return dream.projectStatus(projectId)
          return { ...await dream.status(focus), profileId: focus }
        },
      })

      ctx.action<Infer<typeof DREAM_CONFIGURE_INPUT_SCHEMA>, Infer<typeof DREAM_CONFIG_OUTPUT>>({
        id: 'dream_configure', exposeToPrompt: false,
        description: 'Toggle one project with projectId and enabled, or update global daily Dream consolidation schedule (enabled flag, daily hour 0..23, and IANA timezone)',
        inputSchema: DREAM_CONFIGURE_INPUT_SCHEMA, outputSchema: DREAM_CONFIG_OUTPUT,
        async handler(input) {
          if (input.projectId === undefined) return dream.configure(input)
          if (input.enabled === undefined || input.hour !== undefined || input.timezone !== undefined) {
            throw new HelmxError('validation_error', 'Project Dream requires enabled and uses the global hour and timezone', 400)
          }
          await projects.configure(input.projectId, { paused: !input.enabled })
          const { config, nextRunAt } = dreamDoc.get()
          const enabled = config.enabled && input.enabled
          return { ...config, enabled, ...(enabled && nextRunAt !== undefined ? { nextRunAt } : {}) }
        },
      })

      ctx.ui.toolView({ id: 'memory-update', toolNames: ['update_memory'], replaceRow: true, foldable: true, client: { module: 'MemoryUpdateRow.tsx', export: 'MemoryUpdateRow' } })
      ctx.ui.slot({ id: 'project-memory-section', target: PROJECT_MEMORY_SLOT, client: { module: 'index.tsx', export: 'ProjectMemorySection' } })
      ctx.ui.slot({ id: 'profile-memory-section', target: PROFILE_DETAIL_SECTION_SLOT, order: 10, client: { module: 'index.tsx', export: 'ProfileMemorySection' } })
    },
  }
}
