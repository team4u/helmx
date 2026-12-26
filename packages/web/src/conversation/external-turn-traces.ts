/** Pure external turn trace discovery and defensive document parsers (zero React/DOM deps). */
import {
  isJsonObject, isPlainObject, omitUndefined,
  MODEL_TIER_PREFIX,
  type ConversationEntry,
  type ExternalTurnSteeredInput,
  type ExternalTurnToolStep,
  type ExternalTurnTrace,
  type HostModelEntry,
  type ModelTierCatalogEntry,
  type ModelTurnTraceSource,
} from '@helmx/protocol/browser'
import { isSafePositiveInt, nonEmptyString, nonNegativeFinite, readPositiveTs } from './timeline-entries.js'

const EMPTY_TRACE_SOURCES: ReadonlyArray<ModelTurnTraceSource> = Object.freeze([])
const nonEmptyTrimmed = (v: unknown) => nonEmptyString(v)?.trim()
const nonNegativeSafeInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)

export function parseExternalTurnSteeredInput(raw: unknown): ExternalTurnSteeredInput | null {
  if (!isJsonObject(raw)) return null
  const entryId = raw['entryId']
  const afterContentIndex = nonNegativeSafeInt(raw['afterContentIndex'])
  return isSafePositiveInt(entryId) && afterContentIndex !== undefined ? { entryId, afterContentIndex } : null
}

export function parseExternalTurnToolStep(raw: unknown): ExternalTurnToolStep | null {
  if (!isJsonObject(raw)) return null
  const callId = nonEmptyTrimmed(raw['callId'])
  const toolName = nonEmptyTrimmed(raw['toolName'])
  const status = raw['status']
  if (callId === undefined || toolName === undefined || (status !== 'running' && status !== 'done' && status !== 'error')) return null
  const resultText = typeof raw['resultText'] === 'string' ? raw['resultText'] : undefined
  const isError = typeof raw['isError'] === 'boolean' ? raw['isError'] : undefined
  const startedAt = readPositiveTs(raw['startedAt'])
  const endedAt = readPositiveTs(raw['endedAt'])
  const durationMs = nonNegativeFinite(raw['durationMs'])
  const afterContentIndex = nonNegativeFinite(raw['afterContentIndex'])
  const presentationMeta = isPlainObject(raw['presentationMeta']) ? (raw['presentationMeta'] as Readonly<Record<string, unknown>>) : undefined
  return {
    callId,
    toolName,
    status,
    ...(raw['input'] !== undefined ? { input: raw['input'] } : {}),
    ...omitUndefined({ resultText, isError, startedAt, endedAt, durationMs, afterContentIndex, presentationMeta }),
  }
}

export function parseExternalTurnTrace(raw: unknown): ExternalTurnTrace | null {
  if (!isJsonObject(raw)) return null
  const turnId = nonEmptyTrimmed(raw['turnId'])
  if (turnId === undefined || !Array.isArray(raw['toolSteps'])) return null
  const toolSteps = raw['toolSteps'].map(parseExternalTurnToolStep).filter((s): s is ExternalTurnToolStep => s !== null)
  const parsedSteers = Array.isArray(raw['steeredInputs'])
    ? raw['steeredInputs'].map(parseExternalTurnSteeredInput).filter((s): s is ExternalTurnSteeredInput => s !== null)
    : []
  const taskId = typeof raw['taskId'] === 'number' && Number.isFinite(raw['taskId']) ? raw['taskId'] : undefined
  const attempt = typeof raw['attempt'] === 'number' && Number.isFinite(raw['attempt']) ? raw['attempt'] : undefined
  const assistantTimestamp = readPositiveTs(raw['assistantTimestamp'])
  return {
    turnId,
    toolSteps,
    ...omitUndefined({ taskId, attempt, assistantTimestamp }),
    ...(parsedSteers.length > 0 ? { steeredInputs: parsedSteers } : {}),
  }
}

export function parseExternalTurnArchiveDoc(raw: unknown): ExternalTurnTrace[] {
  if (!isJsonObject(raw) || !Array.isArray(raw['turns'])) return []
  return raw['turns'].map(parseExternalTurnTrace).filter((t): t is ExternalTurnTrace => t !== null)
}

export function parseExternalTurnLiveDoc(raw: unknown): ExternalTurnTrace | null {
  return isJsonObject(raw) && raw['activeTurn'] != null ? parseExternalTurnTrace(raw['activeTurn']) : null
}

export interface ResolveConversationTurnTraceSourcesInput {
  readonly detailEntries: ReadonlyArray<ConversationEntry>
  readonly modelRefs?: ReadonlyArray<string | undefined>
  readonly defaultModel?: string
  readonly models: ReadonlyArray<HostModelEntry>
  readonly modelTiers?: ReadonlyArray<ModelTierCatalogEntry>
}

export function resolveConversationTurnTraceSources(input: ResolveConversationTurnTraceSourcesInput): ReadonlyArray<ModelTurnTraceSource> {
  const byFullId = new Map<string, ModelTurnTraceSource>()
  const byProvider = new Map<string, ModelTurnTraceSource>()
  for (const model of input.models) {
    if (model.turnTrace === undefined) continue
    byFullId.set(model.id, model.turnTrace)
    if (!byProvider.has(model.provider)) byProvider.set(model.provider, model.turnTrace)
  }
  const byTierRef = new Map<string, ModelTurnTraceSource>()
  for (const tier of input.modelTiers ?? []) {
    const source = tier.turnTrace ?? byFullId.get(tier.model)
    if (source !== undefined) byTierRef.set(`${MODEL_TIER_PREFIX}/${tier.id}`, source)
  }
  if (byFullId.size === 0 && byProvider.size === 0 && byTierRef.size === 0) return EMPTY_TRACE_SOURCES

  const matched = new Map<string, ModelTurnTraceSource>()
  const recordSource = (source: ModelTurnTraceSource | undefined): void => {
    if (source === undefined) return
    const key = `${source.pluginId}\0${source.liveDoc}\0${source.archiveDoc}`
    if (!matched.has(key)) matched.set(key, source)
  }
  const matchRef = (rawRef: string | undefined): void => {
    const ref = nonEmptyTrimmed(rawRef)
    if (ref === undefined) return
    const hit = byTierRef.get(ref) ?? byFullId.get(ref)
    if (hit !== undefined) { recordSource(hit); return }
    const slash = ref.indexOf('/')
    if (slash > 0) recordSource(byProvider.get(ref.slice(0, slash)))
  }

  let hasExplicitRef = false
  for (const ref of input.modelRefs ?? []) {
    if (nonEmptyTrimmed(ref) !== undefined) { hasExplicitRef = true; matchRef(ref) }
  }
  if (!hasExplicitRef) matchRef(input.defaultModel)

  for (const entry of input.detailEntries) {
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    for (const msg of entry.model) {
      if (!isJsonObject(msg)) continue
      const provider = nonEmptyTrimmed(msg['provider'])
      if (provider === undefined) continue
      const model = nonEmptyTrimmed(msg['model'])
      if (model !== undefined) matchRef(`${provider}/${model}`)
      else recordSource(byProvider.get(provider))
    }
  }
  if (matched.size === 0) return EMPTY_TRACE_SOURCES
  return [...matched.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, source]) => source)
}

export function collectSettledExternalTraces(archiveDocValues: ReadonlyArray<unknown>): ReadonlyArray<ExternalTurnTrace> | undefined {
  let merged: ExternalTurnTrace[] | undefined
  for (const value of archiveDocValues) {
    const parsed = parseExternalTurnArchiveDoc(value)
    if (parsed.length === 0) continue
    if (merged === undefined) merged = parsed
    else merged.push(...parsed)
  }
  return merged !== undefined && merged.length > 0 ? merged : undefined
}

export function selectLiveExternalTrace(liveDocValues: ReadonlyArray<unknown>, taskId?: number): ExternalTurnTrace | null {
  let fallback: ExternalTurnTrace | null = null
  for (const value of liveDocValues) {
    const parsed = parseExternalTurnLiveDoc(value)
    if (parsed === null) continue
    if (taskId !== undefined && parsed.taskId === taskId) return parsed
    if (fallback === null) fallback = parsed
  }
  return fallback
}
