/**
 * builtin:memory: autonomous per-Profile hierarchical long-term memory plugin
 * (L0 `MEMORY.md`, L1 `memory/<topic>.md`, `update_memory`, compaction + daily Dream).
 */
import { HelmxError, PROFILE_DETAIL_SECTION_SLOT, type HelmxHostProfilesPort, type PluginActionContext, type PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { getConversationOrUndefined, reportPluginError } from './shared-helpers.js'
import {
  assertTopicId,
  collapseTopicDescription,
  isMemorySessionEligible,
  MEMORY_PLUGIN_ID,
  MAX_MEMORY_CHARS,
  MAX_TOPIC_CHARS,
  MemoryStore,
  type MemorySearchMatch,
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
  extractCompactionSummaryText,
  parseDreamModelOutput,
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
  MAX_CANDIDATE_COMPACTION_CHARS,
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
const MEMORY_USAGE_NOTE =
  `Call \`update_memory\` only for explicit remember/forget or durable corrections (Dream handles normal turns/compactions). Keep MEMORY.md <=${MAX_MEMORY_CHARS} chars; store domain topics via \`target="<slug>"\` (<=8k), read via \`builtin:memory.get\`/\`search\`, skip transient/repo facts.`

const PROFILE_SELECTOR_INPUT = {
  type: 'object',
  properties: { profileId: { type: 'string', minLength: 1 } },
  additionalProperties: false,
} as const

const TOPIC_SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    description: { type: 'string' },
    chars: { type: 'number' },
    updatedAt: { type: 'number' },
  },
  required: ['topic', 'description', 'chars', 'updatedAt'],
  additionalProperties: false,
} as const

const DREAM_CONFIG_OUTPUT = {
  type: 'object',
  properties: { enabled: { type: 'boolean' }, hour: { type: 'number' }, timezone: { type: 'string' }, nextRunAt: { type: 'number' } },
  required: ['enabled', 'hour', 'timezone'],
  additionalProperties: false,
} as const

export function isProfileMemoryEnabled(doc: Pick<MemoryPluginDoc, 'disabledProfiles'> | undefined, profileId: string): boolean {
  return !(doc?.disabledProfiles ?? []).includes(profileId)
}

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

function disabledError(profileId: string, action: string): HelmxError {
  return new HelmxError('memory_disabled_for_profile', `Profile '${profileId}' has long-term memory disabled; ${action} is forbidden`, 403, { profileId })
}

function readMemorySkillAsset() {
  return loadManagedSkillAsset({
    pluginId: MEMORY_PLUGIN_ID,
    skillId: MEMORY_SKILL_ID,
    relativeDir: 'memory/skill',
    missingErrorCode: 'memory_skill_missing',
  })
}

function buildTopicsSectionText(topics: MemoryTopicSummary[]): string {
  const lines = [
    '<memory_topics>',
    'Topic memory files available on demand (call `run_action({ actionId: "builtin:memory.get", input: { topic: "<topic>" } })` to read full details or `run_action({ actionId: "builtin:memory.search", input: { query: "..." } })` to search across memories):',
    ...topics.map((t) => `- \`${t.topic}\`: ${collapseTopicDescription(t.description) || t.topic}`),
    '</memory_topics>',
  ]
  return lines.join('\n')
}

export function createMemoryPlugin(options: { dream?: DreamEngineOptions } = {}): PluginDefinition {
  return {
    id: MEMORY_PLUGIN_ID,
    name: { en: 'Long-term Memory', 'zh-CN': '长期记忆' },
    description: {
      en: 'Autonomous hierarchical long-term memory: manages L0 MEMORY.md, L1 memory/<topic>.md, update_memory tool, and compaction/daily Dream.',
      'zh-CN': '自主分层长期记忆：按 Profile 管理 L0 MEMORY.md、L1 主题记忆、update_memory 工具与压缩/每日 Dream 整理。',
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
        stateDoc.update((c) => {
          if (!c.disabledProfiles.includes(profileId) && !c.initializedProfiles.includes(profileId)) return c
          return {
            ...c,
            disabledProfiles: c.disabledProfiles.filter((id) => id !== profileId),
            initializedProfiles: c.initializedProfiles.filter((id) => id !== profileId),
          }
        })
      }
      const reconcileDeletedProfiles = async (): Promise<void> => {
        const snapshot = stateDoc.get()
        if (snapshot.disabledProfiles.length === 0 && snapshot.initializedProfiles.length === 0 && missingNotified.size === 0) {
          return
        }
        const existingIds = new Set((await profiles.list()).map((p) => p.id))
        for (const id of [...missingNotified]) {
          if (!existingIds.has(id)) missingNotified.delete(id)
        }
        stateDoc.update((c) => {
          const disabledProfiles = c.disabledProfiles.filter((id) => existingIds.has(id))
          const initializedProfiles = c.initializedProfiles.filter((id) => existingIds.has(id))
          if (disabledProfiles.length === c.disabledProfiles.length && initializedProfiles.length === c.initializedProfiles.length) {
            return c
          }
          return { ...c, disabledProfiles, initializedProfiles }
        })
      }
      const resolveAndRequire = async (explicit: string | undefined, context: PluginActionContext): Promise<string> => {
        const profileId = resolveActionProfileId(explicit, context, (id) => ctx.host.getConversation(id))
        await requireProfile(profiles, profileId)
        return profileId
      }

      ctx.action<
        { profileId?: string; topic?: string },
        { profileId: string; enabled: boolean; content: string; initialized: boolean; topics: MemoryTopicSummary[]; topic?: string; description?: string }
      >({
        id: 'get',
        description: 'Read MEMORY.md or topic',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string', minLength: 1 }, topic: { type: 'string', minLength: 1 } },
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            enabled: { type: 'boolean' },
            content: { type: 'string' },
            initialized: { type: 'boolean' },
            topics: { type: 'array', items: TOPIC_SUMMARY_SCHEMA },
            topic: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['profileId', 'enabled', 'content', 'initialized', 'topics'],
          additionalProperties: false,
        },
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          const topics = await store.listTopics(profileId)
          if (input.topic !== undefined) {
            const slug = assertTopicId(input.topic)
            const detail = await store.getTopic(profileId, slug)
            return {
              profileId,
              enabled: isEnabled(profileId),
              content: detail.content,
              initialized: isInitialized(profileId),
              topics,
              topic: detail.topic,
              description: detail.description,
            }
          }
          let content = ''
          try {
            content = await store.getMemory(profileId)
          } catch (err) {
            if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
          }
          return { profileId, enabled: isEnabled(profileId), content, initialized: isInitialized(profileId), topics }
        },
      })

      ctx.action<
        { profileId?: string; topic?: string; description?: string; text: string; mode?: 'append' | 'replace' },
        { profileId: string; updated: boolean; length: number; topic?: string; description?: string }
      >({
        id: 'set',
        description: 'Write MEMORY.md or topic',
        exposeToPrompt: false,
        inputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string', minLength: 1 },
            topic: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            text: { type: 'string' },
            mode: { type: 'string', enum: ['replace', 'append'] },
          },
          required: ['text'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            updated: { type: 'boolean' },
            length: { type: 'number' },
            topic: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['profileId', 'updated', 'length'],
          additionalProperties: false,
        },
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (!isEnabled(profileId)) throw disabledError(profileId, 'writing memory')
          if (input.topic !== undefined) {
            const saved = await store.updateTopic(profileId, input.topic, {
              text: input.text,
              mode: input.mode ?? 'replace',
              description: input.description,
            })
            return {
              profileId,
              updated: true,
              length: saved.chars,
              topic: saved.topic,
              description: saved.description,
            }
          }
          if (input.description !== undefined) {
            throw new HelmxError('validation_error', 'description is only supported when writing a topic (--topic)', 400, {})
          }
          const written = await store.updateMemory(profileId, input.text, input.mode ?? 'replace')
          markInitialized(profileId)
          return { profileId, updated: true, length: written.length }
        },
      })

      ctx.action<{ profileId?: string; topic: string }, { profileId: string; deleted: boolean; topic: string }>({
        id: 'delete',
        description: 'Delete topic memory',
        exposeToPrompt: false,
        inputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string', minLength: 1 }, topic: { type: 'string', minLength: 1 } },
          required: ['topic'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string' }, deleted: { type: 'boolean' }, topic: { type: 'string' } },
          required: ['profileId', 'deleted', 'topic'],
          additionalProperties: false,
        },
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (!isEnabled(profileId)) throw disabledError(profileId, 'deleting topic memory')
          const res = await store.deleteTopic(profileId, input.topic)
          return { profileId, deleted: res.deleted, topic: res.topic }
        },
      })

      ctx.action<{ profileId?: string; query: string }, { profileId: string; query: string; results: MemorySearchMatch[] }>({
        id: 'search',
        description: 'Search memory files',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string', minLength: 1 }, query: { type: 'string', minLength: 1 } },
          required: ['query'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            query: { type: 'string' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string' },
                  description: { type: 'string' },
                  matches: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { line: { type: 'number' }, preview: { type: 'string' } },
                      required: ['line', 'preview'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['target', 'matches'],
                additionalProperties: false,
              },
            },
          },
          required: ['profileId', 'query', 'results'],
          additionalProperties: false,
        },
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          const results = await store.searchMemory(profileId, input.query)
          return { profileId, query: input.query.trim(), results }
        },
      })

      ctx.action<{ profileId?: string; enabled: boolean; text?: string }, { profileId: string; enabled: boolean }>({
        id: 'configure',
        description: 'Toggle memory switch',
        exposeToPrompt: false,
        inputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string', minLength: 1 }, enabled: { type: 'boolean' }, text: { type: 'string' } },
          required: ['enabled'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string' }, enabled: { type: 'boolean' } },
          required: ['profileId', 'enabled'],
          additionalProperties: false,
        },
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

      ctx.hook.onBeforeTurn(async (turn) => {
        const profileId = turn.conversation.profileId
        if (!isEnabled(profileId) || !isMemorySessionEligible(turn.conversation)) {
          if (!turn.tools.some((t) => t.name === 'update_memory')) return { action: 'continue' }
          return { action: 'transform', value: { ...turn, tools: turn.tools.filter((t) => t.name !== 'update_memory') } }
        }
        const sections = [...turn.sections]
        let rawMemory = ''
        try {
          rawMemory = await store.getMemory(profileId)
          missingNotified.delete(profileId)
          if (!isInitialized(profileId)) markInitialized(profileId)
        } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
          if (!isInitialized(profileId)) {
            rawMemory = await store.ensureMemory(profileId)
            markInitialized(profileId)
          } else {
            if (!missingNotified.has(profileId)) {
              await ctx.host.emitEvent('notification', {
                type: 'notification',
                level: 'warning',
                title: `Long-term memory file missing: ${profileId}/MEMORY.md`,
                body: `Profile '${profileId}' MEMORY.md once existed but was deleted externally; this turn proceeds without memory and self-heals after the next update_memory write or file restoration`,
              })
              missingNotified.add(profileId)
            }
            sections.push({
              id: 'memory.assets-missing',
              text: `<memory_assets_missing>\n[Warning] Long-term memory asset missing (${profileId}/MEMORY.md existed but was deleted).\nPlease remind the user to check the profiles directory or rebuild via update_memory; until then you have no long-term memory.\n</memory_assets_missing>`,
            })
          }
        }
        if (rawMemory.trim()) {
          const memory = rawMemory.length > MAX_MEMORY_CHARS ? `${rawMemory.slice(0, MAX_MEMORY_CHARS)}${MEMORY_TRUNCATION_NOTE}` : rawMemory
          sections.push({ id: 'memory.content', text: `<memory>\n${memory}\n</memory>\n${MEMORY_USAGE_NOTE}` })
        } else {
          sections.push({ id: 'memory.guide', text: MEMORY_USAGE_NOTE })
        }
        const topics = await store.listTopics(profileId)
        if (topics.length > 0) {
          sections.push({ id: 'memory.topics', text: buildTopicsSectionText(topics) })
        }
        return { action: 'transform', value: { ...turn, sections } }
      })

      ctx.tool<{ target?: string; mode: 'append' | 'replace' | 'delete'; description?: string; text?: string }>({
        name: 'update_memory',
        description: `Update the current top-level Profile's L0 MEMORY.md (cap ${MAX_MEMORY_CHARS} chars) or an L1 topic memory file (target="<kebab-slug>", cap ${MAX_TOPIC_CHARS} chars; mode="append"|"replace"|"delete").`,
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', minLength: 1 },
            mode: { type: 'string', enum: ['append', 'replace', 'delete'] },
            description: { type: 'string' },
            text: { type: 'string' },
          },
          required: ['mode'],
          additionalProperties: false,
        },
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
          return {
            updated: true,
            profileId: conversation.profileId,
            target: saved.topic,
            description: saved.description,
            length: saved.chars,
          }
        },
      })

      const dreamDoc = ctx.doc<DreamDoc>('dream', {
        version: 1,
        config: { enabled: true, hour: 3, timezone: defaultDreamTimezone() },
        runs: {},
      })
      const emitDreamError = (title: string, detail: unknown): void => {
        reportPluginError(ctx.host, {
          logTag: 'memory-dream',
          bodyPrefix: '[memory-dream]',
          title,
          detail,
        })
      }
      const emitDreamWarning = (title: string, detail: unknown): void => {
        reportPluginError(ctx.host, {
          logTag: 'memory-dream',
          bodyPrefix: '[memory-dream]',
          title,
          detail,
          level: 'warning',
        })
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
          listConversations: (f) => ctx.host.listConversations(f),
          getConversation: (id) => getConversationOrUndefined(ctx.host, id),
          store,
          profiles: { list: async () => ctx.host.profiles.list() },
          isMemoryEnabled: isEnabled,
          emitError: emitDreamError,
          emitWarning: emitDreamWarning,
        },
        options.dream,
      )

      ctx.host.onEvent('profile.changed', (event) => {
        if (
          event &&
          typeof event === 'object' &&
          (event as { type?: unknown }).type === 'profile.changed' &&
          (event as { removed?: unknown }).removed === true
        ) {
          const profileId = (event as { profile?: { id?: unknown } }).profile?.id
          if (typeof profileId === 'string' && profileId !== '') pruneDeletedProfile(profileId)
        }
      })
      ctx.host.onEvent('conversation.entry', (payload) => dream.collectFromCompactionEntry(payload))
      ctx.hook.onTurnSettled((payload) => dream.collectFromSettledTurn(payload))
      ctx.service({
        id: 'memory-dream',
        liveTasks: () => dream.liveTasks(),
        async start() {
          await ctx.host.skills.ensureSkill(readMemorySkillAsset())
          await reconcileDeletedProfiles()
          await dream.start()
        },
        stop: () => dream.stop(),
      })

      ctx.action<{ profileId?: string }, DreamRunSummary>({
        id: 'dream',
        description: 'Run Dream now',
        exposeToPrompt: false,
        cli: { timeoutMs: 0 },
        inputSchema: PROFILE_SELECTOR_INPUT,
        outputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            ran: { type: 'boolean' },
            reason: { type: 'string' },
            applied: { type: 'boolean' },
            conflict: { type: 'boolean' },
            candidateCount: { type: 'number' },
            beforeChars: { type: 'number' },
            afterChars: { type: 'number' },
            sentCount: { type: 'number' },
            consumed: { type: 'number' },
            topicsUpserted: { type: 'number' },
            topicsDeleted: { type: 'number' },
            topicCount: { type: 'number' },
            trigger: { type: 'string' },
          },
          required: ['profileId', 'ran', 'candidateCount'],
          additionalProperties: false,
        },
        async handler(input, context) {
          const profileId = await resolveAndRequire(input.profileId, context)
          if (!isEnabled(profileId)) throw disabledError(profileId, 'dreaming (which writes MEMORY.md)')
          return dream.dreamFor(profileId, 'manual')
        },
      })

      ctx.action<{ profileId?: string }, DreamStatusView & { profileId?: string }>({
        id: 'dream_status',
        description: 'Dream schedule & status',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: PROFILE_SELECTOR_INPUT,
        outputSchema: {
          type: 'object',
          properties: {
            profileId: { type: 'string' },
            config: {
              type: 'object',
              properties: { enabled: { type: 'boolean' }, hour: { type: 'number' }, timezone: { type: 'string' } },
              required: ['enabled', 'hour', 'timezone'],
              additionalProperties: false,
            },
            nextRunAt: { type: 'number' },
            running: { type: 'array', items: { type: 'string' } },
            profiles: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  profileId: { type: 'string' },
                  enabled: { type: 'boolean' },
                  candidateCount: { type: 'number' },
                  memoryChars: { type: ['number', 'null'] },
                  topicCount: { type: 'number' },
                  lastRun: { type: 'object' },
                },
                required: ['profileId', 'enabled', 'candidateCount', 'memoryChars', 'topicCount'],
                additionalProperties: false,
              },
            },
          },
          required: ['config', 'running', 'profiles'],
          additionalProperties: false,
        },
        async handler(input, context) {
          const focus =
            input.profileId !== undefined
              ? input.profileId
              : context.conversationId !== undefined
                ? ctx.host.getConversation(context.conversationId).profileId
                : undefined
          if (focus !== undefined) await requireProfile(profiles, focus)
          const view = await dream.status(focus)
          return focus === undefined ? view : { ...view, profileId: focus }
        },
      })

      ctx.action<{ enabled?: boolean; hour?: number; timezone?: string }, { enabled: boolean; hour: number; timezone: string; nextRunAt?: number }>({
        id: 'dream_configure',
        description: 'Set Dream schedule',
        exposeToPrompt: false,
        inputSchema: {
          type: 'object',
          properties: { enabled: { type: 'boolean' }, hour: { type: 'integer', minimum: 0, maximum: 23 }, timezone: { type: 'string', minLength: 1 } },
          additionalProperties: false,
        },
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
