/** builtin:title: silent first-turn conversation titling + `/title` on-demand refresh command. */
import { s, HelmxError, parseModelTierRef, type ModelCatalog, type PluginDefinition } from '@helmx/protocol'
import {
  asDeletedConversationId, errorMessageOf, getConversationOrUndefined, resolveCatalogExecutionMode, resolveTargetConversationId,
} from './shared-helpers.js'
import {
  TITLE_ACTION_GENERATE, TITLE_COMMAND_ID, TITLE_COMMAND_SLASH, TITLE_GENERATE_INPUT_SCHEMA, TITLE_GENERATE_OUTPUT_SCHEMA,
  TITLE_PLUGIN_ID, type TitleGenerateInput, type TitleGenerateResult, type TitlePluginConfig, type TitlePluginOptions,
} from './title/contracts.js'
import {
  TITLE_DEFAULT_TIMEOUT_MS, TITLE_MAX_TOKENS, TITLE_SYSTEM_PROMPT,
  buildTitleUserPrompt, extractTitleTranscript, isAutoTitleCandidate, parseGeneratedTitle,
} from './title/generator.js'

export {
  TITLE_ACTION_GENERATE, TITLE_COMMAND_ID, TITLE_COMMAND_SLASH, TITLE_PLUGIN_ID,
  type TitleGenerateResult, type TitlePluginConfig, type TitlePluginOptions,
} from './title/contracts.js'
export * from './title/generator.js'

interface AutoWriteGuard {
  expectedTitle: string; firstTurnHumanCount: number; settledCompletionSeq: number; settledLastEntryId: number | undefined
}
interface TrackedTask<T> { controller: AbortController; promise: Promise<T> }

function isAvailableLlmModel(catalog: ModelCatalog, modelRef: string | undefined): string | undefined {
  const trimmed = modelRef?.trim()
  if (!trimmed) return undefined
  const tierId = parseModelTierRef(trimmed)
  const concreteRef = tierId !== undefined ? catalog.modelTiers?.find((e) => e.id === tierId)?.model : trimmed
  if (!concreteRef) return undefined
  const entry = catalog.models.find((m) => `${m.provider}/${m.modelId}` === concreteRef)
  return entry && entry.available === true && entry.disabled !== true && entry.executionMode !== 'agent_turn'
    ? `${entry.provider}/${entry.modelId}`
    : undefined
}

function findFallbackAvailableLlmModel(catalog: ModelCatalog): string | undefined {
  const preferred = isAvailableLlmModel(catalog, catalog.defaultCompactionModel) ?? isAvailableLlmModel(catalog, catalog.defaultModel)
  if (preferred !== undefined) return preferred
  const first = catalog.models.find((m) => m.available === true && m.disabled !== true && m.executionMode !== 'agent_turn')
  return first ? `${first.provider}/${first.modelId}` : undefined
}

const titleAbortedError = (conversationId: number): HelmxError =>
  new HelmxError('title_aborted', `Title generation for conversation ${conversationId} was aborted before completing`, 409, { conversationId })

async function ignoreUnsupported<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn() } catch (err) {
    if (err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')) return undefined
    throw err
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, makeError: () => HelmxError): Promise<T> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(makeError())
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  aborted.catch(() => undefined)
  try { return await Promise.race([promise, aborted]) } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export function createTitlePlugin(options: TitlePluginOptions = {}): PluginDefinition {
  const modelTimeoutMs = options.modelTimeoutMs ?? TITLE_DEFAULT_TIMEOUT_MS
  return {
    id: TITLE_PLUGIN_ID,
    name: { en: 'Conversation Title', 'zh-CN': '会话标题' },
    description: {
      en: 'Silently summarizes a clear title after the first turn and provides the /title command to refresh it on demand.',
      'zh-CN': '首轮对话结束后后台静默整理清晰标题，并提供 /title 命令随时按当前内容重新整理。',
    },
    icon: 'edit-3',
    version: '0.1.0',
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        autoTitle: s.optional(s.boolean({
          default: true,
          'x-helmx': {
            title: { en: 'Auto-title first turn', 'zh-CN': '首轮静默自动命名' },
            description: {
              en: 'Silently summarize a concise title after the first completed human turn when no custom title was set.',
              'zh-CN': '在人类顶层会话首轮完成后，若未自定义标题，则后台静默整理简洁标题。',
            },
          },
        })),
        model: s.optional(s.string({
          format: 'model',
          default: '',
          'x-helmx': {
            title: { en: 'Title model', 'zh-CN': '标题整理模型' },
            description: {
              en: 'Optional model or tier (e.g. tier/fast) used for title generation; leave empty to follow the conversation model.',
              'zh-CN': '标题整理使用的模型或档位（如 tier/fast）；留空则沿用会话当前生效模型。',
            },
          },
        })),
      }))

      let stopping = false
      const autoTasks = new Map<number, TrackedTask<void>>()
      const manualTasks = new Map<number, TrackedTask<TitleGenerateResult>>()
      const cfg = () => ctx.getConfig() as TitlePluginConfig

      const resolveCompleteModel = async (
        conversationId: number, mode: 'auto' | 'manual', controller: AbortController,
      ): Promise<{ ok: true; model?: string } | { ok: false }> => {
        const rawModel = cfg().model
        const configuredModel = typeof rawModel === 'string' && rawModel.trim() !== '' ? rawModel.trim() : undefined
        if (typeof ctx.host.listModels !== 'function') return { ok: true, model: configuredModel }
        const catalog = await ignoreUnsupported(() => ctx.host.listModels!())
        if (stopping || controller.signal.aborted) {
          if (mode === 'auto') return { ok: false }
          throw titleAbortedError(conversationId)
        }
        if (!catalog) return { ok: true, model: configuredModel }

        let targetModelRef = configuredModel
        if (targetModelRef === undefined) {
          const conv = getConversationOrUndefined(ctx.host, conversationId)
          const profileModel =
            !conv?.model?.trim() && conv?.profileId && typeof ctx.host.profiles?.get === 'function'
              ? (await ignoreUnsupported(() => ctx.host.profiles!.get(conv.profileId!)))?.model?.trim()
              : undefined
          targetModelRef = conv?.model?.trim() || profileModel || catalog.defaultModel?.trim() || undefined
        }
        if (!targetModelRef || resolveCatalogExecutionMode(catalog, targetModelRef) !== 'agent_turn') {
          return { ok: true, model: configuredModel }
        }
        if (mode === 'manual') {
          throw new HelmxError(
            'acp_stateless_completion_unsupported',
            `Current conversation model '${targetModelRef}' is an external agent_turn model and cannot perform stateless /title generation; configure a dedicated LLM title model in builtin:title settings`,
            409,
            { conversationId, model: targetModelRef },
          )
        }
        if (configuredModel !== undefined) return { ok: false }
        const fallbackLlm = findFallbackAvailableLlmModel(catalog)
        return fallbackLlm === undefined ? { ok: false } : { ok: true, model: fallbackLlm }
      }

      const runGenerate = async (
        conversationId: number, mode: 'auto' | 'manual', controller: AbortController, autoGuard?: AutoWriteGuard,
      ): Promise<TitleGenerateResult | undefined> => {
        const isStopped = (): boolean => {
          if (!stopping && !controller.signal.aborted) return false
          if (mode === 'manual') throw titleAbortedError(conversationId)
          return true
        }
        if (isStopped()) return undefined

        const detail = await ctx.host.getConversationDetail(conversationId, { limit: 100 })
        if (isStopped()) return undefined
        const transcript = extractTitleTranscript(detail.entries, (text) => ctx.host.redact(text))
        if (transcript.turns.length === 0) {
          if (mode === 'auto') return undefined
          throw new HelmxError('title_empty_conversation', 'Conversation has no content to summarize into a title yet', 400, { conversationId })
        }
        if (mode === 'auto' && autoGuard && transcript.humanInputCount > autoGuard.firstTurnHumanCount) return undefined

        const resolvedModel = await resolveCompleteModel(conversationId, mode, controller)
        if (!resolvedModel.ok) return undefined

        const deadline = setTimeout(() => controller.abort(), modelTimeoutMs)
        deadline.unref?.()
        let raw: string
        try {
          raw = await raceWithAbort(
            ctx.host.completeText({
              conversationId, ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
              systemPrompt: TITLE_SYSTEM_PROMPT, text: buildTitleUserPrompt(transcript.turns),
              maxTokens: TITLE_MAX_TOKENS, signal: controller.signal,
            }),
            controller.signal, () => titleAbortedError(conversationId),
          )
        } finally { clearTimeout(deadline) }
        if (isStopped()) return undefined

        const nextTitle = parseGeneratedTitle(ctx.host.redact(raw))
        if (isStopped()) return undefined

        const latest = mode === 'auto' ? getConversationOrUndefined(ctx.host, conversationId) : ctx.host.getConversation(conversationId)
        if (!latest) return undefined
        if (
          mode === 'auto' && autoGuard &&
          (latest.title !== autoGuard.expectedTitle || latest.pendingAskCount > 0 ||
            latest.status === 'working' || latest.status === 'blocked' ||
            latest.completionSeq !== autoGuard.settledCompletionSeq || latest.lastEntryId !== autoGuard.settledLastEntryId)
        ) {
          return undefined
        }
        if (nextTitle === latest.title) return { conversationId, previousTitle: latest.title, title: latest.title, changed: false }
        await ctx.host.updateConversation(conversationId, { title: nextTitle })
        return { conversationId, previousTitle: latest.title, title: nextTitle, changed: true }
      }

      ctx.service({
        id: 'title-generator',
        liveTasks: () => [
          ...Array.from(autoTasks.keys(), (id) => `title:auto:${id}`),
          ...Array.from(manualTasks.keys(), (id) => `title:manual:${id}`),
        ],
        start: () => { stopping = false },
        async stop() {
          stopping = true
          const tasks = [...autoTasks.values(), ...manualTasks.values()]
          for (const task of tasks) task.controller.abort()
          await Promise.allSettled(tasks.map((t) => t.promise))
        },
      })

      ctx.host.onEvent('conversation.deleted', (payload) => {
        const id = asDeletedConversationId(payload)
        if (id !== undefined) { autoTasks.get(id)?.controller.abort(); manualTasks.get(id)?.controller.abort() }
      })

      ctx.hook.onTurnSettled((payload) => {
        const conversationId = payload.conversation.id
        if (stopping || autoTasks.has(conversationId) || manualTasks.has(conversationId)) return
        const decision = isAutoTitleCandidate(payload, cfg().autoTitle !== false)
        if (!decision.eligible) return
        const controller = new AbortController()
        const guard: AutoWriteGuard = {
          expectedTitle: decision.expectedTitle, firstTurnHumanCount: decision.firstTurnHumanCount,
          settledCompletionSeq: payload.conversation.completionSeq, settledLastEntryId: payload.conversation.lastEntryId,
        }
        let entry!: TrackedTask<void>
        const promise = runGenerate(conversationId, 'auto', controller, guard)
          .then(() => undefined, () => undefined)
          .finally(() => { if (autoTasks.get(conversationId) === entry) autoTasks.delete(conversationId) })
        entry = { controller, promise }
        autoTasks.set(conversationId, entry)
      })

      ctx.action<TitleGenerateInput, TitleGenerateResult>({
        id: TITLE_ACTION_GENERATE,
        description: 'Generate and apply a concise title for a conversation from its current content (--conversation-id or --current)',
        exposeToPrompt: false,
        inputSchema: TITLE_GENERATE_INPUT_SCHEMA,
        outputSchema: TITLE_GENERATE_OUTPUT_SCHEMA,
        handler(input, context) {
          const targetId = resolveTargetConversationId(input.conversationId, context)
          if (stopping) throw new HelmxError('plugin_stopping', 'builtin:title is stopping', 409, { conversationId: targetId })
          autoTasks.get(targetId)?.controller.abort()
          const existing = manualTasks.get(targetId)
          if (existing) return existing.promise

          const controller = new AbortController()
          let detachAbort: (() => void) | undefined
          if (context.signal) {
            const onCallerAbort = () => controller.abort()
            if (context.signal.aborted) controller.abort()
            else {
              context.signal.addEventListener('abort', onCallerAbort, { once: true })
              detachAbort = () => context.signal?.removeEventListener('abort', onCallerAbort)
            }
          }
          let entry!: TrackedTask<TitleGenerateResult>
          const promise = (async () => {
            try {
              const result = await runGenerate(targetId, 'manual', controller)
              if (!result) throw titleAbortedError(targetId)
              return result
            } catch (err) {
              if (err instanceof HelmxError) throw err
              throw new HelmxError('title_generation_failed', ctx.host.redact(errorMessageOf(err)).slice(0, 300), 502, { conversationId: targetId })
            } finally {
              detachAbort?.()
              if (manualTasks.get(targetId) === entry) manualTasks.delete(targetId)
            }
          })()
          entry = { controller, promise }
          manualTasks.set(targetId, entry)
          return promise
        },
      })

      ctx.ui.command({
        id: TITLE_COMMAND_ID,
        title: { en: 'Generate conversation title', 'zh-CN': '整理会话标题' },
        description: { en: 'Summarize the current conversation into a concise title', 'zh-CN': '根据当前对话内容整理合适的会话标题' },
        icon: 'edit-3', slash: TITLE_COMMAND_SLASH, actionId: TITLE_ACTION_GENERATE, input: {}, scope: {},
        keywords: ['title', 'rename', 'name', '标题', '取名', '重命名'],
      })
    },
  }
}
