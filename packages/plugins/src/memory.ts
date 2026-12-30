/**
 * builtin:memory: autonomous Profile and project hierarchical long-term memory plugin
 * (L0 `MEMORY.md`, L1 `memory/<topic>.md`, `update_memory`, and daily Dream).
 */
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, PROFILE_DETAIL_SECTION_SLOT, assertProfileId, s,
  type ConversationInput, type ExternalAgentContextCapability, type ExternalAgentContextContribution, type ExternalAgentContextMcpInfo,
  type ExternalAgentMcpActionTool, type HelmxHostProfilesPort, type Infer, type PluginActionContext, type PluginDefinition, type ResourceTick, type Schema,
} from '@helmx/protocol'
import { ensureCompanionSkill } from './companion-skill.js'
import { resolvePluginClientAssets } from './asset-paths.js'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_MEMORY_SLOT, PROJECTS_PLUGIN_ID } from './contracts.js'
import { ProjectMemory, PROJECT_ID_PATTERN, disabledError, projectKey, projectIdOf, memoryTarget } from './memory/project.js'
import { reportPluginError } from './shared-helpers.js'
import { DreamCandidates } from './memory/candidates.js'
import { assertSameScope, memoryAccess, memoryChain, schedule, visible, type Guard } from './memory/access.js'
import { canAccess } from './resource-access.js'
import {
  MEMORY_ADMISSION, MEMORY_EXCLUSIONS, MEMORY_RECALL, MEMORY_REVISION, MEMORY_SCOPE,
  MEMORY_UPDATE_DESCRIPTION, MEMORY_USAGE_NOTE, OTHER_PROJECT, PROJECT_USAGE_NOTE,
} from './memory/guidance.js'
import {
  assertTopicId, collapseTopicDescription, isMemoryNotFoundError, isMemorySessionEligible,
  MEMORY_PLUGIN_ID, MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPICS_PER_PROFILE, MemoryStore, type MemoryTopicSummary, type MemorySearchMatch,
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
  AUTO_TRIGGER_FAILURE_COOLDOWN_MS, boundHeadTailExcerpt, buildDreamRepairSystemPrompt, buildDreamSystemPrompt,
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

const MEMORY_TRUNCATION_NOTE = `\n[helmx note: MEMORY.md exceeds ${MAX_MEMORY_CHARS} chars. Showing the first ${MAX_MEMORY_CHARS}. Consolidate via update_memory.]`
const EXTERNAL_MEMORY_TRUNCATION_NOTE = `\n[helmx note: MEMORY.md exceeds ${MAX_MEMORY_CHARS} chars. Showing the first ${MAX_MEMORY_CHARS}.]`

const OPT_PROFILE_ID = s.optional(s.string({ minLength: 1, description: 'Profile ID for general preferences. Defaults to the conversation Profile.' }))
const OPT_PROJECT_ID = s.optional(s.string({ pattern: PROJECT_ID_PATTERN, description: 'Project ID (personal or UUID), mutually exclusive with profileId' }))
const SCOPE = s.optional(s.enum(['profile', 'project'] as const, { description: 'Resolve the current conversation scope. Explicit IDs take precedence. Actions default to the current Profile.' }))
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
  text: s.string({ description: `Markdown content for lasting use (L0 cap ${MAX_MEMORY_CHARS} chars, L1 cap ${MAX_TOPIC_CHARS}). ${MEMORY_REVISION} ${MEMORY_EXCLUSIONS}` }),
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
  scope: s.optional(s.enum(['profile', 'project'] as const, { description: 'Defaults to the current project. Use profile only for explicit general preferences.' })),
  target: s.optional(s.string({ minLength: 1, description: 'Omit (or "MEMORY.md") for L0 core memory, or pass a kebab-case L1 topic slug (recurring domains only, never one-off tasks)' })),
  mode: s.enum(['append', 'replace', 'delete'] as const, { description: 'Prefer "replace" when updating/correcting rules; "delete" is only valid for L1 topic targets' }),
  description: s.optional(s.string({ description: 'Optional single-line L1 topic summary (<= 120 chars; only valid for topic append/replace)' })),
  text: s.optional(s.string({ description: `Markdown for append or replace. Omit for delete. L0 cap ${MAX_MEMORY_CHARS} chars, L1 cap ${MAX_TOPIC_CHARS}.` })),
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

function buildExternalMemoryMcpGuideLines(mcp: ExternalAgentContextMcpInfo, writable: boolean): string[] {
  if (!mcp.connected) return []
  const [getTool, searchTool, setTool, deleteTool] = (writable ? ['get', 'search', 'set', 'delete'] : ['get', 'search']).map((id) => mcp.resolveActionTool(`${MEMORY_PLUGIN_ID}.${id}`))
  const lines: string[] = []
  if (getTool) lines.push(`Read full memory via \`${formatExternalMcpTool(getTool)}\` (topic for L1).`)
  if (searchTool) lines.push(`Search via \`${formatExternalMcpTool(searchTool)}\`.`)
  if (setTool) {
    lines.push(`When writable, update Helmx memory via \`${formatExternalMcpTool(setTool)}\`. ${MEMORY_ADMISSION} Read the full target before replacing it. ${MEMORY_REVISION} ${MEMORY_EXCLUSIONS}`)
  }
  if (deleteTool) lines.push(`When writable, forget a whole topic via \`${formatExternalMcpTool(deleteTool)}\` only on explicit request.`)
  if (setTool || deleteTool) lines.push(`${MEMORY_SCOPE} ${OTHER_PROJECT}`)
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
      const access = memoryAccess(ctx.host)
      const candidates = new DreamCandidates(ctx.dataDir, (path, content) => ctx.host.atomicWriteFile(path, content), projects, options.dream?.clock)
      const store = new MemoryStore(ctx.host, projects, candidates)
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
      const retainProfiles = (keep: (id: string) => boolean): void => {
        for (const key of missingNotified) if (!keep(key)) missingNotified.delete(key)
        stateDoc.update((c) => {
          const disabledProfiles = c.disabledProfiles.filter(keep)
          const initializedProfiles = c.initializedProfiles.filter(keep)
          return disabledProfiles.length === c.disabledProfiles.length && initializedProfiles.length === c.initializedProfiles.length
            ? c
            : { ...c, disabledProfiles, initializedProfiles }
        })
      }
      const reconcileDeletedProfiles = async (): Promise<void> => {
        const snap = stateDoc.get()
        if (!snap.disabledProfiles.length && !snap.initializedProfiles.length && !missingNotified.size) return
        const existingIds = new Set((await profiles.list()).map((p) => p.id))
        retainProfiles(id => existingIds.has(id))
      }
      type Selector = Infer<typeof SELECTOR_INPUT>
      const resolveKey = (input: Selector, context: PluginActionContext): string => {
        if (input.projectId !== undefined) {
          if (input.profileId !== undefined) throw new HelmxError('validation_error', 'projectId and profileId are mutually exclusive', 400)
          return projectKey(input.projectId)
        }
        if (!input.profileId && input.scope === 'project') {
          if (context.conversationId === undefined) throw new HelmxError('validation_error', 'Project scope requires a conversation or projectId', 400)
          return projectKey(projects.resolve(context.conversationId))
        }
        const profileId = resolveActionProfileId(input.profileId, context, (id) => ctx.host.getConversation(id))
        assertProfileId(profileId)
        return profileId
      }
      const resolveAndRequire = async (input: Selector, context: PluginActionContext, tick: ResourceTick) => {
        const key = resolveKey(input, context)
        const id = projectIdOf(key)
        const source = input.profileId || input.projectId ? undefined : context.conversationId
        const membership = source !== undefined ? access.guardConversation(source, 'read') : undefined
        const check = () => {
          context.signal?.throwIfAborted()
          access.check(key, tick)
          context.assertResourceAccess?.(memoryChain(key), tick)
          membership?.()
          if (membership) assertSameScope(key, resolveKey(input, context))
        }
        check()
        if (id) projects.require(id)
        else await requireProfile(profiles, key)
        check()
        return { key, check }
      }

      // Only single-scope actions share this path. Search and status can span all Profiles.
      function scopedAction<I extends Selector, O>(
        id: string, tick: ResourceTick, description: string, inputSchema: Schema<I>, outputSchema: Schema<O>,
        run: (key: string, input: I, context: PluginActionContext, check: Guard) => Promise<O>, options?: { idempotent?: true; readOnly?: true; cli?: { timeoutMs: number } },
      ) {
        ctx.action<I, O>({
          id, description, inputSchema, outputSchema, exposeToPrompt: false, ...options,
          resource: { kind: 'memory', tick, resolve: (input, context) => memoryChain(resolveKey(input, context)) },
          async handler(input, context) {
            const { key, check } = await resolveAndRequire(input, context, tick)
            const result = await run(key, input, context, check)
            if (tick === 'read') check()
            return result
          },
        })
      }

      const assertDestination = (key: string, selector: Selector, context: PluginActionContext, intent: 'save' | 'manage') => {
        const explicit = !!(selector.scope || selector.profileId || selector.projectId)
        if (!explicit && !projectIdOf(key)) {
          throw new HelmxError('memory_scope_ambiguous', 'Select scope="profile" for a general preference or scope="project" for this project.', 409)
        }
        // A reference can veto an inferred target or a proposed save. It cannot change the object already selected for management.
        if (!explicit || (intent === 'save' && !selector.projectId)) projects.assertTurnScope(key, context)
      }

      const saveMemory = async (key: string, input: Infer<typeof MEMORY_SET_INPUT_SCHEMA>, context: PluginActionContext, check: Guard, purpose: 'enable' | 'edit' = 'edit') => {
        if (purpose === 'edit' && !isEnabled(key)) throw disabledError(key, 'writing memory')
        if (input.topic === undefined && input.description !== undefined) throw new HelmxError('validation_error', 'description is only supported when writing a topic (--topic)', 400)
        assertDestination(key, input, context, 'save')
        const mode = input.mode ?? 'replace'
        if (input.topic !== undefined) {
          const saved = await store.updateTopic(key, input.topic, { text: input.text, description: input.description, mode }, check)
          return { updated: true as const, length: saved.chars, description: saved.description }
        }
        const content = await store.updateMemory(key, input.text, mode, purpose, check)
        check()
        markInitialized(key)
        return { updated: true as const, length: content.length }
      }

      const deleteTopic = async (key: string, input: Infer<typeof MEMORY_DELETE_INPUT_SCHEMA>, context: PluginActionContext, check: Guard) => {
        if (!isEnabled(key)) throw disabledError(key, 'deleting topic memory')
        assertDestination(key, input, context, 'manage')
        return store.deleteTopic(key, input.topic, check)
      }

      scopedAction('get', 'read',
        'Read Profile or project L0 MEMORY.md plus its L1 topic index, or read one L1 topic body when topic is provided',
        MEMORY_GET_INPUT_SCHEMA, MEMORY_GET_OUTPUT_SCHEMA,
        async (key, input) => {
          const topics = await store.listTopics(key)
          const base = { ...memoryTarget(key), enabled: isEnabled(key), initialized: isInitialized(key), topics }
          if (input.topic !== undefined) {
            const detail = await store.getTopic(key, assertTopicId(input.topic))
            return { ...base, content: detail.content, topic: detail.topic, description: detail.description }
          }
          const content = await store.getMemory(key).catch((err: unknown) => { if (isMemoryNotFoundError(err)) return ''; throw err })
          return { ...base, content }
        }, { idempotent: true, readOnly: true },
      )

      scopedAction('set', 'write',
        `Write durable cross-session rules to L0 MEMORY.md or an L1 topic. ${MEMORY_ADMISSION} ${MEMORY_SCOPE} ${OTHER_PROJECT}`,
        MEMORY_SET_INPUT_SCHEMA, MEMORY_SET_OUTPUT_SCHEMA,
        async (key, input, context, check) => {
          const saved = await saveMemory(key, input, context, check)
          return { ...memoryTarget(key), ...saved, ...(input.topic !== undefined && { topic: input.topic }) }
        },
      )

      scopedAction('delete', 'write',
        'Delete an obsolete or empty L1 topic memory file (memory/<topic>.md); cannot delete core MEMORY.md',
        MEMORY_DELETE_INPUT_SCHEMA, MEMORY_DELETE_OUTPUT_SCHEMA,
        async (key, input, context, check) => ({ ...memoryTarget(key), ...await deleteTopic(key, input, context, check) }),
      )

      ctx.action<Infer<typeof MEMORY_SEARCH_INPUT_SCHEMA>, Infer<typeof MEMORY_SEARCH_OUTPUT_SCHEMA>>({
        id: 'search', exposeToPrompt: false, idempotent: true, readOnly: true,
        description: 'Search memory files with case-insensitive multi-term AND matching (supports optional allProfiles and limit)',
        inputSchema: MEMORY_SEARCH_INPUT_SCHEMA, outputSchema: MEMORY_SEARCH_OUTPUT_SCHEMA,
        async handler(input, context) {
          if (input.allProfiles === true && (input.profileId !== undefined || input.projectId !== undefined || input.scope === 'project')) throw new HelmxError('validation_error', 'allProfiles cannot target a specific Profile or project', 400)
          const maxResults = input.limit ?? 30
          if (input.allProfiles === true) {
            const results: MemorySearchMatch[] = []
            const included = new Set<string>()
            const check = (id: string) => {
              context.assertResourceAccess!(memoryChain(id), 'read')
              access.check(id, 'read')
            }
            let hasMore = false
            for (const profile of (await profiles.list()).slice().sort((a, b) => a.id.localeCompare(b.id))) {
              if (!canAccess(() => check(profile.id))) continue
              const remaining = maxResults - results.length
              const page = await store.searchMemoryPage(profile.id, input.query, { limit: Math.max(1, remaining) })
              if (!page.results.length) continue
              included.add(profile.id)
              if (remaining > 0) for (const item of page.results) results.push({ ...item, profileId: profile.id })
              if (page.hasMore || remaining <= 0) { hasMore = true; break }
            }
            for (const id of included) check(id)
            return { query: input.query.trim(), results, hasMore }
          }
          const { key, check } = await resolveAndRequire(input, context, 'read')
          const page = await store.searchMemoryPage(key, input.query, { limit: maxResults })
          check()
          return { ...memoryTarget(key), query: input.query.trim(), results: page.results, hasMore: page.hasMore }
        },
      })

      scopedAction('configure', 'manage',
        'Enable or disable long-term memory for a Profile or project (disabling suppresses injection/writes while keeping files on disk; optionally replaces MEMORY.md atomically)',
        MEMORY_CONFIGURE_INPUT_SCHEMA, MEMORY_CONFIGURE_OUTPUT_SCHEMA,
        async (key, input, context, check) => {
          if (input.text === undefined) assertDestination(key, input, context, 'manage')
          else await saveMemory(key, { ...input, text: input.text }, context, check, input.enabled ? 'enable' : 'edit')
          if (input.enabled && !isInitialized(key)) {
            await store.ensureMemory(key, 'enable', check)
            check()
            markInitialized(key)
          }
          check()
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
      )

      const loadMemoryForPrompt = async (key: string, check: Guard, write: Guard) => {
        try {
          const rawMemory = await store.getMemory(key)
          check()
          missingNotified.delete(key)
          if (!isInitialized(key) && canAccess(write)) markInitialized(key)
          return { rawMemory, missingAfterInit: false }
        } catch (err) {
          if (!isMemoryNotFoundError(err)) throw err
          check()
          if (!isInitialized(key)) {
            if (!canAccess(write)) return { rawMemory: '', missingAfterInit: false }
            const rawMemory = await store.ensureMemory(key, 'edit', write)
            write()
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

      const sectionsFor = async (conv: { id: number; profileId: string; parentConversationId?: number }, mcp?: ExternalAgentContextMcpInfo, inputs?: ConversationInput[]) => {
        const sections: Array<{ id: string; text: string }> = []
        if (!isMemorySessionEligible(conv)) return { sections, writable: false }
        const membership = visible(() => access.guardConversation(conv.id, 'read'))
        if (!membership) return { sections, writable: false }
        const projectId = visible(() => projects.resolve(conv.id))
        if (inputs?.length) projects.observeInputs(conv.id, inputs, projectId)
        const check = (key: string, tick: ResourceTick) => {
          access.check(key, tick)
          membership()
          if (projectIdOf(key)) assertSameScope(key, projectKey(projects.resolve(conv.id)))
        }
        const keys = [conv.profileId, ...(projectId ? [projectKey(projectId)] : [])]
          .filter(key => visible(() => { check(key, 'read'); return isEnabled(key) }))
        for (const key of keys) {
          const project = !!projectIdOf(key)
          const scope = project ? 'project' : 'profile'
          const add = (kind: string, text: string) => sections.push({
            id: `memory.${project ? 'project.' : ''}${kind}`,
            text: `[${scope} memory: ${project ? projectId : conv.profileId}]\n${text}`,
          })
          const write = () => check(key, 'write')
          const { rawMemory, missingAfterInit } = await loadMemoryForPrompt(key, () => check(key, 'read'), write)
          const readOnly = mcp || !canAccess(write)
          if (missingAfterInit) {
            const hint = readOnly ? `restore ${key}/MEMORY.md` : 'rebuild via update_memory'
            add('assets-missing', `<memory_assets_missing>\n[Warning] Long-term memory asset missing (${key}/MEMORY.md existed but was deleted).\nPlease remind the user to check the memory directory or ${hint}; until then this scope has no core memory.\n</memory_assets_missing>`)
          }
          if (rawMemory.trim()) {
            const suffix = readOnly ? EXTERNAL_MEMORY_TRUNCATION_NOTE : MEMORY_TRUNCATION_NOTE
            const memory = rawMemory.length > MAX_MEMORY_CHARS ? rawMemory.slice(0, MAX_MEMORY_CHARS) + suffix : rawMemory
            add('content', `<memory>\n${memory}\n</memory>`)
          }
          const topics = await store.listTopics(key)
          if (topics.length) {
            const header = mcp ? 'Read an L1 topic body on demand only when the task actually touches that domain:'
              : `Read relevant L1 topics via builtin:memory.get with scope="${scope}" and topic="<slug>" before use:`
            add('topics', formatTopicsXml(header, topics.slice(0, MAX_TOPICS_PER_PROFILE)))
          }
        }
        for (const key of keys) check(key, 'read')
        const writable = keys.some(key => canAccess(() => check(key, 'write')))
        const tools = mcp ? buildExternalMemoryMcpGuideLines(mcp, writable) : []
        if (keys.length && (!mcp || tools.length || sections.length)) {
          const lines = mcp ? [MEMORY_RECALL, ...tools] : [writable ? MEMORY_USAGE_NOTE : MEMORY_RECALL]
          if (!mcp || tools.length) lines.push(PROJECT_USAGE_NOTE)
          sections.unshift({
            id: projectIdOf(keys[0]!) ? 'memory.project.guide' : 'memory.guide',
            text: `<memory_guide>\n${lines.join('\n')}\n</memory_guide>`,
          })
        }
        return { sections, writable }
      }

      ctx.hook.onBeforeTurn(async (turn) => {
        const result = await access.forAgent(turn.conversation.id, () => sectionsFor(turn.conversation, undefined, turn.inputs))
        const { sections, writable } = result
        const tools = writable ? turn.tools : turn.tools.filter(t => t.name !== 'update_memory')
        return { action: 'transform', value: { ...turn, tools, sections: [...turn.sections, ...sections] } }
      })

      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        async buildContext(input): Promise<ExternalAgentContextContribution[]> {
          if (!input.isTopLevel) return []
          const { sections } = await access.forAgent(input.conversation.id, () => sectionsFor(input.conversation, input.mcp))
          return sections.map((sec) => ({ ...sec, scope: 'session_open', priority: 100 }))
        },
      })

      ctx.tool<Infer<typeof UPDATE_MEMORY_INPUT_SCHEMA>>({
        name: 'update_memory',
        description: MEMORY_UPDATE_DESCRIPTION,
        inputSchema: UPDATE_MEMORY_INPUT_SCHEMA,
        presentationMetaSchema: s.object({
          ...TARGET_OUTPUT, target: s.string(), changed: s.boolean(),
          summary: s.object({ en: s.string({ minLength: 1 }), 'zh-CN': s.string({ minLength: 1 }) }),
        }),
        async execute(input, context) {
          const conv = ctx.host.getConversation(context.conversationId)
          if (!isMemorySessionEligible(conv)) {
            throw new HelmxError('memory_session_not_eligible', `Conversation ${conv.id} is a child conversation; calling update_memory is only allowed in top-level conversations`, 403, { conversationId: conv.id, profileId: conv.profileId })
          }
          const { key, check } = await resolveAndRequire({ scope: input.scope ?? 'project' }, context, 'write')
          const id = projectIdOf(key)

          const result = (target: string, fields: { updated: true; length: number; description?: string } | { deleted: boolean }) => {
            check()
            const location = { ...memoryTarget(key), target }
            const changed = 'updated' in fields || fields.deleted
            const path = target === 'MEMORY.md' ? target : `memory/${target}.md`
            const summary = {
              en: `${id ? 'Project' : 'Profile'} · ${path}${changed ? '' : ' · unchanged'}`,
              'zh-CN': `${id ? '项目' : '角色'} · ${path}${changed ? '' : ' · 未变化'}`,
            }
            return { output: JSON.stringify({ ...fields, ...location }), presentationMeta: { ...location, changed, summary } }
          }
          const topic = input.target === 'MEMORY.md' ? undefined : input.target
          if (input.mode === 'delete') {
            if (topic === undefined) throw new HelmxError('validation_error', 'cannot delete core MEMORY.md; pass a topic slug as target to delete a topic', 400)
            if (input.text !== undefined || input.description !== undefined) {
              throw new HelmxError('validation_error', 'text and description must be omitted when mode is delete', 400, { target: topic })
            }
            const deleted = await deleteTopic(key, { scope: input.scope, topic }, context, check)
            return result(deleted.topic, { deleted: deleted.deleted })
          }
          if (typeof input.text !== 'string') throw new HelmxError('validation_error', 'text is required when updating memory', 400)
          const { scope, text, mode, description } = input
          const saved = await saveMemory(key, { scope, topic, text, mode, description }, context, check)
          return result(topic ?? 'MEMORY.md', saved)
        },
      })

      const dreamDoc = ctx.doc<DreamDoc>('dream', { version: 1, config: { enabled: true, hour: 3, timezone: defaultDreamTimezone() }, runs: {} })
      const reportDream = (level: 'error' | 'warning') => (title: string, detail: unknown): void => {
        reportPluginError(ctx.host, { logTag: 'memory-dream', bodyPrefix: '[memory-dream]', title, detail, level })
      }
      const dream = createDreamEngine({
        access, candidates, doc: dreamDoc, store, projects, isMemoryEnabled: isEnabled,
        redact: (t) => ctx.host.redact(t),
        completeText: (i) => ctx.host.completeText(i), listModels: () => ctx.host.listModels(),
        visitConversations: ctx.host.visitConversations, getConversation: ctx.host.getConversation, profiles: ctx.host.profiles,
        getDreamModel: () => { const raw = (ctx.getConfig() as { dreamModel?: unknown }).dreamModel; return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined },
        emitError: reportDream('error'), emitWarning: reportDream('warning'),
      }, options.dream)

      ctx.host.onEvent('profile.changed', (event) => {
        if (event?.type !== 'profile.changed' || event.removed !== true) return
        const id = event.profile?.id
        if (typeof id === 'string' && id) retainProfiles(key => key !== id)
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
      ctx.hook.onTurnSettled(payload => access.forAgent(payload.conversation.id, () => dream.collectFromSettledTurn(payload)))
      ctx.service({
        id: 'memory-dream', reconcile, reconcileAfter: [PROJECTS_PLUGIN_ID], liveTasks: () => dream.liveTasks(), stop: () => dream.stop(),
        async start() {
          await ensureCompanionSkill(ctx, MEMORY_SKILL_ID)
          await reconcileDeletedProfiles()
          await dream.start()
        },
      })

      scopedAction('dream', 'write',
        'Run Dream memory consolidation immediately for a Profile or project to filter settled-turn candidates into L0/L1 memory',
        SELECTOR_INPUT, DREAM_RUN_OUTPUT_SCHEMA,
        async (key, _input, _context, check) => {
          if (!isEnabled(key)) throw disabledError(key, 'dreaming (which writes MEMORY.md)')
          const { profileId: _key, ...result } = await dream.dreamFor(key, 'manual', check)
          return { ...memoryTarget(key), ...result }
        }, { cli: { timeoutMs: 0 } },
      )

      ctx.action<Infer<typeof SELECTOR_INPUT>, Infer<typeof DREAM_STATUS_OUTPUT_SCHEMA>>({
        id: 'dream_status', exposeToPrompt: false, idempotent: true,
        description: 'Inspect global Dream schedule, next run time, active runs, and Profile or project memory, topic, and candidate counts',
        inputSchema: SELECTOR_INPUT, outputSchema: DREAM_STATUS_OUTPUT_SCHEMA,
        async handler(input, context) {
          if (!input.projectId && !input.profileId && !input.scope && context.conversationId === undefined) {
            return dream.status(undefined, id => context.assertResourceAccess!(memoryChain(id), 'read'))
          }
          const { key, check } = await resolveAndRequire(input, context, 'read')
          const projectId = projectIdOf(key)
          const view = projectId ? await dream.projectStatus(projectId) : { ...await dream.status(key), profileId: key }
          check()
          return view
        },
      })

      ctx.action<Infer<typeof DREAM_CONFIGURE_INPUT_SCHEMA>, Infer<typeof DREAM_CONFIG_OUTPUT>>({
        id: 'dream_configure', exposeToPrompt: false,
        description: 'Toggle one project with projectId and enabled, or update global daily Dream consolidation schedule (enabled flag, daily hour 0..23, and IANA timezone)',
        inputSchema: DREAM_CONFIGURE_INPUT_SCHEMA, outputSchema: DREAM_CONFIG_OUTPUT,
        resource: { kind: 'memory', tick: 'manage', resolve: input => input.projectId ? memoryChain(projectKey(input.projectId)) : schedule },
        async handler(input) {
          if (input.projectId === undefined) {
            ctx.host.assertResourceAccess(schedule, 'manage')
            return dream.configure(input)
          }
          access.check(projectKey(input.projectId), 'manage')
          if (input.enabled === undefined || input.hour !== undefined || input.timezone !== undefined) {
            throw new HelmxError('validation_error', 'Project Dream requires enabled and uses the global hour and timezone', 400)
          }
          await projects.configure(input.projectId, { paused: !input.enabled })
          const { config, nextRunAt } = dreamDoc.get()
          const enabled = config.enabled && input.enabled
          return { ...config, enabled, ...(enabled && nextRunAt !== undefined ? { nextRunAt } : {}) }
        },
      })

      ctx.ui.toolView({
        id: 'memory-update', toolNames: ['update_memory'], title: { en: 'Update memory', 'zh-CN': '更新记忆' },
        line: [{ source: 'meta', summary: 'summary' }],
        detailClient: { module: 'MemoryUpdateDetail.tsx', export: 'MemoryUpdateDetail' },
      })
      ctx.ui.slot({ id: 'project-memory-section', target: PROJECT_MEMORY_SLOT, client: { module: 'index.tsx', export: 'ProjectMemorySection' } })
      ctx.ui.slot({ id: 'profile-memory-section', target: PROFILE_DETAIL_SECTION_SLOT, order: 10, client: { module: 'index.tsx', export: 'ProfileMemorySection' } })
    },
  }
}
