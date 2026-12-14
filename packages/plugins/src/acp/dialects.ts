/**
 * Standard ACP launch preparation, model/thinking catalog extraction,
 * official ACP usage settlement (non-double-counted), and `agy` `--log-file` soft-error extraction.
 *
 * Compliance guarantees:
 * - Zero binary patching, zero `zed` `clientInfo` spoofing (`{ name: 'helmx', version }`),
 *   zero hidden/undocumented flags, zero private SQLite/CloudCode access, zero `PATH` hijacking.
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

export {
  ACP_EFFORT_ORDER,
  closestEffort,
  extractInlineModelEffort,
  sanitizeModelOptions,
  type AcpEffortLevel,
}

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

export interface AcpSoftErrorClassification {
  readonly errorCode: 'acp_upstream_error' | 'acp_session_lost' | 'acp_auth_required'
  readonly message: string
  readonly sessionInvalidated: boolean
}

/** True for transient upstream empty-reply retry notices (e.g. `agy 1.5+`) that should not pollute assistant text. */
export function isAcpRetryNoiseChunk(text: string): boolean {
  return AGY_RETRY_NOISE_RE.test(text)
}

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
  /** Model IDs whose thinking capability (including explicit empty `[]`) was declared per-model in `session/new`. */
  explicitThinkingModelIds?: string[]
  availableModes?: AcpSessionModeOption[]
  currentModeId?: string
}

const READ_ONLY_SESSION_MODE_RE = /^(plan|read[-_]?only|architect)$/i

export function isReadOnlySessionModeId(modeId: string): boolean {
  return READ_ONLY_SESSION_MODE_RE.test(modeId.trim())
}

export function findReadOnlySessionModeId(
  modes: readonly AcpSessionModeOption[] | undefined,
): string | undefined {
  if (!modes || modes.length === 0) return undefined
  return modes.find((m) => isReadOnlySessionModeId(m.id))?.id
}

export function resolveDefaultSessionModeId(
  availableModes: readonly AcpSessionModeOption[] | undefined,
  currentModeId: string | undefined,
): string | undefined {
  if (currentModeId !== undefined && !isReadOnlySessionModeId(currentModeId)) {
    return currentModeId
  }
  return (
    availableModes?.find((m) => !isReadOnlySessionModeId(m.id))?.id ??
    currentModeId ??
    availableModes?.[0]?.id
  )
}

export interface AcpInitializeOptions {
  /**
   * Opt-in `elicitation.form` advertisement for human interactive sessions only.
   * Disabled for probes and background/headless subagent or workflow sessions so agents do not
   * stall awaiting interactive forms when no human is watching.
   */
  readonly enableFormElicitation?: boolean
}

export function buildInitializeParams(opts?: AcpInitializeOptions): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientInfo: {
      name: ACP_CLIENT_NAME,
      version: ACP_CLIENT_VERSION,
    },
    clientCapabilities: {
      fs: {
        readTextFile: false,
        writeTextFile: false,
      },
      terminal: false,
      ...(opts?.enableFormElicitation === true ? { elicitation: { form: {} } } : {}),
    },
  }
}

const NON_INTERACTIVE_AUTH_PATTERN = /(api[-_]?key|token|bearer|env|secret|gateway)/i
const INTERACTIVE_AUTH_PATTERN = /(chatgpt|chat[-_]?gpt|oauth|browser|web|login|interactive)/i

/**
 * Prefer non-interactive API-key / token methods ahead of interactive browser OAuth
 * (such as `chatgpt`) when authenticating from a headless Hub or remote node.
 */
export function orderAuthMethodsForHeadless<T extends { id: string; name?: string }>(
  authMethods: ReadonlyArray<T>,
): T[] {
  const rank = (m: T): number => {
    const label = `${m.id} ${m.name ?? ''}`
    if (NON_INTERACTIVE_AUTH_PATTERN.test(label)) return 0
    if (INTERACTIVE_AUTH_PATTERN.test(label)) return 2
    return 1
  }
  return [...authMethods].sort((a, b) => rank(a) - rank(b))
}

export function isAgyCommand(command: string): boolean {
  const base = basename(command.trim()).toLowerCase()
  return base === 'agy' || base === 'agy.exe' || base === 'agy.cmd' || base === 'antigravity'
}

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
  const env: Record<string, string> = {
    ...input.env,
    ...input.secretEnv,
  }

  let logFilePath: string | undefined
  let cleanupLogFile: (() => void) | undefined

  const existingLogFlagIdx = args.findIndex((a) => a === '--log-file' || a.startsWith('--log-file='))
  if (existingLogFlagIdx !== -1) {
    const arg = args[existingLogFlagIdx]!
    if (arg.startsWith('--log-file=')) {
      logFilePath = arg.slice('--log-file='.length)
    } else if (existingLogFlagIdx + 1 < args.length) {
      logFilePath = args[existingLogFlagIdx + 1]
    }
  }

  if (isAgyCommand(input.command)) {
    if (env['AGY_CLI_DISABLE_AUTO_UPDATE'] === undefined) {
      env['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true'
    }
    if (logFilePath === undefined && input.nodeId === DEFAULT_NODE_ID && input.dataDir !== undefined && input.logKey !== undefined) {
      const logsDir = join(input.dataDir, 'logs')
      mkdirSync(logsDir, { recursive: true })
      const safeKey = input.logKey.replace(/[^a-zA-Z0-9._-]/g, '_')
      logFilePath = join(logsDir, `${safeKey}.log`)
      args.push('--log-file', logFilePath)
      const createdPath = logFilePath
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
  if (logFilePath === undefined || logFilePath === '') return ''
  try {
    const raw = readFileSync(logFilePath, 'utf8')
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
    let logTail = lines.slice(-20).join('\n')
    if (logTail.length > 2000) {
      logTail = logTail.slice(logTail.length - 2000)
    }
    return redact(logTail)
  } catch {
    // Log file may not have been created or accessible on remote node.
    return ''
  }
}

/**
 * Classify upstream soft errors that arrive inside a nominally successful `end_turn` text reply
 * (e.g. `agy` 401 auth failures, executor failures, poisoned/lost sessions, or soft termination markers).
 */
export function classifyAcpSoftError(
  text: string,
  usage: AcpUsage | undefined,
  logFilePath: string | undefined,
  redact: (s: string) => string,
): AcpSoftErrorClassification | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined

  if (AGY_SESSION_LOST_NOTICE_RE.test(trimmed)) {
    return {
      errorCode: 'acp_session_lost',
      message: redact(trimmed),
      sessionInvalidated: true,
    }
  }

  if (AGY_AUTH_SOFT_ERROR_RE.test(trimmed)) {
    return {
      errorCode: 'acp_auth_required',
      message: redact(trimmed),
      sessionInvalidated: true,
    }
  }

  if (AGY_EXECUTOR_SOFT_ERROR_RE.test(trimmed)) {
    const invalidated = ACP_SESSION_INVALIDATED_MESSAGE_RE.test(trimmed)
    return {
      errorCode: invalidated ? 'acp_session_lost' : 'acp_upstream_error',
      message: redact(trimmed),
      sessionInvalidated: invalidated,
    }
  }

  const hasMarker = text.includes(AGY_SOFT_ERROR_MARKER)
  if (!hasMarker) return undefined
  const hasValidUsage = usage !== undefined && usage.totalTokens > 0
  if (hasValidUsage) return undefined

  const redactedTail = readTailLogFile(logFilePath, redact)
  const message = redactedTail !== ''
    ? `${AGY_SOFT_ERROR_MARKER}\n${redactedTail}`
    : AGY_SOFT_ERROR_MARKER
  const invalidated = ACP_SESSION_INVALIDATED_MESSAGE_RE.test(message)
  return {
    errorCode: invalidated ? 'acp_session_lost' : 'acp_upstream_error',
    message,
    sessionInvalidated: invalidated,
  }
}

export function extractAgySoftErrorDetail(
  text: string,
  usage: AcpUsage | undefined,
  logFilePath: string | undefined,
  redact: (s: string) => string,
): string | undefined {
  return classifyAcpSoftError(text, usage, logFilePath, redact)?.message
}

/**
 * True when an ACP turn error proves the upstream session or slot credentials are no longer usable
 * and the warm slot + persisted `acpSessionId` binding must be discarded for clean recovery.
 */
export function isAcpSessionInvalidatedError(err: unknown): boolean {
  if (err === null || err === undefined || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown; details?: unknown }
  if (
    rec.code === 'acp_session_lost' ||
    rec.code === 'acp_session_unresumable' ||
    rec.code === 'acp_auth_required'
  ) {
    return true
  }
  if (isJsonObject(rec.details) && rec.details['sessionInvalidated'] === true) {
    return true
  }
  return typeof rec.message === 'string' && ACP_SESSION_INVALIDATED_MESSAGE_RE.test(rec.message)
}

/**
 * Settle official ACP token usage WITHOUT double-counting thoughtTokens.
 * In ACP, `outputTokens` already includes `thoughtTokens`, so:
 * `totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`.
 */
export function settleAcpUsage(raw: unknown): AcpUsage | undefined {
  if (!isJsonObject(raw)) return undefined
  const readInt = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const val = raw[k]
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return Math.trunc(val)
      }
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
  const totalTokens = safeInput + safeCacheRead + safeCacheWrite + safeOutput

  return {
    inputTokens: safeInput,
    outputTokens: safeOutput,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens: safeCacheRead } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens: safeCacheWrite } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    totalTokens,
  }
}

/**
 * Parse rolling ACP context occupancy (`{ used, size? }`) from a `usage_update` payload,
 * checking both top-level fields and nested `raw.usage`.
 * Strictly requires a non-negative safe integer `used` and optional positive safe integer `size`.
 */
export function parseAcpContextOccupancy(raw: unknown): AcpContextOccupancy | undefined {
  if (!isJsonObject(raw)) return undefined
  const nested = isJsonObject(raw['usage']) ? raw['usage'] : undefined
  const readNonNegInt = (obj: Record<string, unknown> | undefined, key: string): number | undefined => {
    if (!obj) return undefined
    const val = obj[key]
    return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : undefined
  }
  const readPosInt = (obj: Record<string, unknown> | undefined, key: string): number | undefined => {
    if (!obj) return undefined
    const val = obj[key]
    return typeof val === 'number' && Number.isSafeInteger(val) && val > 0 ? val : undefined
  }
  const used = readNonNegInt(raw, 'used') ?? readNonNegInt(nested, 'used')
  if (used === undefined) return undefined
  const size = readPosInt(raw, 'size') ?? readPosInt(nested, 'size')
  return size !== undefined ? { used, size } : { used }
}

function asPositiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
}

function readNonEmptyStringField(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim()
    }
  }
  return undefined
}

function readStringArrayField(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string[] | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const raw = obj[key]
    if (Array.isArray(raw)) {
      return raw
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .map((v) => v.trim())
    }
  }
  return undefined
}

function parseRawModelArray(
  rawList: unknown,
  sharedThinking?: { optionId?: string; values?: string[] },
): { models: AcpModelOption[]; explicitThinkingModelIds: Set<string> } {
  const explicitThinkingModelIds = new Set<string>()
  if (!Array.isArray(rawList)) return { models: [], explicitThinkingModelIds }
  const models: AcpModelOption[] = []
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim() !== '') {
      const trimmedId = item.trim()
      const hasInlineEffort = extractInlineModelEffort(trimmedId) !== undefined
      models.push({
        id: trimmedId,
        ...(!hasInlineEffort && sharedThinking?.optionId ? { thinkingOptionId: sharedThinking.optionId } : {}),
        ...(!hasInlineEffort && sharedThinking?.values && sharedThinking.values.length > 0
          ? { supportedThinkingValues: [...sharedThinking.values] }
          : {}),
      })
      continue
    }
    if (!isJsonObject(item)) continue
    const id =
      typeof item['modelId'] === 'string'
        ? item['modelId']
        : typeof item['id'] === 'string'
          ? item['id']
          : typeof item['value'] === 'string'
            ? item['value']
            : ''
    const trimmedId = id.trim()
    if (trimmedId === '') continue
    const hasInlineEffort = extractInlineModelEffort(trimmedId) !== undefined
    const meta = isJsonObject(item['_meta']) ? item['_meta'] : undefined
    const displayName = readNonEmptyStringField(item, ['name', 'displayName', 'label'])
    const contextWindow =
      asPositiveInt(item['contextWindow']) ??
      asPositiveInt(item['context_window']) ??
      asPositiveInt(item['maxContextTokens']) ??
      asPositiveInt(meta?.['contextWindow']) ??
      asPositiveInt(meta?.['context_window']) ??
      asPositiveInt(meta?.['maxContextTokens'])
    const perModelThinking =
      readStringArrayField(item, ['supportedThinkingValues', 'thinkingLevels', 'reasoningEfforts']) ??
      readStringArrayField(meta, ['supportedThinkingValues', 'thinkingLevels', 'reasoningEfforts'])
    if (!hasInlineEffort && perModelThinking !== undefined) {
      explicitThinkingModelIds.add(trimmedId)
    }
    const supportedThinkingValues = hasInlineEffort
      ? undefined
      : perModelThinking !== undefined
        ? (perModelThinking.length > 0 ? perModelThinking : undefined)
        : sharedThinking?.values
    const hasThinking = supportedThinkingValues !== undefined && supportedThinkingValues.length > 0
    const thinkingOptionId =
      hasInlineEffort || (perModelThinking !== undefined && perModelThinking.length === 0)
        ? undefined
        : (readNonEmptyStringField(item, ['thinkingOptionId']) ??
            readNonEmptyStringField(meta, ['thinkingOptionId']) ??
            sharedThinking?.optionId)
    const rawDefaultEffort = hasThinking
      ? (readNonEmptyStringField(item, ['defaultEffort', 'defaultThinkingLevel']) ??
          readNonEmptyStringField(meta, ['defaultEffort', 'defaultThinkingLevel']))
      : undefined
    const defaultEffort = rawDefaultEffort !== undefined ? rawDefaultEffort.toLowerCase() : undefined

    models.push({
      id: trimmedId,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
      ...(hasThinking ? { supportedThinkingValues: [...supportedThinkingValues] } : {}),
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
    if (isJsonObject(item) && Array.isArray(item['options'])) {
      for (const nested of item['options']) out.push(nested)
    } else {
      out.push(item)
    }
  }
  return out
}

function extractOptionValues(choices: readonly unknown[]): string[] {
  const vals: string[] = []
  for (const choice of choices) {
    if (typeof choice === 'string' && choice.trim() !== '') {
      vals.push(choice.trim())
    } else if (isJsonObject(choice)) {
      const rawVal =
        typeof choice['value'] === 'string'
          ? choice['value']
          : typeof choice['modelId'] === 'string'
            ? choice['modelId']
            : typeof choice['id'] === 'string'
              ? choice['id']
              : ''
      if (rawVal.trim() !== '') vals.push(rawVal.trim())
    }
  }
  return [...new Set(vals)]
}

/**
 * Extract structured `configOptions` state from a raw `configOptions` array or from a payload
 * object containing `{ configOptions: [...] }`. Returns `undefined` when no `configOptions`
 * array is present (so callers can distinguish "not provided" from "updated without thought_level").
 */
export function extractConfigOptionsState(raw: unknown): AcpConfigOptionsState | undefined {
  const rawOptions = Array.isArray(raw)
    ? raw
    : isJsonObject(raw) && Array.isArray(raw['configOptions'])
      ? raw['configOptions']
      : undefined
  if (!rawOptions) return undefined

  let modelConfigOptionId: string | undefined
  let modelOptionValues: string[] | undefined
  let currentModelId: string | undefined
  let thinkingConfigOptionId: string | undefined
  let thinkingValues: string[] | undefined
  let currentThinkingValue: string | undefined

  for (const opt of rawOptions) {
    if (!isJsonObject(opt)) continue
    const id = typeof opt['id'] === 'string' ? opt['id'] : ''
    const category = typeof opt['category'] === 'string' ? opt['category'] : ''
    const options = flattenConfigSelectOptions(opt['options'])

    if (
      category === 'thought_level' ||
      id === 'thought_level' ||
      id === 'thinking_level' ||
      id === 'reasoning_effort' ||
      id === 'effort'
    ) {
      thinkingConfigOptionId = id || 'thought_level'
      const vals = extractOptionValues(options)
      if (vals.length > 0) thinkingValues = vals
      if (typeof opt['currentValue'] === 'string' && opt['currentValue'].trim() !== '') {
        currentThinkingValue = opt['currentValue'].trim()
      }
    } else if (category === 'model' || id === 'model') {
      modelConfigOptionId = id || 'model'
      const vals = extractOptionValues(options)
      if (vals.length > 0) modelOptionValues = vals
      if (typeof opt['currentValue'] === 'string' && opt['currentValue'].trim() !== '') {
        currentModelId = opt['currentValue'].trim()
      }
    }
  }

  return {
    ...(modelOptionValues !== undefined ? { modelOptionValues } : {}),
    ...(modelConfigOptionId !== undefined ? { modelConfigOptionId } : {}),
    ...(thinkingConfigOptionId !== undefined ? { thinkingConfigOptionId } : {}),
    ...(thinkingValues !== undefined ? { thinkingValues } : {}),
    ...(currentModelId !== undefined ? { currentModelId } : {}),
    ...(currentThinkingValue !== undefined ? { currentThinkingValue } : {}),
  }
}

function parseConfigOptions(rawOptions: unknown): {
  models: AcpModelOption[]
  explicitThinkingModelIds: Set<string>
  state?: AcpConfigOptionsState
  hasConfigOptions: boolean
  currentModelId?: string
  modelConfigOptionId?: string
  thinkingConfigOptionId?: string
  thinkingValues?: string[]
} {
  if (!Array.isArray(rawOptions)) {
    return { models: [], explicitThinkingModelIds: new Set(), hasConfigOptions: false }
  }

  const state = extractConfigOptionsState(rawOptions)
  let rawModelItems: unknown[] = []

  for (const opt of rawOptions) {
    if (!isJsonObject(opt)) continue
    const id = typeof opt['id'] === 'string' ? opt['id'] : ''
    const category = typeof opt['category'] === 'string' ? opt['category'] : ''
    if (category === 'model' || id === 'model') {
      rawModelItems = flattenConfigSelectOptions(opt['options'])
    }
  }

  const parsed = parseRawModelArray(rawModelItems, {
    ...(state?.thinkingConfigOptionId ? { optionId: state.thinkingConfigOptionId } : {}),
    ...(state?.thinkingValues ? { values: state.thinkingValues } : {}),
  })
  const currentThinkingLower = state?.currentThinkingValue?.trim().toLowerCase()
  const models =
    state?.currentModelId !== undefined && currentThinkingLower !== undefined && currentThinkingLower !== ''
      ? parsed.models.map((m) =>
          m.id === state.currentModelId &&
          !isLockedInlineEffortModel(m) &&
          m.defaultEffort === undefined &&
          m.supportedThinkingValues !== undefined &&
          m.supportedThinkingValues.some((v) => v.trim().toLowerCase() === currentThinkingLower)
            ? { ...m, defaultEffort: currentThinkingLower }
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
  const agentVersion =
    agentInfo && typeof agentInfo['version'] === 'string' && agentInfo['version'].trim() !== ''
      ? agentInfo['version'].trim()
      : undefined

  const authMethods: Array<{ id: string; name?: string }> = []
  if (Array.isArray(obj['authMethods'])) {
    for (const m of obj['authMethods']) {
      if (isJsonObject(m) && typeof m['id'] === 'string' && m['id'].trim() !== '') {
        authMethods.push({
          id: m['id'].trim(),
          ...(typeof m['name'] === 'string' ? { name: m['name'] } : {}),
        })
      }
    }
  }

  const caps = isJsonObject(obj['agentCapabilities']) ? obj['agentCapabilities'] : {}
  const sessionCaps = isJsonObject(caps['sessionCapabilities']) ? caps['sessionCapabilities'] : {}
  const promptCaps = isJsonObject(caps['promptCapabilities']) ? caps['promptCapabilities'] : {}
  const mcpCaps = isJsonObject(caps['mcpCapabilities']) ? caps['mcpCapabilities'] : {}

  const resumable = Boolean(sessionCaps['resume'])
  const loadable = Boolean(caps['loadSession'] || sessionCaps['load'])
  const supportsImages = Boolean(promptCaps['image'])
  const supportsMcpHttp = mcpCaps['http'] === true

  // Grok (and other dialects) may report models in `initialize._meta.modelState`.
  const meta = isJsonObject(obj['_meta']) ? obj['_meta'] : undefined
  const modelState = meta && isJsonObject(meta['modelState']) ? meta['modelState'] : undefined
  const sharedThinkingValues =
    modelState && Array.isArray(modelState['thinkingLevels'])
      ? modelState['thinkingLevels'].filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      : undefined
  const initModels = modelState
    ? parseRawModelArray(modelState['availableModels'] ?? modelState['models'], {
        ...(sharedThinkingValues && sharedThinkingValues.length > 0
          ? { optionId: 'thought_level', values: sharedThinkingValues }
          : {}),
      }).models
    : []

  return {
    ...(agentVersion !== undefined ? { agentVersion } : {}),
    authMethods,
    resumable,
    loadable,
    supportsImages,
    supportsMcpHttp,
    initModels,
  }
}

function parseSessionModesState(rawModes: unknown): {
  availableModes?: AcpSessionModeOption[]
  currentModeId?: string
} {
  if (!isJsonObject(rawModes)) return {}
  const currentModeId =
    typeof rawModes['currentModeId'] === 'string' && rawModes['currentModeId'].trim() !== ''
      ? rawModes['currentModeId'].trim()
      : undefined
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
      if (id !== '' && !seen.has(id)) {
        seen.add(id)
        availableModes.push({ id })
      }
      continue
    }
    if (!isJsonObject(item)) continue
    const rawId =
      typeof item['id'] === 'string'
        ? item['id']
        : typeof item['modeId'] === 'string'
          ? item['modeId']
          : ''
    const id = rawId.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const name =
      typeof item['name'] === 'string' && item['name'].trim() !== '' ? item['name'].trim() : undefined
    const description =
      typeof item['description'] === 'string' && item['description'].trim() !== ''
        ? item['description'].trim()
        : undefined
    availableModes.push({
      id,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
    })
  }
  return {
    ...(availableModes.length > 0 ? { availableModes } : {}),
    ...(currentModeId !== undefined ? { currentModeId } : {}),
  }
}

const TRAILING_EFFORT_LABEL_RE = /\s*\((?:minimal|low|medium|high|xhigh|max)\)\s*$/i

/**
 * Collapse flat probed effort-suffixed model variants (`>= 2` distinct efforts sharing the same
 * `baseId`, with no bare `baseId` already present) into one clean family `AcpModelOption`
 * carrying `effortModelIds`, sorted `supportedThinkingValues`, and `defaultEffort`.
 * Standalone single-variant suffixed models remain untouched as locked single-tier models.
 */
export function aggregateEffortModelFamilies(models: readonly AcpModelOption[]): AcpModelOption[] {
  const sanitized = sanitizeModelOptions(models)
  const rawIds = new Set(sanitized.map((m) => m.id))
  const families = new Map<string, Array<{ model: AcpModelOption; effort: string }>>()

  for (const model of sanitized) {
    if (hasEffortModelIds(model)) continue
    const parsed = extractInlineModelEffort(model.id)
    if (!parsed) continue
    let list = families.get(parsed.baseId)
    if (!list) {
      list = []
      families.set(parsed.baseId, list)
    }
    list.push({ model, effort: parsed.effort })
  }

  for (const [baseId, variants] of families) {
    const distinctEfforts = new Set(variants.map((v) => v.effort))
    if (variants.length < 2 || distinctEfforts.size !== variants.length || rawIds.has(baseId)) {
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
    const effortModelIds: Record<string, string> = {}
    for (const v of sorted) {
      effortModelIds[v.effort] = v.model.id
    }
    const defaultEffort =
      effortModelIds['high'] !== undefined
        ? 'high'
        : effortModelIds['medium'] !== undefined
          ? 'medium'
          : supportedThinkingValues[supportedThinkingValues.length - 1]!
    const defaultVariant = sorted.find((v) => v.effort === defaultEffort) ?? sorted[0]!
    const rawDisplayName =
      defaultVariant.model.displayName ??
      sorted.find((v) => v.model.displayName !== undefined)?.model.displayName
    const strippedName = rawDisplayName?.replace(TRAILING_EFFORT_LABEL_RE, '').trim()
    const cleanDisplayName =
      strippedName && strippedName !== defaultVariant.model.id ? strippedName : undefined
    const contextWindow =
      defaultVariant.model.contextWindow ??
      sorted.find((v) => v.model.contextWindow !== undefined)?.model.contextWindow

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

  let fromModelsField: AcpModelOption[] = []
  let modelsFieldExplicitThinking = new Set<string>()
  let modelsFieldCurrentId: string | undefined
  if (isJsonObject(obj['models'])) {
    const rawCurrent = obj['models']['currentModelId'] ?? obj['models']['currentModel']
    if (typeof rawCurrent === 'string' && rawCurrent.trim() !== '') {
      modelsFieldCurrentId = rawCurrent.trim()
    }
    const parsedModelsField = parseRawModelArray(obj['models']['availableModels'] ?? obj['models']['models'], {
      ...(fromConfig.thinkingConfigOptionId ? { optionId: fromConfig.thinkingConfigOptionId } : {}),
      ...(fromConfig.thinkingValues ? { values: fromConfig.thinkingValues } : {}),
    })
    fromModelsField = parsedModelsField.models
    modelsFieldExplicitThinking = parsedModelsField.explicitThinkingModelIds
  } else if (Array.isArray(obj['models'])) {
    const parsedModelsField = parseRawModelArray(obj['models'], {
      ...(fromConfig.thinkingConfigOptionId ? { optionId: fromConfig.thinkingConfigOptionId } : {}),
      ...(fromConfig.thinkingValues ? { values: fromConfig.thinkingValues } : {}),
    })
    fromModelsField = parsedModelsField.models
    modelsFieldExplicitThinking = parsedModelsField.explicitThinkingModelIds
  }

  const explicitThinkingModelIds = new Set<string>(fromConfig.explicitThinkingModelIds)

  // When `configOptions.model` is present, it is the single canonical ACP v1 model list.
  // Legacy `models.availableModels` is only used to backfill missing metadata (`contextWindow`,
  // `displayName`, or exact-ID explicit per-model thinking metadata) onto matching canonical IDs —
  // never injecting duplicate flat effort-suffixed or legacy-only entries.
  let primaryModels: AcpModelOption[]
  let secondaryModels: AcpModelOption[]
  if (fromConfig.models.length > 0) {
    const exactLegacyById = new Map<string, AcpModelOption>()
    const suffixedContextBackfill = new Map<string, number>()
    const configModelIds = new Set(fromConfig.models.map((m) => m.id))
    for (const legacy of fromModelsField) {
      if (configModelIds.has(legacy.id)) {
        exactLegacyById.set(legacy.id, legacy)
        continue
      }
      const inline = extractInlineModelEffort(legacy.id)
      if (inline !== undefined && configModelIds.has(inline.baseId)) {
        if (legacy.contextWindow !== undefined && !suffixedContextBackfill.has(inline.baseId)) {
          suffixedContextBackfill.set(inline.baseId, legacy.contextWindow)
        }
      }
    }

    primaryModels = fromConfig.models.map((m) => {
      const exact = exactLegacyById.get(m.id)
      const backfilledWindow =
        m.contextWindow ?? exact?.contextWindow ?? suffixedContextBackfill.get(m.id)
      const backfilledName = m.displayName ?? exact?.displayName
      const adoptLegacyExplicitThinking =
        exact !== undefined &&
        !isLockedInlineEffortModel(m) &&
        !fromConfig.explicitThinkingModelIds.has(m.id) &&
        modelsFieldExplicitThinking.has(m.id)
      if (adoptLegacyExplicitThinking) {
        explicitThinkingModelIds.add(m.id)
      }
      const next: AcpModelOption = {
        ...m,
        ...(backfilledName !== undefined ? { displayName: backfilledName } : {}),
        ...(backfilledWindow !== undefined ? { contextWindow: backfilledWindow } : {}),
      }
      if (adoptLegacyExplicitThinking) {
        delete next.thinkingOptionId
        delete next.supportedThinkingValues
        delete next.defaultEffort
        if (exact.supportedThinkingValues !== undefined && exact.supportedThinkingValues.length > 0) {
          next.supportedThinkingValues = [...exact.supportedThinkingValues]
          if (exact.thinkingOptionId !== undefined) next.thinkingOptionId = exact.thinkingOptionId
          if (exact.defaultEffort !== undefined) next.defaultEffort = exact.defaultEffort
        }
      }
      return next
    })
    secondaryModels = []
  } else {
    primaryModels = fromModelsField
    secondaryModels = []
    for (const id of modelsFieldExplicitThinking) explicitThinkingModelIds.add(id)
  }

  const merged = mergeModelOptions(
    primaryModels,
    secondaryModels,
    fallbackModels,
    fromConfig.thinkingConfigOptionId,
    fromConfig.thinkingValues,
    explicitThinkingModelIds,
  )
  const aggregated = aggregateEffortModelFamilies(merged)
  const currentModelId = fromConfig.currentModelId ?? modelsFieldCurrentId

  return {
    sessionId,
    models: aggregated,
    ...(currentModelId ? { currentModelId } : {}),
    ...(fromConfig.modelConfigOptionId ? { modelConfigOptionId: fromConfig.modelConfigOptionId } : {}),
    ...(fromConfig.thinkingConfigOptionId ? { thinkingConfigOptionId: fromConfig.thinkingConfigOptionId } : {}),
    ...(fromConfig.state !== undefined ? { configOptionsState: fromConfig.state } : {}),
    ...(fromConfig.hasConfigOptions ? { hasConfigOptions: true } : {}),
    ...(explicitThinkingModelIds.size > 0
      ? { explicitThinkingModelIds: [...explicitThinkingModelIds] }
      : {}),
    ...(modesState.availableModes !== undefined ? { availableModes: modesState.availableModes } : {}),
    ...(modesState.currentModeId !== undefined ? { currentModeId: modesState.currentModeId } : {}),
  }
}

function mergeModelOptions(
  primary: readonly AcpModelOption[],
  secondary: readonly AcpModelOption[],
  fallback: readonly AcpModelOption[],
  sharedThinkingOptionId?: string,
  sharedThinkingValues?: string[],
  explicitThinkingModelIds?: ReadonlySet<string>,
): AcpModelOption[] {
  const byId = new Map<string, AcpModelOption>()
  const ingest = (list: readonly AcpModelOption[]): void => {
    for (const m of list) {
      const lockedInline = isLockedInlineEffortModel(m)
      const explicitThinking = explicitThinkingModelIds?.has(m.id) === true
      const allowSharedThinking = !lockedInline && !explicitThinking
      const existing = byId.get(m.id)
      if (!existing) {
        byId.set(m.id, {
          ...m,
          ...(allowSharedThinking && m.thinkingOptionId === undefined && sharedThinkingOptionId
            ? { thinkingOptionId: sharedThinkingOptionId }
            : {}),
          ...(allowSharedThinking &&
          m.supportedThinkingValues === undefined &&
          sharedThinkingValues &&
          sharedThinkingValues.length > 0
            ? { supportedThinkingValues: [...sharedThinkingValues] }
            : {}),
        })
      } else {
        byId.set(m.id, {
          ...existing,
          ...(existing.displayName === undefined && m.displayName !== undefined ? { displayName: m.displayName } : {}),
          ...(allowSharedThinking && existing.thinkingOptionId === undefined && m.thinkingOptionId !== undefined
            ? { thinkingOptionId: m.thinkingOptionId }
            : {}),
          ...(allowSharedThinking &&
          existing.supportedThinkingValues === undefined &&
          m.supportedThinkingValues !== undefined
            ? { supportedThinkingValues: [...m.supportedThinkingValues] }
            : {}),
          ...(existing.contextWindow === undefined && m.contextWindow !== undefined
            ? { contextWindow: m.contextWindow }
            : {}),
        })
      }
    }
  }
  ingest(primary)
  ingest(secondary)
  if (byId.size === 0) ingest(fallback)
  return sanitizeModelOptions([...byId.values()])
}

export function isAgentConfigDirtyForPool(prev: AcpAgentConfig, next: AcpAgentConfig, secretChanged: boolean): boolean {
  if (secretChanged) return true
  if (prev.command !== next.command) return true
  if (prev.defaultNodeId !== next.defaultNodeId) return true
  if (prev.approvalMode !== next.approvalMode) return true
  if (prev.enabled !== next.enabled) return true
  if (prev.args.length !== next.args.length || prev.args.some((a, i) => a !== next.args[i])) return true
  const prevKeys = Object.keys(prev.env).sort()
  const nextKeys = Object.keys(next.env).sort()
  if (prevKeys.length !== nextKeys.length) return true
  for (let i = 0; i < prevKeys.length; i += 1) {
    const k = prevKeys[i]!
    if (k !== nextKeys[i] || prev.env[k] !== next.env[k]) return true
  }
  return false
}
