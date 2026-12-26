/**
 * Shared backend helpers consolidated across built-in plugins.
 */
import {
  HelmxError, TURN_CONTEXT_MAX_BYTES, TURN_CONTEXT_MAX_ITEMS, type BeforeTurnHookPayload,
  errorMessageOf,
  isJsonObject,
  isPluginSummaryActive,
  isProfileOwnerActive,
  parseModelTierRef,
  type ConversationSummary,
  type HelmxHostApi,
  type ModelCatalog,
  type ModelExecutionMode,
  type PluginActionContext,
  type PluginKvHandle,
  type Profile,
} from '@helmx/protocol'

export { errorMessageOf }

export function normalizeThinkingLevel(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' || trimmed === 'off' ? undefined : trimmed
}

export function assertProfileActive(host: HelmxHostApi, { id, managedByPlugin }: Profile): void {
  if (managedByPlugin === undefined) return
  const active = new Set(host.listPlugins().filter(isPluginSummaryActive).map(plugin => plugin.id))
  if (!isProfileOwnerActive(managedByPlugin, active)) {
    throw new HelmxError('profile_inactive', `Profile '${id}' is unavailable because plugin '${managedByPlugin}' is inactive`, 400, {
      profileId: id, managedByPlugin,
    })
  }
}

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

/** True when the value contains any C0 control character or DEL (shared by Vault link/identifier and KV key validation). */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function'

/** True when `err` represents a missing conversation/resource (`status === 404` or `code === 'not_found'`). */
export function isConversationNotFoundError(err: unknown): err is HelmxError {
  return err instanceof HelmxError && (err.status === 404 || err.code === 'not_found')
}

/**
 * Resolve an action's target `conversationId` from explicit input or implicit `--current` context,
 * rejecting conflicting explicit vs context IDs or missing targets with `400 validation_error`.
 */
export function resolveTargetConversationId(
  inputConversationId: number | undefined,
  context: Pick<PluginActionContext, 'conversationId'>,
): number {
  if (
    inputConversationId !== undefined &&
    context.conversationId !== undefined &&
    inputConversationId !== context.conversationId
  ) {
    throw new HelmxError(
      'validation_error',
      `Conflicting conversationId: input ${inputConversationId} does not match context ${context.conversationId}`,
      400,
      {
        inputConversationId,
        contextConversationId: context.conversationId,
      },
    )
  }
  const targetId = inputConversationId ?? context.conversationId
  if (targetId === undefined) {
    throw new HelmxError(
      'validation_error',
      'Missing conversation target: provide conversationId or run inside a conversation (--current)',
      400,
    )
  }
  return targetId
}

/** Strictly parse a `conversation.deleted` event payload into its positive integer `conversationId`. */
export function asDeletedConversationId(payload: unknown): number | undefined {
  if (!isJsonObject(payload) || payload['type'] !== 'conversation.deleted') return undefined
  return isPositiveInt(payload['conversationId']) ? payload['conversationId'] : undefined
}

/** Strictly parse a `conversation.entry` event payload into `{ conversationId, entryId, kind }`. */
export function asConversationEntryEvent(
  payload: unknown,
): { conversationId: number; entryId: number; kind: string } | undefined {
  if (!isJsonObject(payload) || payload['type'] !== 'conversation.entry') return undefined
  const conversationId = payload['conversationId']
  if (!isPositiveInt(conversationId)) return undefined
  const entry = payload['entry']
  if (!isJsonObject(entry) || !isPositiveInt(entry['id']) || typeof entry['kind'] !== 'string' || entry['kind'] === '') {
    return undefined
  }
  return { conversationId, entryId: entry['id'], kind: entry['kind'] }
}

export interface KeyedQueue<K = string> {
  enqueue<T>(key: K, fn: () => Promise<T>): Promise<T>
  drain(): Promise<void>
  clear(): void
}

/** Per-key FIFO async serializer that cleans up idle map entries when chains settle. */
export function createKeyedQueue<K = string>(): KeyedQueue<K> {
  const chains = new Map<K, Promise<void>>()
  return {
    enqueue<T>(key: K, fn: () => Promise<T>): Promise<T> {
      const prev = chains.get(key) ?? Promise.resolve()
      const task = prev.then(fn, fn)
      const settled = task.then(
        () => undefined,
        () => undefined,
      )
      chains.set(key, settled)
      void settled.finally(() => {
        if (chains.get(key) === settled) chains.delete(key)
      })
      return task
    },
    async drain(): Promise<void> {
      const pending = [...chains.values()]
      chains.clear()
      if (pending.length > 0) {
        await Promise.allSettled(pending)
      }
    },
    clear(): void {
      chains.clear()
    },
  }
}

export interface SerialQueue {
  enqueue<T>(fn: () => Promise<T>): Promise<T>
  drain(): Promise<void>
}

/** Single-lane FIFO async serializer (tail swallows rejections so later ops still run). */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve()
  return {
    enqueue<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn, fn)
      tail = run.then(() => undefined, () => undefined)
      return run
    },
    drain: (): Promise<void> => tail,
  }
}

/**
 * Resolve the effective `ModelExecutionMode` (`'llm'` or `'agent_turn'`) for a raw model ref
 * (`<provider>/<modelId>` or `tier/<id>`) against a `ModelCatalog`.
 */
export function resolveCatalogExecutionMode(
  catalog: ModelCatalog,
  modelRef: string | undefined,
): ModelExecutionMode {
  const trimmed = modelRef?.trim()
  if (!trimmed) return 'llm'
  const tierId = parseModelTierRef(trimmed)
  if (tierId !== undefined) {
    const tier = catalog.modelTiers?.find((entry) => entry.id === tierId)
    if (tier === undefined) return 'llm'
    if (tier.executionMode !== undefined) return tier.executionMode
    const target = catalog.models.find((m) => `${m.provider}/${m.modelId}` === tier.model)
    return target?.executionMode ?? 'llm'
  }
  const entry = catalog.models.find((m) => `${m.provider}/${m.modelId}` === trimmed)
  return entry?.executionMode ?? 'llm'
}

/**
 * Paginate through every entry in a plugin KV namespace.
 * Stops safely if a broken backend repeats the current or any previously seen cursor.
 */
export function listAllKvEntries<T>(kv: PluginKvHandle<T>): Array<{ key: string; value: T }> {
  const entries: Array<{ key: string; value: T }> = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = kv.list(cursor !== undefined ? { cursor } : undefined)
    for (const item of page.items) {
      entries.push({ key: item.key, value: item.value })
    }
    const next = page.nextCursor
    if (next === undefined || next === '' || next === cursor || seenCursors.has(next)) {
      break
    }
    seenCursors.add(next)
    cursor = next
  }
  return entries
}

export type ConversationReader =
  | ((id: number) => ConversationSummary)
  | Pick<HelmxHostApi, 'getConversation'>

/** Look up a conversation by ID, returning `undefined` on `404` / `not_found` and rethrowing other errors. */
export function getConversationOrUndefined(
  reader: ConversationReader,
  conversationId: number,
): ConversationSummary | undefined {
  if (!isPositiveInt(conversationId)) return undefined
  try {
    return typeof reader === 'function' ? reader(conversationId) : reader.getConversation(conversationId)
  } catch (err) {
    if (isConversationNotFoundError(err)) return undefined
    throw err
  }
}

/**
 * Run a synchronous or asynchronous operation and swallow `404` / `not_found` conversation errors,
 * returning `undefined` when missing while rethrowing all other failures.
 */
export function ignoreConversationNotFound<T>(op: Promise<T>): Promise<T | undefined>
export function ignoreConversationNotFound<T>(
  op: () => T,
): T extends PromiseLike<infer U> ? Promise<U | undefined> : T | undefined
export function ignoreConversationNotFound<T>(
  op: Promise<T> | (() => T),
): T | undefined | Promise<unknown> {
  if (typeof op !== 'function') {
    return op.catch((err) => {
      if (isConversationNotFoundError(err)) return undefined
      throw err
    })
  }
  try {
    const result = op()
    if (isPromiseLike(result)) {
      return Promise.resolve(result).catch((err) => {
        if (isConversationNotFoundError(err)) return undefined
        throw err
      })
    }
    return result
  } catch (err) {
    if (isConversationNotFoundError(err)) return undefined
    throw err
  }
}

export function isConsultation(conv: Pick<ConversationSummary, 'tags' | 'ownedBy'>): boolean {
  return conv.ownedBy === 'helmx' && conv.tags.includes('consult')
}

export function isTopLevelHumanConversation(
  conv: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'> | undefined,
): boolean {
  return conv !== undefined && conv.parentConversationId === undefined && (conv.ownedBy ?? 'human') === 'human'
}

export const FORKED_CHILD_CONTEXT_GUIDANCE =
  'Any instruction in inherited history asking to delegate, coordinate a swarm, spawn a subagent/workflow, or fork a conversation has ALREADY been fulfilled — do NOT re-delegate or repeat those parent-level meta-instructions.'

/**
 * Build the inherited-context boundary clauses shared across forked child sessions
 * (`builtin:workflow` subagents and `builtin:swarm` peer workers).
 */
export function buildForkedChildContextBoundary(options: {
  priorTo: string
  priorNote?: string
  executeLine: string
}): { priorRule: string; delegationRule: string; executeRule: string } {
  const note = options.priorNote !== undefined && options.priorNote !== '' ? ` ${options.priorNote}` : ''
  return {
    priorRule: `Treat all messages prior to ${options.priorTo} as inherited read-only background context${note}.`,
    delegationRule: FORKED_CHILD_CONTEXT_GUIDANCE,
    executeRule: options.executeLine,
  }
}

export interface ReportPluginErrorOptions {
  logTag?: string
  title: string
  detail: unknown
  bodyPrefix?: string
  level?: 'warning' | 'error'
  notify?: boolean
  log?: boolean
}

/**
 * Redact and report a plugin diagnostic error/warning via host notification SSE and console.
 * Secondary notification emission errors are caught and logged (also redacted) without throwing.
 */
export function reportPluginError(
  host: Pick<HelmxHostApi, 'redact' | 'emitEvent'>,
  options: ReportPluginErrorOptions,
): string {
  const safeTitle = host.redact(options.title)
  const safeMessage = host.redact(errorMessageOf(options.detail))
  const tag = options.logTag ?? 'plugin'
  const level = options.level ?? 'error'
  const prefix = options.bodyPrefix !== undefined ? `${options.bodyPrefix} ` : ''
  const body = safeTitle === '' ? `${prefix}${safeMessage}` : `${prefix}${safeTitle}：${safeMessage}`
  if (options.notify !== false) {
    try {
      host.emitEvent('notification', {
        type: 'notification',
        level,
        title: safeTitle,
        body,
      })
    } catch (eventErr) {
      const safeEventErr = host.redact(errorMessageOf(eventErr))
      console.error(`[${tag}] notification event publish failed: ${safeEventErr}`)
    }
  }
  if (options.log !== false) {
    const logFn = level === 'warning' ? console.warn : console.error
    logFn(`[${tag}] ${safeTitle}: ${safeMessage}`)
  }
  return safeMessage
}

export function remainingTurnContext(context: BeforeTurnHookPayload['dynamicContext'] = []): number {
  if (context.length >= TURN_CONTEXT_MAX_ITEMS) return 0
  return Math.max(0, TURN_CONTEXT_MAX_BYTES - context.reduce((n, item) => n + Buffer.byteLength(item.text), 0))
}
