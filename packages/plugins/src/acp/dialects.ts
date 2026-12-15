/**
 * Standard ACP launch preparation, model/thinking catalog extraction,
 * official ACP usage settlement (non-double-counted), and `agy` `--log-file` soft-error extraction.
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DEFAULT_NODE_ID, isJsonObject } from '@helmx/protocol'
import {
  ACP_CLIENT_NAME,
  ACP_CLIENT_VERSION,
  ACP_EFFORT_ORDER,
  closestEffort,
  effortOrderIndex,
  extractInlineModelEffort,
  hasEffortModelIds,
  isLockedInlineEffortModel,
  sanitizeModelOptions,
  type AcpAgentConfig,
  type AcpContextOccupancy,
  type AcpEffortLevel,
  type AcpModelOption,
  type AcpUsage,
} from './contracts.js'

export { ACP_EFFORT_ORDER, closestEffort, extractInlineModelEffort, sanitizeModelOptions, type AcpEffortLevel }

export const AGY_SOFT_ERROR_MARKER = '⚠ Agent execution terminated due to error.'

const AGY_RETRY_NOISE_RE = /^\s*⚠ Model produced invalid output\.\s*$/
const AGY_SESSION_LOST_NOTICE_RE =
  /^(?:Agent connection was lost and could not be re-established:\s*Failed to rebuild agent:[\s\S]*|⚠\s*Failed to rebuild agent:[\s\S]*)$/
const AGY_AUTH_SOFT_ERROR_RE =
  /^(?:⚠\s*UNAUTHENTICATED \(code 401\):[^\n]*|API key not valid\.\s*Please pass a valid API key\.)$/
const AGY_EXECUTOR_SOFT_ERROR_RE =
  /^(?:⚠\s*(?:agent executor error|failed to construct executor):[^\n]*|Agent execution error:\s*failed to create Gemini client:[^\n]*)$/
const ACP_SESSION_INVALIDATED_MESSAGE_RE =
  /(?:failed to rebuild agent|session\s+not\s+found|unknown\s+session(?:\s+id)?|session\s+(?:has\s+)?expired|invalid\s+session(?:\s+id)?)/i
const READ_ONLY_SESSION_MODE_RE = /^(plan|read[-_]?only|architect)$/i
const NON_INTERACTIVE_AUTH_PATTERN = /(api[-_]?key|token|bearer|env|secret|gateway)/i
const INTERACTIVE_AUTH_PATTERN = /(chatgpt|chat[-_]?gpt|oauth|browser|web|login|interactive)/i
const TRAILING_EFFORT_LABEL_RE = /\s*\((?:minimal|low|medium|high|xhigh|max)\)\s*$/i
const THINKING_OPTION_IDS = new Set(['thought_level', 'thinking_level', 'reasoning_effort', 'effort'])
const SESSION_LOST_CODES = new Set(['acp_session_lost', 'acp_session_unresumable', 'acp_auth_required'])
const AGY_BASENAMES = new Set(['agy', 'agy.exe', 'agy.cmd', 'antigravity'])

export interface AcpSoftErrorClassification {
  readonly errorCode: 'acp_upstream_error' | 'acp_session_lost' | 'acp_auth_required'
  readonly message: string
  readonly sessionInvalidated: boolean
}

export const isAcpRetryNoiseChunk = (text: string): boolean => AGY_RETRY_NOISE_RE.test(text)

export interface PreparedLaunchSpec {
  command: string
  args: string[]
  env: Record<string, string>
  logFilePath?: string
  cleanupLogFile?: () => void
}

export interface ParsedInitializeInfo {
  agentVersion?: string
  authMethods: Array<{ id: string; name?: string }>
  resumable: boolean
  loadable: boolean
  supportsImages: boolean
  supportsMcpHttp: boolean
  initModels: AcpModelOption[]
}

export interface AcpSessionModeOption {
  id: string
  name?: string
  description?: string
}

export interface AcpConfigOptionsState {
  modelOptionValues?: string[]
  modelConfigOptionId?: string
  thinkingConfigOptionId?: string
  thinkingValues?: string[]
  currentModelId?: string
  currentThinkingValue?: string
}

export interface ParsedSessionCatalog {
  sessionId: string
  models: AcpModelOption[]
  currentModelId?: string
  modelConfigOptionId?: string
  thinkingConfigOptionId?: string
  configOptionsState?: AcpConfigOptionsState
  hasConfigOptions?: boolean
  explicitThinkingModelIds?: string[]
  availableModes?: AcpSessionModeOption[]
  currentModeId?: string
}

export const isReadOnlySessionModeId = (modeId: string): boolean => READ_ONLY_SESSION_MODE_RE.test(modeId.trim())

export const findReadOnlySessionModeId = (modes: readonly AcpSessionModeOption[] | undefined): string | undefined =>
  modes?.find((m) => isReadOnlySessionModeId(m.id))?.id

export function resolveDefaultSessionModeId(
  availableModes: readonly AcpSessionModeOption[] | undefined,
  currentModeId: string | undefined,
): string | undefined {
  if (currentModeId !== undefined && !isReadOnlySessionModeId(currentModeId)) return currentModeId
  return availableModes?.find((m) => !isReadOnlySessionModeId(m.id))?.id ?? currentModeId ?? availableModes?.[0]?.id
}

export interface AcpInitializeOptions {
  readonly enableFormElicitation?: boolean
}

export function buildInitializeParams(opts?: AcpInitializeOptions): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientInfo: { name: ACP_CLIENT_NAME, version: ACP_CLIENT_VERSION },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      ...(opts?.enableFormElicitation === true ? { elicitation: { form: {} } } : {}),
    },
  }
}

export function orderAuthMethodsForHeadless<T extends { id: string; name?: string }>(authMethods: ReadonlyArray<T>): T[] {
  const rank = (m: T): number => {
    const label = `${m.id} ${m.name ?? ''}`
    if (NON_INTERACTIVE_AUTH_PATTERN.test(label)) return 0
    if (INTERACTIVE_AUTH_PATTERN.test(label)) return 2
    return 1
  }
  return [...authMethods].sort((a, b) => rank(a) - rank(b))
}

export const isAgyCommand = (command: string): boolean => AGY_BASENAMES.has(basename(command.trim()).toLowerCase())

export function prepareAcpLaunch(input: {
  command: string
  args: readonly string[]
  env: Record<string, string>
  secretEnv: Record<string, string>
  nodeId: string
  dataDir?: string
  logKey?: string
}): PreparedLaunchSpec {
  const args = [...input.args]
  const env: Record<string, string> = { ...input.env, ...input.secretEnv }
  let logFilePath: string | undefined
  let cleanupLogFile: (() => void) | undefined

  const logIdx = args.findIndex((a) => a === '--log-file' || a.startsWith('--log-file='))
  if (logIdx !== -1) {
    const arg = args[logIdx]!
    logFilePath = arg.startsWith('--log-file=') ? arg.slice('--log-file='.length) : args[logIdx + 1]
  }

  if (isAgyCommand(input.command)) {
    env['AGY_CLI_DISABLE_AUTO_UPDATE'] ??= 'true'
    if (logFilePath === undefined && input.nodeId === DEFAULT_NODE_ID && input.dataDir && input.logKey) {
      const logsDir = join(input.dataDir, 'logs')
      mkdirSync(logsDir, { recursive: true })
      const createdPath = join(logsDir, `${input.logKey.replace(/[^a-zA-Z0-9._-]/g, '_')}.log`)
      logFilePath = createdPath
      args.push('--log-file', createdPath)
      cleanupLogFile = () => {
        try {
          rmSync(createdPath, { force: true })
        } catch {
          // Best-effort log cleanup.
        }
      }
    }
  }

  return {
    command: input.command,
    args,
    env,
    ...(logFilePath !== undefined ? { logFilePath } : {}),
    ...(cleanupLogFile !== undefined ? { cleanupLogFile } : {}),
  }
}

function readTailLogFile(logFilePath: string | undefined, redact: (s: string) => string): string {
  if (!logFilePath) return ''
  try {
    const lines = readFileSync(logFilePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const tail = lines.slice(-20).join('\n')
    return redact(tail.length > 2000 ? tail.slice(tail.length - 2000) : tail)
  } catch {
    return ''
  }
}

/** Classify upstream soft errors arriving inside a nominally successful `end_turn` text reply. */
export function classifyAcpSoftError(
  text: string,
  usage: AcpUsage | undefined,
  logFilePath: string | undefined,
  redact: (s: string) => string,
): AcpSoftErrorClassification | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  if (AGY_SESSION_LOST_NOTICE_RE.test(trimmed)) {
    return { errorCode: 'acp_session_lost', message: redact(trimmed), sessionInvalidated: true }
  }
  if (AGY_AUTH_SOFT_ERROR_RE.test(trimmed)) {
    return { errorCode: 'acp_auth_required', message: redact(trimmed), sessionInvalidated: true }
  }
  if (AGY_EXECUTOR_SOFT_ERROR_RE.test(trimmed)) {
    const sessionInvalidated = ACP_SESSION_INVALIDATED_MESSAGE_RE.test(trimmed)
    return { errorCode: sessionInvalidated ? 'acp_session_lost' : 'acp_upstream_error', message: redact(trimmed), sessionInvalidated }
  }
  if (!text.includes(AGY_SOFT_ERROR_MARKER) || (usage !== undefined && usage.totalTokens > 0)) return undefined

  const redactedTail = readTailLogFile(logFilePath, redact)
  const message = redactedTail !== '' ? `${AGY_SOFT_ERROR_MARKER}\n${redactedTail}` : AGY_SOFT_ERROR_MARKER
  const sessionInvalidated = ACP_SESSION_INVALIDATED_MESSAGE_RE.test(message)
  return { errorCode: sessionInvalidated ? 'acp_session_lost' : 'acp_upstream_error', message, sessionInvalidated }
}

export const extractAgySoftErrorDetail = (
  text: string,
  usage: AcpUsage | undefined,
  logFilePath: string | undefined,
  redact: (s: string) => string,
): string | undefined => classifyAcpSoftError(text, usage, logFilePath, redact)?.message

export function isAcpSessionInvalidatedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown; details?: unknown }
  if (typeof rec.code === 'string' && SESSION_LOST_CODES.has(rec.code)) return true
  if (isJsonObject(rec.details) && rec.details['sessionInvalidated'] === true) return true
  return typeof rec.message === 'string' && ACP_SESSION_INVALIDATED_MESSAGE_RE.test(rec.message)
}

/** Settle official ACP token usage WITHOUT double-counting thoughtTokens (already included in outputTokens). */
export function settleAcpUsage(raw: unknown): AcpUsage | undefined {
  if (!isJsonObject(raw)) return undefined
  const readInt = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const val = raw[k]
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return Math.trunc(val)
    }
    return undefined
  }
  const inputTokens = readInt('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens')
  const outputTokens = readInt('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')
  const cacheReadTokens = readInt('cacheReadTokens', 'cachedReadTokens', 'cache_read_tokens', 'cache_read_input_tokens')
  const cacheWriteTokens = readInt('cacheWriteTokens', 'cachedWriteTokens', 'cache_write_tokens', 'cache_creation_input_tokens')
  const thoughtTokens = readInt('thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens')

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    thoughtTokens === undefined
  ) {
    return undefined
  }
  const safeInput = inputTokens ?? 0
  const safeOutput = outputTokens ?? 0
  const safeCacheRead = cacheReadTokens ?? 0
  const safeCacheWrite = cacheWriteTokens ?? 0
  return {
    inputTokens: safeInput,
    outputTokens: safeOutput,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens: safeCacheRead } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens: safeCacheWrite } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    totalTokens: safeInput + safeCacheRead + safeCacheWrite + safeOutput,
  }
}

export function parseAcpContextOccupancy(raw: unknown): AcpContextOccupancy | undefined {
  if (!isJsonObject(raw)) return undefined
  const nested = isJsonObject(raw['usage']) ? raw['usage'] : undefined
  const readInt = (key: string, min: number): number | undefined => {
    for (const obj of [raw, nested]) {
      const val = obj?.[key]
      if (typeof val === 'number' && Number.isSafeInteger(val) && val >= min) return val
    }
    return undefined
  }
  const used = readInt('used', 0)
  if (used === undefined) return undefined
  const size = readInt('size', 1)
  return size !== undefined ? { used, size } : { used }
}

const asPositiveInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined

function readTrimmed(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return undefined
}

function readTrimmedArray(obj: Record<string, unknown> | undefined, keys: readonly string[]): string[] | undefined {
  if (!obj) return undefined
  for (const k of keys) {
    const raw = obj[k]
    if (Array.isArray(raw)) {
      return raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
    }
  }
  return undefined
}

const CONTEXT_WINDOW_KEYS = ['contextWindow', 'context_window', 'maxContextTokens'] as const
const THINKING_VALUE_KEYS = ['supportedThinkingValues', 'thinkingLevels', 'reasoningEfforts'] as const
const DEFAULT_EFFORT_KEYS = ['defaultEffort', 'defaultThinkingLevel'] as const

function parseRawModelArray(
  rawList: unknown,
  sharedThinking?: { optionId?: string; values?: string[] },
): { models: AcpModelOption[]; explicitThinkingModelIds: Set<string> } {
  const explicitThinkingModelIds = new Set<string>()
  if (!Array.isArray(rawList)) return { models: [], explicitThinkingModelIds }
  const models: AcpModelOption[] = []

  for (const item of rawList) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id === '') continue
      const inline = extractInlineModelEffort(id) !== undefined
      models.push({
        id,
        ...(!inline && sharedThinking?.optionId ? { thinkingOptionId: sharedThinking.optionId } : {}),
        ...(!inline && sharedThinking?.values?.length ? { supportedThinkingValues: [...sharedThinking.values] } : {}),
      })
      continue
    }
    if (!isJsonObject(item)) continue
    const id = readTrimmed(item, ['modelId', 'id', 'value'])
    if (!id) continue
    const inline = extractInlineModelEffort(id) !== undefined
    const meta = isJsonObject(item['_meta']) ? item['_meta'] : undefined
    const displayName = readTrimmed(item, ['name', 'displayName', 'label'])
    let contextWindow: number | undefined
    for (const src of [item, meta]) {
      for (const k of CONTEXT_WINDOW_KEYS) contextWindow ??= asPositiveInt(src?.[k])
    }
    const perModelThinking = readTrimmedArray(item, THINKING_VALUE_KEYS) ?? readTrimmedArray(meta, THINKING_VALUE_KEYS)
    if (!inline && perModelThinking !== undefined) explicitThinkingModelIds.add(id)

    const supportedThinkingValues = inline
      ? undefined
      : perModelThinking !== undefined
        ? perModelThinking.length > 0 ? perModelThinking : undefined
        : sharedThinking?.values
    const hasThinking = Boolean(supportedThinkingValues?.length)
    const thinkingOptionId =
      inline || (perModelThinking !== undefined && perModelThinking.length === 0)
        ? undefined
        : readTrimmed(item, ['thinkingOptionId']) ?? readTrimmed(meta, ['thinkingOptionId']) ?? sharedThinking?.optionId
    const defaultEffort = hasThinking
      ? (readTrimmed(item, DEFAULT_EFFORT_KEYS) ?? readTrimmed(meta, DEFAULT_EFFORT_KEYS))?.toLowerCase()
      : undefined

    models.push({
      id,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
      ...(hasThinking ? { supportedThinkingValues: [...supportedThinkingValues!] } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    })
  }
  return { models: sanitizeModelOptions(models), explicitThinkingModelIds }
}

function flattenConfigSelectOptions(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return []
  const out: unknown[] = []
  for (const item of raw) {
    if (isJsonObject(item) && Array.isArray(item['options'])) out.push(...item['options'])
    else out.push(item)
  }
  return out
}

function extractOptionValues(choices: readonly unknown[]): string[] {
  const vals: string[] = []
  for (const choice of choices) {
    const val = typeof choice === 'string' ? choice.trim() : isJsonObject(choice) ? readTrimmed(choice, ['value', 'modelId', 'id']) : undefined
    if (val) vals.push(val)
  }
  return [...new Set(vals)]
}

/** Extract structured `configOptions` state from a raw array or `{ configOptions: [...] }` payload. */
export function extractConfigOptionsState(raw: unknown): AcpConfigOptionsState | undefined {
  const rawOptions = Array.isArray(raw) ? raw : isJsonObject(raw) && Array.isArray(raw['configOptions']) ? raw['configOptions'] : undefined
  if (!rawOptions) return undefined

  const state: AcpConfigOptionsState = {}
  for (const opt of rawOptions) {
    if (!isJsonObject(opt)) continue
    const id = typeof opt['id'] === 'string' ? opt['id'] : ''
    const category = typeof opt['category'] === 'string' ? opt['category'] : ''
    const vals = extractOptionValues(flattenConfigSelectOptions(opt['options']))
    const cur = readTrimmed(opt, ['currentValue'])

    if (category === 'thought_level' || THINKING_OPTION_IDS.has(id)) {
      state.thinkingConfigOptionId = id || 'thought_level'
      if (vals.length > 0) state.thinkingValues = vals
      if (cur !== undefined) state.currentThinkingValue = cur
    } else if (category === 'model' || id === 'model') {
      state.modelConfigOptionId = id || 'model'
      if (vals.length > 0) state.modelOptionValues = vals
      if (cur !== undefined) state.currentModelId = cur
    }
  }
  return state
}

function parseConfigOptions(rawOptions: unknown) {
  if (!Array.isArray(rawOptions)) {
    return { models: [] as AcpModelOption[], explicitThinkingModelIds: new Set<string>(), hasConfigOptions: false }
  }
  const state = extractConfigOptionsState(rawOptions)
  let rawModelItems: unknown[] = []
  for (const opt of rawOptions) {
    if (isJsonObject(opt) && (opt['category'] === 'model' || opt['id'] === 'model')) {
      rawModelItems = flattenConfigSelectOptions(opt['options'])
    }
  }

  const parsed = parseRawModelArray(rawModelItems, {
    ...(state?.thinkingConfigOptionId ? { optionId: state.thinkingConfigOptionId } : {}),
    ...(state?.thinkingValues ? { values: state.thinkingValues } : {}),
  })
  const curThinking = state?.currentThinkingValue?.trim().toLowerCase()
  const models =
    state?.currentModelId && curThinking
      ? parsed.models.map((m) =>
          m.id === state.currentModelId &&
          !isLockedInlineEffortModel(m) &&
          m.defaultEffort === undefined &&
          m.supportedThinkingValues?.some((v) => v.trim().toLowerCase() === curThinking)
            ? { ...m, defaultEffort: curThinking }
            : m,
        )
      : parsed.models

  return {
    models,
    explicitThinkingModelIds: parsed.explicitThinkingModelIds,
    ...(state !== undefined ? { state } : {}),
    hasConfigOptions: rawOptions.length > 0,
    ...(state?.currentModelId ? { currentModelId: state.currentModelId } : {}),
    ...(state?.modelConfigOptionId ? { modelConfigOptionId: state.modelConfigOptionId } : {}),
    ...(state?.thinkingConfigOptionId ? { thinkingConfigOptionId: state.thinkingConfigOptionId } : {}),
    ...(state?.thinkingValues ? { thinkingValues: state.thinkingValues } : {}),
  }
}

export function parseInitializeResult(raw: unknown): ParsedInitializeInfo {
  const obj = isJsonObject(raw) ? raw : {}
  const agentInfo = isJsonObject(obj['agentInfo']) ? obj['agentInfo'] : undefined
  const agentVersion = readTrimmed(agentInfo, ['version'])
  const authMethods: Array<{ id: string; name?: string }> = []
  if (Array.isArray(obj['authMethods'])) {
    for (const m of obj['authMethods']) {
      const id = isJsonObject(m) ? readTrimmed(m, ['id']) : undefined
      if (id) authMethods.push({ id, ...(typeof (m as Record<string, unknown>)['name'] === 'string' ? { name: (m as Record<string, unknown>)['name'] as string } : {}) })
    }
  }

  const caps = isJsonObject(obj['agentCapabilities']) ? obj['agentCapabilities'] : {}
  const sessionCaps = isJsonObject(caps['sessionCapabilities']) ? caps['sessionCapabilities'] : {}
  const promptCaps = isJsonObject(caps['promptCapabilities']) ? caps['promptCapabilities'] : {}
  const mcpCaps = isJsonObject(caps['mcpCapabilities']) ? caps['mcpCapabilities'] : {}

  const meta = isJsonObject(obj['_meta']) ? obj['_meta'] : undefined
  const modelState = meta && isJsonObject(meta['modelState']) ? meta['modelState'] : undefined
  const sharedThinkingValues = readTrimmedArray(modelState, ['thinkingLevels'])
  const initModels = modelState
    ? parseRawModelArray(modelState['availableModels'] ?? modelState['models'], {
        ...(sharedThinkingValues?.length ? { optionId: 'thought_level', values: sharedThinkingValues } : {}),
      }).models
    : []

  return {
    ...(agentVersion !== undefined ? { agentVersion } : {}),
    authMethods,
    resumable: Boolean(sessionCaps['resume']),
    loadable: Boolean(caps['loadSession'] || sessionCaps['load']),
    supportsImages: Boolean(promptCaps['image']),
    supportsMcpHttp: mcpCaps['http'] === true,
    initModels,
  }
}

function parseSessionModesState(rawModes: unknown): { availableModes?: AcpSessionModeOption[]; currentModeId?: string } {
  if (!isJsonObject(rawModes)) return {}
  const currentModeId = readTrimmed(rawModes, ['currentModeId'])
  const rawList = Array.isArray(rawModes['availableModes'])
    ? rawModes['availableModes']
    : Array.isArray(rawModes['modes'])
      ? rawModes['modes']
      : []
  const seen = new Set<string>()
  const availableModes: AcpSessionModeOption[] = []
  for (const item of rawList) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id && !seen.has(id)) {
        seen.add(id)
        availableModes.push({ id })
      }
      continue
    }
    if (!isJsonObject(item)) continue
    const id = readTrimmed(item, ['id', 'modeId'])
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = readTrimmed(item, ['name'])
    const description = readTrimmed(item, ['description'])
    availableModes.push({ id, ...(name ? { name } : {}), ...(description ? { description } : {}) })
  }
  return {
    ...(availableModes.length > 0 ? { availableModes } : {}),
    ...(currentModeId !== undefined ? { currentModeId } : {}),
  }
}

/** Collapse flat probed effort-suffixed model variants (`>= 2` distinct efforts sharing `baseId`) into one family option. */
export function aggregateEffortModelFamilies(models: readonly AcpModelOption[]): AcpModelOption[] {
  const sanitized = sanitizeModelOptions(models)
  const rawIds = new Set(sanitized.map((m) => m.id))
  const families = new Map<string, Array<{ model: AcpModelOption; effort: string }>>()

  for (const model of sanitized) {
    if (hasEffortModelIds(model)) continue
    const parsed = extractInlineModelEffort(model.id)
    if (!parsed) continue
    const list = families.get(parsed.baseId) ?? []
    list.push({ model, effort: parsed.effort })
    families.set(parsed.baseId, list)
  }

  for (const [baseId, variants] of families) {
    if (variants.length < 2 || new Set(variants.map((v) => v.effort)).size !== variants.length || rawIds.has(baseId)) {
      families.delete(baseId)
    }
  }
  if (families.size === 0) return sanitized

  const out: AcpModelOption[] = []
  const addedFamilies = new Set<string>()
  for (const model of sanitized) {
    const parsed = hasEffortModelIds(model) ? undefined : extractInlineModelEffort(model.id)
    const family = parsed ? families.get(parsed.baseId) : undefined
    if (!family || !parsed) {
      out.push(model)
      continue
    }
    if (addedFamilies.has(parsed.baseId)) continue
    addedFamilies.add(parsed.baseId)

    const sorted = [...family].sort((a, b) => effortOrderIndex(a.effort) - effortOrderIndex(b.effort))
    const supportedThinkingValues = sorted.map((v) => v.effort)
    const effortModelIds = Object.fromEntries(sorted.map((v) => [v.effort, v.model.id]))
    const defaultEffort =
      effortModelIds['high'] !== undefined
        ? 'high'
        : effortModelIds['medium'] !== undefined
          ? 'medium'
          : supportedThinkingValues[supportedThinkingValues.length - 1]!
    const defaultVariant = sorted.find((v) => v.effort === defaultEffort) ?? sorted[0]!
    const rawDisplayName = defaultVariant.model.displayName ?? sorted.find((v) => v.model.displayName !== undefined)?.model.displayName
    const strippedName = rawDisplayName?.replace(TRAILING_EFFORT_LABEL_RE, '').trim()
    const cleanDisplayName = strippedName && strippedName !== defaultVariant.model.id ? strippedName : undefined
    const contextWindow = defaultVariant.model.contextWindow ?? sorted.find((v) => v.model.contextWindow !== undefined)?.model.contextWindow

    out.push({
      id: parsed.baseId,
      ...(cleanDisplayName !== undefined ? { displayName: cleanDisplayName } : {}),
      supportedThinkingValues,
      effortModelIds,
      defaultEffort,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    })
  }
  return sanitizeModelOptions(out)
}

export function parseSessionOpenResult(
  raw: unknown,
  fallbackModels: readonly AcpModelOption[] = [],
): ParsedSessionCatalog {
  const obj = isJsonObject(raw) ? raw : {}
  const sessionId = typeof obj['sessionId'] === 'string' ? obj['sessionId'] : ''
  const fromConfig = parseConfigOptions(obj['configOptions'])
  const modesState = parseSessionModesState(obj['modes'])

  const sharedThinking = {
    ...(fromConfig.thinkingConfigOptionId ? { optionId: fromConfig.thinkingConfigOptionId } : {}),
    ...(fromConfig.thinkingValues ? { values: fromConfig.thinkingValues } : {}),
  }
  const modelsFieldObj = isJsonObject(obj['models']) ? obj['models'] : undefined
  const modelsFieldCurrentId = readTrimmed(modelsFieldObj, ['currentModelId', 'currentModel'])
  const rawModelsSource = modelsFieldObj ? (modelsFieldObj['availableModels'] ?? modelsFieldObj['models']) : Array.isArray(obj['models']) ? obj['models'] : undefined
  const parsedModelsField = parseRawModelArray(rawModelsSource, sharedThinking)

  const explicitThinkingModelIds = new Set<string>(fromConfig.explicitThinkingModelIds)
  let primaryModels: AcpModelOption[]
  if (fromConfig.models.length > 0) {
    const exactLegacyById = new Map<string, AcpModelOption>()
    const suffixedContextBackfill = new Map<string, number>()
    const configModelIds = new Set(fromConfig.models.map((m) => m.id))
    for (const legacy of parsedModelsField.models) {
      if (configModelIds.has(legacy.id)) {
        exactLegacyById.set(legacy.id, legacy)
      } else {
        const inline = extractInlineModelEffort(legacy.id)
        if (inline && configModelIds.has(inline.baseId) && legacy.contextWindow !== undefined && !suffixedContextBackfill.has(inline.baseId)) {
          suffixedContextBackfill.set(inline.baseId, legacy.contextWindow)
        }
      }
    }

    primaryModels = fromConfig.models.map((m) => {
      const exact = exactLegacyById.get(m.id)
      const backfilledWindow = m.contextWindow ?? exact?.contextWindow ?? suffixedContextBackfill.get(m.id)
      const backfilledName = m.displayName ?? exact?.displayName
      const adoptLegacyExplicitThinking =
        exact !== undefined &&
        !isLockedInlineEffortModel(m) &&
        !fromConfig.explicitThinkingModelIds.has(m.id) &&
        parsedModelsField.explicitThinkingModelIds.has(m.id)
      if (adoptLegacyExplicitThinking) explicitThinkingModelIds.add(m.id)

      const next: AcpModelOption = {
        ...m,
        ...(backfilledName !== undefined ? { displayName: backfilledName } : {}),
        ...(backfilledWindow !== undefined ? { contextWindow: backfilledWindow } : {}),
      }
      if (adoptLegacyExplicitThinking) {
        delete next.thinkingOptionId
        delete next.supportedThinkingValues
        delete next.defaultEffort
        if (exact.supportedThinkingValues?.length) {
          next.supportedThinkingValues = [...exact.supportedThinkingValues]
          if (exact.thinkingOptionId !== undefined) next.thinkingOptionId = exact.thinkingOptionId
          if (exact.defaultEffort !== undefined) next.defaultEffort = exact.defaultEffort
        }
      }
      return next
    })
  } else {
    primaryModels = parsedModelsField.models
    for (const id of parsedModelsField.explicitThinkingModelIds) explicitThinkingModelIds.add(id)
  }

  const merged = mergeModelOptions(
    primaryModels,
    fallbackModels,
    fromConfig.thinkingConfigOptionId,
    fromConfig.thinkingValues,
    explicitThinkingModelIds,
  )
  const currentModelId = fromConfig.currentModelId ?? modelsFieldCurrentId

  return {
    sessionId,
    models: aggregateEffortModelFamilies(merged),
    ...(currentModelId ? { currentModelId } : {}),
    ...(fromConfig.modelConfigOptionId ? { modelConfigOptionId: fromConfig.modelConfigOptionId } : {}),
    ...(fromConfig.thinkingConfigOptionId ? { thinkingConfigOptionId: fromConfig.thinkingConfigOptionId } : {}),
    ...(fromConfig.state !== undefined ? { configOptionsState: fromConfig.state } : {}),
    ...(fromConfig.hasConfigOptions ? { hasConfigOptions: true } : {}),
    ...(explicitThinkingModelIds.size > 0 ? { explicitThinkingModelIds: [...explicitThinkingModelIds] } : {}),
    ...(modesState.availableModes !== undefined ? { availableModes: modesState.availableModes } : {}),
    ...(modesState.currentModeId !== undefined ? { currentModeId: modesState.currentModeId } : {}),
  }
}

function mergeModelOptions(
  primary: readonly AcpModelOption[],
  fallback: readonly AcpModelOption[],
  sharedThinkingOptionId?: string,
  sharedThinkingValues?: string[],
  explicitThinkingModelIds?: ReadonlySet<string>,
): AcpModelOption[] {
  const byId = new Map<string, AcpModelOption>()
  const ingest = (list: readonly AcpModelOption[]): void => {
    for (const m of list) {
      const allowShared = !isLockedInlineEffortModel(m) && explicitThinkingModelIds?.has(m.id) !== true
      const existing = byId.get(m.id)
      if (!existing) {
        byId.set(m.id, {
          ...m,
          ...(allowShared && m.thinkingOptionId === undefined && sharedThinkingOptionId ? { thinkingOptionId: sharedThinkingOptionId } : {}),
          ...(allowShared && m.supportedThinkingValues === undefined && sharedThinkingValues?.length
            ? { supportedThinkingValues: [...sharedThinkingValues] }
            : {}),
        })
      } else {
        byId.set(m.id, {
          ...existing,
          ...(existing.displayName === undefined && m.displayName !== undefined ? { displayName: m.displayName } : {}),
          ...(allowShared && existing.thinkingOptionId === undefined && m.thinkingOptionId !== undefined ? { thinkingOptionId: m.thinkingOptionId } : {}),
          ...(allowShared && existing.supportedThinkingValues === undefined && m.supportedThinkingValues !== undefined
            ? { supportedThinkingValues: [...m.supportedThinkingValues] }
            : {}),
          ...(existing.contextWindow === undefined && m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        })
      }
    }
  }
  ingest(primary)
  if (byId.size === 0) ingest(fallback)
  return sanitizeModelOptions([...byId.values()])
}

export function isAgentConfigDirtyForPool(prev: AcpAgentConfig, next: AcpAgentConfig, secretChanged: boolean): boolean {
  if (
    secretChanged ||
    prev.command !== next.command ||
    prev.defaultNodeId !== next.defaultNodeId ||
    prev.approvalMode !== next.approvalMode ||
    prev.enabled !== next.enabled ||
    prev.args.length !== next.args.length ||
    prev.args.some((a, i) => a !== next.args[i])
  ) {
    return true
  }
  const prevKeys = Object.keys(prev.env)
  return prevKeys.length !== Object.keys(next.env).length || prevKeys.some((k) => prev.env[k] !== next.env[k])
}
