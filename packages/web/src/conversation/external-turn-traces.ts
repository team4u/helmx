/**
 * Pure external turn trace discovery and defensive document parsers (zero React/DOM deps).
 *
 * Resolves which `(pluginId, liveDoc, archiveDoc)` sessionDocs a conversation needs from the
 * generic host model catalog (`ModelTurnTraceSource` on models & tiers) and parses both docs
 * defensively without hardcoding any plugin or provider ID.
 */
import {
  MODEL_TIER_PREFIX,
  type ConversationEntry,
  type ExternalTurnSteeredInput,
  type ExternalTurnToolStep,
  type ExternalTurnTrace,
  type HostModelEntry,
  type ModelTierCatalogEntry,
  type ModelTurnTraceSource,
} from '@helmx/protocol/browser'
import { isPlainRecord, isStringRecord } from './timeline-helpers.js'

const EMPTY_TRACE_SOURCES: ReadonlyArray<ModelTurnTraceSource> = Object.freeze([])

const nonEmptyTrimmed = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined
  const trimmed = v.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const positiveFinite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined

const nonNegativeFinite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

const nonNegativeSafeInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined

/** Defensively parse one `ExternalTurnSteeredInput`; returns `null` when required fields are malformed. */
export function parseExternalTurnSteeredInput(raw: unknown): ExternalTurnSteeredInput | null {
  if (!isStringRecord(raw)) return null
  const entryId = nonEmptyTrimmed(raw['entryId'])
  const afterContentIndex = nonNegativeSafeInt(raw['afterContentIndex'])
  if (entryId === undefined || afterContentIndex === undefined) return null
  return { entryId, afterContentIndex }
}

/** Defensively parse one `ExternalTurnToolStep`; returns `null` when required fields are malformed. */
export function parseExternalTurnToolStep(raw: unknown): ExternalTurnToolStep | null {
  if (!isStringRecord(raw)) return null
  const callId = nonEmptyTrimmed(raw['callId'])
  const toolName = nonEmptyTrimmed(raw['toolName'])
  const status = raw['status']
  if (callId === undefined || toolName === undefined) return null
  if (status !== 'running' && status !== 'done' && status !== 'error') return null

  const resultText = typeof raw['resultText'] === 'string' ? raw['resultText'] : undefined
  const isError = typeof raw['isError'] === 'boolean' ? raw['isError'] : undefined
  const startedAt = positiveFinite(raw['startedAt'])
  const endedAt = positiveFinite(raw['endedAt'])
  const durationMs = nonNegativeFinite(raw['durationMs'])
  const afterContentIndex = nonNegativeFinite(raw['afterContentIndex'])
  const presentationMeta = isPlainRecord(raw['presentationMeta'])
    ? (raw['presentationMeta'] as Readonly<Record<string, unknown>>)
    : undefined

  return {
    callId,
    toolName,
    ...(raw['input'] !== undefined ? { input: raw['input'] } : {}),
    ...(resultText !== undefined ? { resultText } : {}),
    status,
    ...(isError !== undefined ? { isError } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(afterContentIndex !== undefined ? { afterContentIndex } : {}),
    ...(presentationMeta !== undefined ? { presentationMeta } : {}),
  }
}

/** Defensively parse one `ExternalTurnTrace`; malformed tool steps and steered inputs are skipped cleanly. */
export function parseExternalTurnTrace(raw: unknown): ExternalTurnTrace | null {
  if (!isStringRecord(raw)) return null
  const turnId = nonEmptyTrimmed(raw['turnId'])
  if (turnId === undefined || !Array.isArray(raw['toolSteps'])) return null

  const toolSteps: ExternalTurnToolStep[] = []
  for (const item of raw['toolSteps']) {
    const parsed = parseExternalTurnToolStep(item)
    if (parsed !== null) toolSteps.push(parsed)
  }

  let steeredInputs: ExternalTurnSteeredInput[] | undefined
  if (Array.isArray(raw['steeredInputs'])) {
    const parsedSteers: ExternalTurnSteeredInput[] = []
    for (const item of raw['steeredInputs']) {
      const parsed = parseExternalTurnSteeredInput(item)
      if (parsed !== null) parsedSteers.push(parsed)
    }
    if (parsedSteers.length > 0) steeredInputs = parsedSteers
  }

  const taskId = typeof raw['taskId'] === 'number' && Number.isFinite(raw['taskId']) ? raw['taskId'] : undefined
  const attempt = typeof raw['attempt'] === 'number' && Number.isFinite(raw['attempt']) ? raw['attempt'] : undefined
  const assistantTimestamp = positiveFinite(raw['assistantTimestamp'])

  return {
    turnId,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(assistantTimestamp !== undefined ? { assistantTimestamp } : {}),
    toolSteps,
    ...(steeredInputs !== undefined ? { steeredInputs } : {}),
  }
}

/** Defensively parse an `ExternalTurnArchiveDoc` payload (`{ turns?: ExternalTurnTrace[] }`). */
export function parseExternalTurnArchiveDoc(raw: unknown): ExternalTurnTrace[] {
  if (!isStringRecord(raw) || !Array.isArray(raw['turns'])) return []
  const turns: ExternalTurnTrace[] = []
  for (const item of raw['turns']) {
    const parsed = parseExternalTurnTrace(item)
    if (parsed !== null) turns.push(parsed)
  }
  return turns
}

/** Defensively parse an `ExternalTurnLiveDoc` payload (`{ activeTurn?: ExternalTurnTrace | null }`). */
export function parseExternalTurnLiveDoc(raw: unknown): ExternalTurnTrace | null {
  if (!isStringRecord(raw) || raw['activeTurn'] === undefined || raw['activeTurn'] === null) return null
  return parseExternalTurnTrace(raw['activeTurn'])
}

export interface ResolveConversationTurnTraceSourcesInput {
  readonly detailEntries: ReadonlyArray<ConversationEntry>
  readonly modelRefs?: ReadonlyArray<string | undefined>
  readonly defaultModel?: string
  readonly models: ReadonlyArray<HostModelEntry>
  readonly modelTiers?: ReadonlyArray<ModelTierCatalogEntry>
}

/**
 * Resolves the deduplicated, deterministically ordered list of `ModelTurnTraceSource`s required
 * for a conversation based on models referenced in persisted `detailEntries` plus the conversation's
 * current `model` / `effectiveModel` (including `tier/<id>` references).
 */
export function resolveConversationTurnTraceSources(
  input: ResolveConversationTurnTraceSourcesInput,
): ReadonlyArray<ModelTurnTraceSource> {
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

  if (byFullId.size === 0 && byProvider.size === 0 && byTierRef.size === 0) {
    return EMPTY_TRACE_SOURCES
  }

  const matched = new Map<string, ModelTurnTraceSource>()
  const recordSource = (source: ModelTurnTraceSource | undefined): void => {
    if (source === undefined) return
    const key = `${source.pluginId}\0${source.liveDoc}\0${source.archiveDoc}`
    if (!matched.has(key)) matched.set(key, source)
  }
  const matchRef = (rawRef: string | undefined): void => {
    const ref = nonEmptyTrimmed(rawRef)
    if (ref === undefined) return
    const tierHit = byTierRef.get(ref)
    if (tierHit !== undefined) {
      recordSource(tierHit)
      return
    }
    const fullHit = byFullId.get(ref)
    if (fullHit !== undefined) {
      recordSource(fullHit)
      return
    }
    const slash = ref.indexOf('/')
    if (slash > 0) {
      recordSource(byProvider.get(ref.slice(0, slash)))
    }
  }

  let hasExplicitRef = false
  for (const ref of input.modelRefs ?? []) {
    if (nonEmptyTrimmed(ref) !== undefined) {
      hasExplicitRef = true
      matchRef(ref)
    }
  }
  if (!hasExplicitRef) {
    matchRef(input.defaultModel)
  }

  for (const entry of input.detailEntries) {
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    for (const msg of entry.model) {
      if (!isStringRecord(msg)) continue
      const provider = nonEmptyTrimmed(msg['provider'])
      if (provider === undefined) continue
      const model = nonEmptyTrimmed(msg['model'])
      if (model !== undefined) matchRef(`${provider}/${model}`)
      else recordSource(byProvider.get(provider))
    }
  }

  if (matched.size === 0) return EMPTY_TRACE_SOURCES
  return [...matched.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, source]) => source)
}

/** Merge settled external turn traces across one or more archive doc snapshots. */
export function collectSettledExternalTraces(
  archiveDocValues: ReadonlyArray<unknown>,
): ReadonlyArray<ExternalTurnTrace> | undefined {
  let merged: ExternalTurnTrace[] | undefined
  for (const value of archiveDocValues) {
    const parsed = parseExternalTurnArchiveDoc(value)
    if (parsed.length === 0) continue
    if (merged === undefined) merged = parsed
    else merged.push(...parsed)
  }
  return merged !== undefined && merged.length > 0 ? merged : undefined
}

/** Select the active live external turn trace from live doc snapshots (preferring matching `taskId`). */
export function selectLiveExternalTrace(
  liveDocValues: ReadonlyArray<unknown>,
  taskId?: number,
): ExternalTurnTrace | null {
  let fallback: ExternalTurnTrace | null = null
  for (const value of liveDocValues) {
    const parsed = parseExternalTurnLiveDoc(value)
    if (parsed === null) continue
    if (taskId !== undefined && parsed.taskId === taskId) return parsed
    if (fallback === null) fallback = parsed
  }
  return fallback
}
