import { ASSISTANT_TURN_FOOTER_SLOT, HelmxError, isPlainObject, type ConversationSummary, type HelmxHostApi, type ModelThinkingLevel, type PluginDefinition } from '@helmx/protocol'
import { createHash } from 'node:crypto'
import { guardSession } from './context-receipt/session.js'
import { MEMORY_PLUGIN_ID } from './memory/store.js'
import { resolvePluginClientAssets } from './asset-paths.js'
import { getConversationOrUndefined, ignoreConversationNotFound, isTopLevelHumanConversation } from './shared-helpers.js'
import {
  FOLLOW_UP_ACTION_GENERATE, FOLLOW_UP_CONFIG_SCHEMA, FOLLOW_UP_INPUT_SCHEMA, FOLLOW_UP_OUTPUT_SCHEMA, FOLLOW_UP_PLUGIN_ID,
  type FollowUpConfig, type FollowUpInput, type FollowUpResult,
} from './follow-up/contracts.js'
import { buildFollowUpTranscript, FOLLOW_UP_SYSTEM_PROMPT, followUpExcerpt, parseFollowUpSuggestions } from './follow-up/generator.js'

export { FOLLOW_UP_ACTION_GENERATE, FOLLOW_UP_PLUGIN_ID, type FollowUpConfig, type FollowUpInput, type FollowUpResult } from './follow-up/contracts.js'

const CLIENT = { module: 'client.tsx', export: 'FollowUpSuggestions' }
const MAX_IN_FLIGHT = 8
const CACHE_SIZE = 128
const CACHE_TTL_MS = 5 * 60_000
const EMPTY: FollowUpResult = { suggestions: [] }

interface Attempt {
  conversationId: number
  key: string
  modelKey: string
  controller: AbortController
  result: Promise<Outcome>
  done: Promise<void>
  waiters: number
  settled: boolean
}
type Outcome = FollowUpResult | HelmxError | undefined

function matchesAnswer(snapshot: ConversationSummary | undefined, input: FollowUpInput): snapshot is ConversationSummary {
  return snapshot?.id === input.conversationId && isTopLevelHumanConversation(snapshot) && !snapshot.quiet &&
    (snapshot.status === 'done' || snapshot.status === 'idle') && snapshot.pendingAskCount === 0 &&
    snapshot.completionSeq === input.completionSeq && (snapshot.lastEntryId ?? 0) >= input.entryId &&
    snapshot.contextUsage?.compacting !== true
}

async function untilAbort<T>(work: Promise<T>, signal: AbortSignal, reason: () => unknown): Promise<T> {
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(reason())
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([aborted, work]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

async function readFollowUpMemory(host: HelmxHostApi, conversationId: number, signal: AbortSignal) {
  if (!host.listPlugins().some(plugin => plugin.id === MEMORY_PLUGIN_ID && plugin.enabled)) return []
  const scopes = ['project', 'profile'] as const
  return (await Promise.all(scopes.map(async scope => {
    try {
      const value = await host.invokeAction(MEMORY_PLUGIN_ID, 'get', { scope }, { conversationId, signal })
      if (!isPlainObject(value) || value.enabled !== true || typeof value.content !== 'string') return []
      const text = followUpExcerpt(value.content, content => host.redact(content))
      return text ? [{ scope, text }] : []
    } catch (error) {
      if (scope === 'project' && error instanceof HelmxError &&
        (error.code === 'project_not_found' || error.code === 'project_context_unavailable')) return []
      if (!host.listPlugins().some(plugin => plugin.id === MEMORY_PLUGIN_ID && plugin.enabled)) return []
      throw error
    }
  }))).flat()
}

function unwrap(outcome: Outcome): FollowUpResult {
  if (outcome instanceof HelmxError) throw outcome
  return outcome ?? EMPTY
}

export function createFollowUpPlugin(): PluginDefinition {
  return {
    id: FOLLOW_UP_PLUGIN_ID,
    name: { en: 'Reply Predictions', 'zh-CN': '回复预测' },
    description: {
      en: 'Predicts what you might say next using a model you choose.',
      'zh-CN': '根据当前对话和已启用的记忆，预测你接下来可能发送的消息。',
    },
    icon: 'message-circle',
    version: '0.1.0',
    ...resolvePluginClientAssets(FOLLOW_UP_PLUGIN_ID, 'follow-up', 'follow_up_client_missing', 'flat'),
    definePlugin(ctx) {
      ctx.configSchema(FOLLOW_UP_CONFIG_SCHEMA)
      ctx.ui.slot({
        id: 'follow-up-suggestions', target: ASSISTANT_TURN_FOOTER_SLOT, client: CLIENT,
        scope: { ownedBy: 'human', topLevelOnly: true },
      })

      const attempts = new Set<Attempt>()
      const cache = new Map<number, { key: string; modelKey: string; result: FollowUpResult | HelmxError; expiresAt: number }>()
      let stopping = false
      const configuredCompletion = () => {
        const config = ctx.getConfig() as FollowUpConfig
        const model = config.model?.trim()
        if (config.enabled !== true || !model) return undefined
        const thinkingLevel: ModelThinkingLevel | 'default' = config.thinkingLevel ?? 'default'
        return { model, thinkingLevel, modelKey: JSON.stringify([model, thinkingLevel]) }
      }
      const remember = (id: number, key: string, modelKey: string, result: FollowUpResult | HelmxError) => {
        cache.delete(id)
        cache.set(id, { key, modelKey, result, expiresAt: Date.now() + CACHE_TTL_MS })
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
      }

      ctx.host.onEvent('conversation.deleted', ({ conversationId }) => {
        cache.delete(conversationId)
        for (const attempt of attempts) {
          if (attempt.conversationId === conversationId) attempt.controller.abort()
        }
      })
      ctx.host.onEvent('plugin.changed', ({ plugin }) => {
        if (plugin.id !== FOLLOW_UP_PLUGIN_ID) return
        const modelKey = configuredCompletion()?.modelKey
        for (const [id, item] of cache) if (item.modelKey !== modelKey) cache.delete(id)
        for (const attempt of attempts) if (attempt.modelKey !== modelKey) attempt.controller.abort()
      })
      ctx.service({
        id: 'follow-up-generator',
        liveTasks: () => Array.from(attempts, attempt => `follow-up:${attempt.conversationId}`),
        start: () => { stopping = false },
        async stop() {
          stopping = true
          cache.clear()
          for (const attempt of attempts) attempt.controller.abort()
          await Promise.all(Array.from(attempts, attempt => attempt.done))
        },
      })

      ctx.action<FollowUpInput, FollowUpResult>({
        id: FOLLOW_UP_ACTION_GENERATE,
        description: 'Predict up to two messages the user might send after the latest visible reply.',
        exposeToPrompt: false, idempotent: true, readOnly: true,
        inputSchema: FOLLOW_UP_INPUT_SCHEMA, outputSchema: FOLLOW_UP_OUTPUT_SCHEMA,
        async handler(input, { signal: caller }) {
          const { conversationId: id } = input
          const cancelled = () => new HelmxError('aborted', 'Reply prediction request cancelled.', 499)
          if (caller?.aborted) throw cancelled()
          const delegation = ctx.host.captureDelegation()
          const check = guardSession(ctx.host, id, 'read', 'run')
          const completion = configuredCompletion()
          if (stopping || !completion) return EMPTY
          const { model, thinkingLevel, modelKey } = completion
          const snapshot = getConversationOrUndefined(ctx.host, id)
          if (!matchesAnswer(snapshot, input) || ctx.host.isConversationBusy(id)) return EMPTY
          const stampMatches = (live: ConversationSummary | undefined) => matchesAnswer(live, input) &&
            live.stateChangeSeq === snapshot.stateChangeSeq && live.lastEntryId === snapshot.lastEntryId
          const stillCurrent = () => !stopping && configuredCompletion()?.modelKey === modelKey &&
            stampMatches(getConversationOrUndefined(ctx.host, id)) && !ctx.host.isConversationBusy(id)
          const key = JSON.stringify([id, modelKey, input.entryId, input.completionSeq, snapshot.stateChangeSeq, snapshot.lastEntryId, delegation])

          let attempt = Array.from(attempts).find(candidate => candidate.key === key && !candidate.controller.signal.aborted)
          if (!attempt) {
            if (attempts.size >= MAX_IN_FLIGHT) throw new HelmxError('follow_up_busy', 'Reply prediction is at capacity.', 429)
            const controller = new AbortController()
            const signal = controller.signal
            let keyToCache: string | undefined
            const work = ctx.host.withDelegation(delegation, async (): Promise<Outcome> => {
              signal.throwIfAborted()
              const detail = await ignoreConversationNotFound(() => ctx.host.getConversationDetail(id, { view: 'dialogue', turns: 3 }))
              if (signal.aborted || !detail || !stampMatches(detail) || !stillCurrent()) return undefined
              check()
              const redact = (text: string) => ctx.host.redact(text)
              const dialogue = buildFollowUpTranscript(detail, input.entryId, redact)
              if (!dialogue) return undefined
              const preferences = await readFollowUpMemory(ctx.host, id, signal)
              if (signal.aborted || !stillCurrent()) return undefined
              check()
              // A prediction may include memory. Re-read it under this caller before reusing model output.
              const text = JSON.stringify({ dialogue, ...(preferences.length > 0 && { preferences }) })
              const cacheKey = createHash('sha256').update(key).update(text).digest('hex')
              const cached = cache.get(id)
              if (cached?.key === cacheKey && cached.expiresAt > Date.now()) return cached.result
              keyToCache = cacheKey
              const raw = await ctx.host.completeText({ model, thinkingLevel, systemPrompt: FOLLOW_UP_SYSTEM_PROMPT, text, signal })
              if (signal.aborted || !stillCurrent()) return undefined
              check()
              return { suggestions: parseFollowUpSuggestions(raw, redact) }
            })
            const result = untilAbort(work, signal, () => signal.reason).catch((error: unknown): Outcome => {
              if (signal.aborted) return undefined
              if (error instanceof HelmxError && (error.status === 403 || error.code === 'project_membership_conflict' || error.code === 'config_corrupt')) throw error
              return new HelmxError('follow_up_generation_failed', 'The configured model could not generate reply predictions.', 502,
                error instanceof HelmxError ? { cause: error.code } : undefined)
            }).then((outcome) => {
              current.settled = true
              if (signal.aborted || outcome === undefined || !stillCurrent()) return undefined
              check()
              if (keyToCache) remember(id, keyToCache, modelKey, outcome)
              return outcome
            })
            // Retain the live task until the provider actually releases it, even after the caller disconnects.
            const done = Promise.allSettled([work, result]).then(() => { attempts.delete(current) })
            const current: Attempt = { conversationId: id, key, modelKey, controller, waiters: 0, settled: false, result, done }
            attempts.add(current)
            attempt = current
          }

          attempt.waiters++
          try {
            const result = caller ? await untilAbort(attempt.result, caller, cancelled) : await attempt.result
            if (attempt.controller.signal.aborted || !stillCurrent()) return EMPTY
            check()
            return unwrap(result)
          } finally {
            attempt.waiters--
            if (attempt.waiters === 0 && !attempt.settled) attempt.controller.abort()
          }
        },
      })
    },
  }
}
