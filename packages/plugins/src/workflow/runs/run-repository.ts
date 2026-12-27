/**
 * runs/run-repository.ts — Single persistence truth for workflow & background subagent runs:
 * compact `RunHeader` rows in `ctx.kv('runs')` + lazy `RunDetail` JSON on disk with a byte-bounded LRU.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import {
  compareCodeUnit,
  type AgentExecutionInfo,
  errorMessageOf,
  HelmxError,
  isAbsoluteTargetPath,
  isPlainObject,
  isValidNodeId,
  redactJsonValue,
  s,
  validateOrThrow,
  type PluginKvHandle,
  type PluginKvListOptions,
  type PluginKvListResult,
  type Schema,
} from '@helmx/protocol'
import {
  WORK_ID_PATTERN,
  WORKFLOW_NOTIFY_SCHEMA,
  type WorkflowTrigger,
  workIdentity,
  isWorkflowNonResumableCode,
  extractWorktreeExecutionMeta,
  worktreeExecutionMeta,
  type WorkflowNodeState,
  type WorkflowPresetLastRun,
  type WorkflowProgressEntry,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
} from '../../contracts.js'
import { checkJsonBudget, encodeBoundedJson, MAX_DETAIL_BYTES, MAX_DETAIL_CACHE_BYTES } from '../budgets.js'
import { previewLine } from '../preview.js'
import { omitUndefined as compactObj } from '../dsl/boundary.js'
import type { RunProgressSnapshot } from '../dsl/progress.js'
import { writeRedactedStderr } from './diagnostics.js'
import type { ActiveRun, DslWorkflowRunHeader, PersistedSubagentSpec, RunDetail, RunHeader, RunPhase, SubagentRunHeader } from './types.js'

export const REDACTED_VALUE_MARKER = '[REDACTED]'
export const MAX_HEADER_NODES = 128
export const MAX_HEADER_PROGRESS = 64

export const WORKFLOW_TRIGGER_SCHEMA: Schema<WorkflowTrigger> = s.object({
  kind: s.enum(['cron', 'webhook']),
  id: s.string({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+(?![\\s\\S])' }),
  rev: s.string({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+(?![\\s\\S])' }),
  deliveryId: s.string({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+(?![\\s\\S])' }),
})

const VALID_STATUSES: ReadonlySet<string> = new Set<WorkflowRunStatus>(['running', 'completed', 'failed', 'aborted'])
const VALID_PHASES: ReadonlySet<string> = new Set<RunPhase>(['running', 'suspended', 'cleanup_pending', 'settled'])
const MAX_HEADER_PROMPT_CHARS = 256
const MAX_HEADER_TEXT_CHARS = 512
const MAX_HEADER_OUTPUT_PREVIEW_CHARS = 160
const MAX_DETAIL_TEXT_CHARS = 1024
const RESULT_PREVIEW_MAX_CHARS = 200
const DETAIL_LRU_CAP = 128
const MAX_HEADER_NODES_BYTES = 32 * 1024
const MAX_HEADER_PHASES = 32

export type WorkflowKvStore<T = RunHeader> = PluginKvHandle<T>
export type AnyWorkflowKvStore = PluginKvHandle<RunHeader> | PluginKvHandle<unknown>

export { compactObj }

export function newRunId(): string {
  return `wf_${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

export function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

/** Recursively check whether a JSON value contains SecretStash's `[REDACTED]` marker. */
export function containsRedactedMarker(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(REDACTED_VALUE_MARKER)
  if (value === null || typeof value !== 'object') return false
  const visited = new WeakSet<object>()
  const visit = (current: unknown): boolean => {
    if (typeof current === 'string') return current.includes(REDACTED_VALUE_MARKER)
    if (current === null || typeof current !== 'object' || visited.has(current)) return false
    visited.add(current)
    const vals = Array.isArray(current) ? current : Object.values(current as Record<string, unknown>)
    return vals.some(visit)
  }
  return visit(value)
}

export function formatResultPreview(result: unknown, maxChars = RESULT_PREVIEW_MAX_CHARS): string {
  if (typeof result !== 'string') {
    try { return truncateText(encodeBoundedJson(result, MAX_DETAIL_BYTES, 'result preview') ?? String(result), maxChars) }
    catch { return '' }
  }
  const line = previewLine(result.slice(0, 16_384), false)
  return line ? truncateText(line, maxChars) : ''
}

function boundNodeTexts(node: WorkflowNodeState, maxPrompt: number, maxText: number): WorkflowNodeState {
  if (node.prompt !== undefined) node.prompt = truncateText(node.prompt, maxPrompt)
  if (node.error !== undefined) node.error = truncateText(node.error, maxText)
  if (node.gate !== undefined) node.gate = { ...node.gate, output: truncateText(node.gate.output, maxText) }
  return node
}

/** Slim node for compact RunHeader / sessionDoc storage. */
export function slimNodeForHeader(node: WorkflowNodeState, redact?: (text: string) => string): WorkflowNodeState {
  const { schema: _s, output, streamOutput: _so, ...rest } = node
  const clean = (redact ? redactJsonValue(rest, redact) : compactObj({
    ...rest,
    gate: rest.gate !== undefined ? { ...rest.gate } : undefined,
    worktree: rest.worktree !== undefined ? { ...rest.worktree } : undefined,
  })) as WorkflowNodeState
  for (const key of ['label', 'agentType', 'model', 'thinkingLevel', 'phaseTitle', 'gateCommand'] as const) {
    if (clean[key] !== undefined) clean[key] = truncateText(clean[key], MAX_HEADER_TEXT_CHARS)
  }
  if (output !== undefined) {
    const safeOutput = redact ? (typeof output === 'string' ? redact(output) : redactJsonValue(output, redact)) : output
    const preview = formatResultPreview(safeOutput, MAX_HEADER_OUTPUT_PREVIEW_CHARS)
    if (preview !== '') clean.outputPreview = preview
    else delete clean.outputPreview
  } else if (clean.outputPreview !== undefined) {
    const bounded = truncateText(clean.outputPreview.trim(), MAX_HEADER_OUTPUT_PREVIEW_CHARS)
    if (bounded !== '') clean.outputPreview = bounded
    else delete clean.outputPreview
  }
  return boundNodeTexts(clean, MAX_HEADER_PROMPT_CHARS, MAX_HEADER_TEXT_CHARS)
}

function redactProgressEntry(
  entry: WorkflowProgressEntry,
  redact: (text: string) => string,
  maxTextChars?: number,
): WorkflowProgressEntry {
  const fmt = (text: string): string => (maxTextChars === undefined ? redact(text) : truncateText(redact(text), maxTextChars))
  return entry.kind === 'phase'
    ? { at: entry.at, kind: 'phase', index: entry.index, title: fmt(entry.title) }
    : { at: entry.at, kind: 'log', message: fmt(entry.message) }
}

export function slimProgressForHeader(
  progress: RunHeader['progress'],
  redact?: (text: string) => string,
): RunHeader['progress'] {
  if (progress === undefined || progress.length === 0) return undefined
  const applyRedact = redact ?? ((t: string) => t)
  return progress.slice(-MAX_HEADER_PROGRESS).map((entry) => redactProgressEntry(entry, applyRedact, MAX_HEADER_PROMPT_CHARS))
}

export function slimNodesForHeader(nodes: WorkflowNodeState[] | undefined, redact?: (text: string) => string): WorkflowNodeState[] | undefined {
  if (nodes === undefined || nodes.length === 0) return undefined
  let bytes = 0
  const slimmed: WorkflowNodeState[] = []
  for (const node of nodes.slice(0, MAX_HEADER_NODES)) {
    const slim = slimNodeForHeader(node, redact)
    bytes += Buffer.byteLength(JSON.stringify(slim))
    if (bytes > MAX_HEADER_NODES_BYTES) break
    slimmed.push(slim)
  }
  return slimmed.length > 0 ? slimmed : undefined
}

export function slimPhases(phases: DslWorkflowRunHeader['phases']): DslWorkflowRunHeader['phases'] {
  return phases?.slice(0, MAX_HEADER_PHASES).map(({ title, detail, model }) => compactObj({
    title: truncateText(title, MAX_HEADER_PROMPT_CHARS),
    detail: detail === undefined ? undefined : truncateText(detail, MAX_HEADER_PROMPT_CHARS),
    model: model === undefined ? undefined : truncateText(model, MAX_HEADER_PROMPT_CHARS),
  }))
}

function slimExecution(execution: AgentExecutionInfo | undefined): AgentExecutionInfo | undefined {
  if (execution === undefined) return undefined
  const { meta: _meta, ...handle } = execution
  const worktree = extractWorktreeExecutionMeta(execution).worktree
  return worktree === undefined ? handle : { ...handle, meta: worktreeExecutionMeta({ worktree }) }
}

export function compactProgress(snapshot: RunProgressSnapshot, redact?: (text: string) => string): RunProgressSnapshot {
  return { nodes: slimNodesForHeader(snapshot.nodes, redact), progress: slimProgressForHeader(snapshot.progress, redact) }
}

export function compactRunPresentation(
  run: Pick<WorkflowRunSummary, 'name' | 'error' | 'resultPreview' | 'journalIoErrors' | 'description' | 'phases' | 'presetName'> & RunProgressSnapshot,
  errorLimit = MAX_HEADER_TEXT_CHARS,
  redact?: (text: string) => string,
) {
  const preview = (text: string | undefined) => text === undefined ? undefined : truncateText(text, MAX_HEADER_TEXT_CHARS)
  return {
    name: truncateText(run.name, MAX_HEADER_TEXT_CHARS),
    error: run.error !== undefined ? truncateText(run.error, errorLimit) : undefined,
    resultPreview: preview(run.resultPreview),
    journalIoErrors: run.journalIoErrors?.slice(-8).map((error) => truncateText(error, errorLimit)),
    description: preview(run.description),
    phases: slimPhases(run.phases),
    presetName: preview(run.presetName),
    ...compactProgress(run, redact),
  }
}

function compactHeader(header: RunHeader, redact?: (text: string) => string): RunHeader {
  const childIds = childIdsOfHeader(header)
  return compactObj({
    ...header,
    ...compactRunPresentation(header, MAX_HEADER_TEXT_CHARS, redact),
    progressIndexes: header.progressIndexes?.slice(-MAX_HEADER_PROGRESS),
    childConversationIds: childIds.length > 0 ? childIds : undefined,
    ...(header.kind === 'subagent' ? {
      execution: slimExecution(header.execution),
      modelSpec: header.modelSpec !== undefined && redact !== undefined
        ? redactJsonValue(header.modelSpec, redact) as SubagentRunHeader['modelSpec'] : header.modelSpec,
    } : {}),
  })
}

/** Redact & bound node for RunDetail persistence (single-pass redaction; preserves prompt/schema/output). */
export function redactNodeForDetail(node: WorkflowNodeState, redact: (text: string) => string): WorkflowNodeState {
  return boundNodeTexts(redactJsonValue(node, redact) as WorkflowNodeState, MAX_DETAIL_TEXT_CHARS, MAX_DETAIL_TEXT_CHARS)
}

/** Standalone in-memory KV handle for unit tests that construct WorkflowService directly. */
export function createMemoryKvStore<T = unknown>(): PluginKvHandle<T> {
  const map = new Map<string, { value: T; updatedAt: number }>()
  return {
    get: (key) => {
      const hit = map.get(key)
      return hit === undefined ? undefined : structuredClone(hit.value)
    },
    set: (key, value) => {
      map.set(key, { value: structuredClone(value), updatedAt: Date.now() })
    },
    delete: (key) => map.delete(key),
    list: (opts?: PluginKvListOptions): PluginKvListResult<T> => {
      const keys = [...map.keys()]
        .filter((k) => (opts?.prefix === undefined || k.startsWith(opts.prefix)) && (opts?.cursor === undefined || compareCodeUnit(k, opts.cursor) > 0))
        .sort(compareCodeUnit)
      const limit = opts?.limit ?? 1000
      const hasMore = keys.length > limit
      const items = (hasMore ? keys.slice(0, limit) : keys).map((key) => {
        const entry = map.get(key)!
        return { key, value: structuredClone(entry.value), updatedAt: entry.updatedAt }
      })
      return hasMore && items.length > 0 ? { items, nextCursor: items[items.length - 1]!.key } : { items }
    },
    clear: () => map.clear(),
    flush: async () => {},
  }
}

export function assertValidNodeIdOption(nodeId: unknown): string | undefined {
  if (nodeId === undefined) return undefined
  if (!isValidNodeId(nodeId)) throw new HelmxError('validation_error', `nodeId 格式非法：${String(nodeId)}`, 400, { nodeId })
  return nodeId
}

export function assertValidAbsoluteCwd(cwd: unknown): string | undefined {
  if (cwd === undefined) return undefined
  if (typeof cwd !== 'string' || cwd.trim() === '' || !isAbsoluteTargetPath(cwd)) {
    throw new HelmxError('validation_error', `cwd 必须是非空绝对路径（收到 ${String(cwd)}）`, 400, { cwd })
  }
  return cwd
}

export async function assertValidProfileId(
  profileId: unknown,
  hasProfile: ((id: string) => boolean | Promise<boolean>) | undefined,
  options?: { emptyMessage?: string; emptyDetails?: Record<string, unknown> },
): Promise<string | undefined> {
  if (profileId === undefined) return undefined
  if (typeof profileId !== 'string' || profileId.trim() === '') {
    throw new HelmxError('validation_error', options?.emptyMessage ?? 'profileId 必须为非空字符串', 400, options?.emptyDetails)
  }
  const trimmed = profileId.trim()
  if (hasProfile !== undefined && !(await hasProfile(trimmed))) {
    throw new HelmxError('validation_error', `profileId 不存在：${trimmed}`, 400, { profileId: trimmed })
  }
  return trimmed
}

export function applyNodeModelSpec(
  node: WorkflowNodeState,
  model: string | undefined,
  thinkingLevel: string | undefined,
): void {
  if (model !== undefined) node.model = model
  if (thinkingLevel !== undefined) node.thinkingLevel = thinkingLevel
  else delete node.thinkingLevel
}

export function patchSubagentModel(spec: PersistedSubagentSpec | undefined, model: string | undefined, effort: string | undefined): void {
  if (spec === undefined) return
  if (model !== undefined) spec.model = model
  if (effort !== undefined) spec.effort = effort
  else delete spec.effort
}

export function clearRunErrorFields(header: RunHeader): void {
  delete header.error
  delete header.errorCode
  delete header.resumable
  delete header.nonResumableCode
}

export function recordCompletedResult(header: RunHeader, detail: RunDetail, value: unknown): void {
  detail.result = value
  header.hasResult = true
  const preview = formatResultPreview(value)
  if (preview !== '') header.resultPreview = preview
  else delete header.resultPreview
}

export function presetLastRunOfHeader(header: DslWorkflowRunHeader, includePreview = true): WorkflowPresetLastRun {
  return compactObj({
    id: header.id,
    status: header.status,
    createdAt: header.createdAt,
    updatedAt: header.updatedAt,
    settledAt: header.settledAt,
    resultPreview: includePreview ? header.resultPreview : undefined,
    error: header.error,
  })
}

const isPosInt = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 1
const isNonEmptyStr = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
const isFiniteNum = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v)

function validateHeader(key: string, value: unknown): RunHeader {
  const fail = (detail: string): never => {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header ${detail}`, 500, { runId: key })
  }
  if (!isPlainObject(value)) fail('is not an object')
  const r = value as Record<string, unknown>
  if (r['id'] !== key) fail('id mismatch')
  if (typeof r['name'] !== 'string') fail('name invalid')
  if (r['kind'] !== 'workflow' && r['kind'] !== 'subagent') fail('kind invalid')
  if (r['kind'] === 'subagent' ? !isPosInt(r['conversationId']) : r['conversationId'] !== undefined && !isPosInt(r['conversationId'])) {
    fail('conversationId invalid')
  }
  if (r['workId'] !== undefined || r['revision'] !== undefined) {
    if (r['conversationId'] === undefined || typeof r['workId'] !== 'string' || !WORK_ID_PATTERN.test(r['workId']) || !isPosInt(r['revision'])) fail('work binding invalid')
  }
  if (r['carrierConversationId'] !== undefined && !isPosInt(r['carrierConversationId'])) fail('carrierConversationId invalid')
  if (r['nodeId'] !== undefined && !isValidNodeId(r['nodeId'])) fail('nodeId invalid')
  for (const field of ['cwd', 'profileId', 'presetId', 'presetName']) {
    if (r[field] !== undefined && !isNonEmptyStr(r[field])) fail(`${field} invalid`)
  }
  if (typeof r['status'] !== 'string' || !VALID_STATUSES.has(r['status'])) fail('status invalid')
  if (typeof r['phase'] !== 'string' || !VALID_PHASES.has(r['phase'])) fail('phase invalid')
  if (!isFiniteNum(r['createdAt'])) fail('createdAt invalid')
  if (!isFiniteNum(r['updatedAt'])) fail('updatedAt invalid')
  if (!validSnapshot(r)) fail('invalid progress snapshot coordinates')
  if (r['settledAt'] !== undefined && (!isFiniteNum(r['settledAt']) || (r['settledAt'] as number) < 0)) fail('settledAt invalid')
  if (r['settledNodeCount'] !== undefined && (!Number.isSafeInteger(r['settledNodeCount']) || (r['settledNodeCount'] as number) < 0)) fail('settledNodeCount invalid')
  const settled = r['settledModel']
  if (settled !== undefined) {
    if (!isPlainObject(settled) || typeof settled['model'] !== 'string' || !settled['model'].trim() || settled['model'].length > 200) fail('settledModel invalid')
    else if (settled['thinkingLevel'] !== undefined && (typeof settled['thinkingLevel'] !== 'string' || settled['thinkingLevel'].length > 32)) fail('settledModel.thinkingLevel invalid')
  }
  if (r['errorCode'] !== undefined && typeof r['errorCode'] !== 'string') fail('errorCode invalid')
  if (r['resumable'] !== undefined && typeof r['resumable'] !== 'boolean') fail('resumable invalid')
  if (r['nonResumableCode'] !== undefined && !isWorkflowNonResumableCode(r['nonResumableCode'])) fail('nonResumableCode invalid')
  if (r['kind'] === 'workflow' && (typeof r['journalPath'] !== 'string' || r['journalPath'] === '')) fail('journalPath invalid')
  if (r['notify'] !== undefined) {
    if (r['kind'] !== 'workflow' || r['conversationId'] !== undefined) fail('notify requires a standalone workflow')
    validateOrThrow(WORKFLOW_NOTIFY_SCHEMA, r['notify'], `workflow run ${key} notify invalid`, 'workflow_record_corrupt', 500, { runId: key })
  }
  if (r['trigger'] !== undefined) {
    if (r['kind'] !== 'workflow' || r['conversationId'] !== undefined || typeof r['automationSourceHash'] !== 'string' ||
      !/^[a-f0-9]{64}$/.test(r['automationSourceHash'])) fail('automation snapshot invalid')
    validateOrThrow(WORKFLOW_TRIGGER_SCHEMA, r['trigger'], `workflow run ${key} trigger invalid`, 'workflow_record_corrupt', 500, { runId: key })
  }
  if (r['skillSource'] !== undefined) {
    const s = r['skillSource']
    if (!isPlainObject(s) || !isNonEmptyStr(s['skillId']) || !isNonEmptyStr(s['path'])) fail('skillSource invalid')
  }
  return value as RunHeader
}

export function childIdsOfHeader(header: RunHeader): number[] {
  const ids = new Set<number>(header.childConversationIds ?? [])
  if (header.kind === 'subagent' && header.execution?.conversationId !== undefined) ids.add(header.execution.conversationId)
  for (const node of header.nodes ?? []) {
    if (node.conversationId !== undefined) ids.add(node.conversationId)
  }
  return [...ids]
}

function validSnapshot(record: Record<string, unknown>): boolean {
  const coordinates = ['snapshotSeq', 'nodeEpoch', 'progressEpoch', 'progressCount']
  if (!coordinates.every((key) => record[key] === undefined || (Number.isSafeInteger(record[key]) && (record[key] as number) >= 0))) return false
  const indexes = record['progressIndexes']
  if (indexes === undefined) return true
  const count = record['progressCount']
  const progress = record['progress']
  return typeof count === 'number' && Array.isArray(progress) && Array.isArray(indexes) && indexes.length === progress.length &&
    indexes.every((index, i) => Number.isSafeInteger(index) && index >= 0 && index < count && (i === 0 || index > indexes[i - 1]))
}

function compareSnapshots(header: RunHeader, detail: RunDetail): number {
  return (header.snapshotSeq ?? 0) - (detail.snapshotSeq ?? 0)
}

function fullText(full: string | undefined, preview: string | undefined, limit: number): string | undefined {
  return full !== undefined && truncateText(full, limit) === preview ? full : preview
}

function restoreNode(summary: WorkflowNodeState, detail: WorkflowNodeState | undefined): WorkflowNodeState {
  if (detail === undefined || detail.kind !== summary.kind) return summary
  // Schema is fixed for the logical node. Execution fields and output belong to one attempt.
  const node = compactObj({ ...summary, schema: detail.schema })
  if ((detail.attempt ?? 1) !== (summary.attempt ?? 1) ||
      (detail.conversationId !== undefined && detail.conversationId !== summary.conversationId) ||
      (detail.executionId !== undefined && detail.executionId !== summary.executionId)) return node
  const gate = summary.gate
  const output = summary.status === 'done' && detail.status === 'done' ? detail.output : undefined
  return compactObj({
    ...node,
    label: fullText(detail.label, summary.label, MAX_HEADER_TEXT_CHARS),
    phaseTitle: fullText(detail.phaseTitle, summary.phaseTitle, MAX_HEADER_TEXT_CHARS),
    gateCommand: fullText(detail.gateCommand, summary.gateCommand, MAX_HEADER_TEXT_CHARS),
    agentType: fullText(detail.agentType, summary.agentType, MAX_HEADER_TEXT_CHARS),
    model: fullText(detail.model, summary.model, MAX_HEADER_TEXT_CHARS),
    thinkingLevel: fullText(detail.thinkingLevel, summary.thinkingLevel, MAX_HEADER_TEXT_CHARS),
    prompt: fullText(detail.prompt, summary.prompt, MAX_HEADER_PROMPT_CHARS),
    error: detail.settledAt === summary.settledAt ? fullText(detail.error, summary.error, MAX_HEADER_TEXT_CHARS) : summary.error,
    gate: gate === undefined ? undefined : { ...gate, output: fullText(detail.gate?.output, gate.output, MAX_HEADER_TEXT_CHARS) ?? gate.output },
    // A result belongs to a completed attempt. A preview alone never supplies a result.
    output,
    outputPreview: output === undefined ? summary.outputPreview : detail.outputPreview,
    streamOutput: detail.streamOutput,
  })
}

function mergeProgress(header: RunHeader, detail: RunDetail): Pick<RunProgressSnapshot, 'progress' | 'progressIndexes'> {
  const entries = new Map<number, WorkflowProgressEntry>()
  // Within one epoch, an index identifies an immutable entry. The detail supplies the full text.
  for (const snapshot of [header, detail]) {
    const progress = snapshot.progress ?? []
    const start = (snapshot.progressCount ?? progress.length) - progress.length
    progress.forEach((entry, index) => entries.set(snapshot.progressIndexes?.[index] ?? start + index, entry))
  }
  const indexes = [...entries.keys()].sort((a, b) => a - b)
  const end = header.progressCount ?? header.progress?.length ?? 0
  return {
    progress: indexes.map((index) => entries.get(index)!),
    progressIndexes: indexes.every((index, i) => index === end - indexes.length + i) ? undefined : indexes,
  }
}

export function progressOf(header: RunHeader, detail: RunDetail): RunProgressSnapshot {
  // Detail is complete at its sequence. KV is a bounded prefix of nodes and tail of progress.
  const ordering = compareSnapshots(header, detail)
  const latest = ordering > 0 || (ordering === 0 && detail.snapshotSeq === undefined && detail.nodes === undefined && detail.progress === undefined)
    ? header : detail
  let { nodes } = latest
  if (latest === header && (header.nodeEpoch ?? 0) === (detail.nodeEpoch ?? 0) && detail.nodes?.length) {
    const byId = new Map(detail.nodes.map((node) => [node.id, node]))
    for (const node of header.nodes ?? []) byId.set(node.id, restoreNode(node, byId.get(node.id)))
    const indexOf = (node: WorkflowNodeState) => Number(/-(\d+)$/.exec(node.id)?.[1] ?? Infinity)
    nodes = [...byId.values()].sort((a, b) => indexOf(a) - indexOf(b))
  }
  const { progress, progressIndexes } = latest === header && (header.progressEpoch ?? 0) === (detail.progressEpoch ?? 0) && detail.progress?.length
    ? mergeProgress(header, detail) : latest
  return { nodes, progress, progressIndexes, nodeEpoch: latest.nodeEpoch, progressEpoch: latest.progressEpoch, progressCount: latest.progressCount }
}

export function subagentExecutionOf(header: SubagentRunHeader, detail: RunDetail): AgentExecutionInfo | undefined {
  const full = detail.subagentMeta?.execution
  const handle = header.execution
  if (compareSnapshots(header, detail) <= 0) return full ?? handle
  if (handle === undefined || full === undefined) return handle ?? full
  if (handle.conversationId !== full.conversationId || handle.executionId !== full.executionId) return handle
  return compactObj({ ...full, ...handle, meta: full.meta ?? handle.meta })
}

function detailWithCurrentSubagentFacts(header: RunHeader, detail: RunDetail): RunDetail {
  if (header.kind !== 'subagent' || compareSnapshots(header, detail) <= 0) return detail
  const { modelSpec, agentType } = header
  const execution = subagentExecutionOf(header, detail)
  const subagentSpec = detail.subagentSpec !== undefined && modelSpec !== undefined
    ? compactObj({ ...detail.subagentSpec, model: modelSpec.model, effort: modelSpec.effort }) : detail.subagentSpec
  return compactObj({ ...detail, subagentSpec, subagentMeta: execution === undefined ? undefined : compactObj({ agentType, execution }) })
}

export interface RunRepositoryOptions {
  dataDir: string
  kv: AnyWorkflowKvStore
  redact: (text: string) => string
  /** Fires when a newly saved `replayedFrom` run takes over a prior run, carrying the updated prior summary. */
  onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void
}

export class RunRepository {
  private readonly dataDir: string
  private readonly kv: AnyWorkflowKvStore
  private readonly redact: (text: string) => string
  private readonly onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void

  private hydrated = false
  private snapshotSeq = 0
  private readonly headers = new Map<string, RunHeader>()
  private readonly takenOverBy = new Map<string, string>()
  private readonly detailLru = new Map<string, { detail: RunDetail; bytes: number }>()
  private detailCacheBytes = 0
  private readonly detailWriteChains = new Map<string, Promise<void>>()

  constructor(options: RunRepositoryOptions) {
    this.dataDir = options.dataDir
    this.kv = options.kv
    this.redact = options.redact
    this.onTakeoverUpdated = options.onTakeoverUpdated
  }

  runsDir(): string {
    return join(this.dataDir, 'runs')
  }

  journalPathFor(runId: string): string {
    return join(this.runsDir(), `${runId}.jsonl`)
  }

  detailPathFor(runId: string): string {
    return join(this.runsDir(), `${runId}.detail.json`)
  }

  invalidate(): void {
    this.hydrated = false
    this.headers.clear()
    this.takenOverBy.clear()
  }

  ensureHydrated(): void {
    if (this.hydrated) return
    this.headers.clear()
    this.takenOverBy.clear()
    try {
      const seenCursors = new Set<string>()
      let cursor: string | undefined
      for (;;) {
        const page: PluginKvListResult<unknown> = this.kv.list({ limit: 32, ...(cursor !== undefined ? { cursor } : {}) })
        for (const item of page.items) {
          const header = compactHeader(validateHeader(item.key, item.value))
          this.headers.set(header.id, header)
          if (header.replayedFrom !== undefined) this.takenOverBy.set(header.replayedFrom, header.id)
        }
        const next = page.nextCursor
        if (!next || seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }
    } catch (error) {
      if (error instanceof HelmxError) throw error
      throw new HelmxError('workflow_index_corrupt', `failed to list workflow runs from KV store: ${errorMessageOf(error)}`, 500, {
        cause: errorMessageOf(error),
      })
    }
    this.hydrated = true
  }

  listHeaders(): RunHeader[] {
    this.ensureHydrated()
    return [...this.headers.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  findActiveCron(id: string, live: ReadonlyMap<string, ActiveRun>): string | undefined {
    this.ensureHydrated()
    const matches = (header: RunHeader) => header.kind === 'workflow' && header.status === 'running' && header.trigger?.kind === 'cron' && header.trigger.id === id
    for (const run of live.values()) if (matches(run.header)) return run.runId
    for (const header of this.headers.values()) {
      if (!live.has(header.id) && matches(header)) return header.id
    }
    return undefined
  }

  findDelivery(id: string, rev: string, deliveryId: string, since: number): string | undefined {
    this.ensureHydrated()
    for (const header of this.headers.values()) {
      if (header.kind !== 'workflow' || header.createdAt < since) continue
      const trigger = header.trigger
      if (trigger?.kind === 'webhook' && trigger.id === id && trigger.rev === rev && trigger.deliveryId === deliveryId) return header.id
    }
    return undefined
  }

  getHeader(runId: string): RunHeader {
    this.ensureHydrated()
    const header = this.headers.get(runId)
    if (header === undefined) throw new HelmxError('not_found', `workflow run ${runId} does not exist`, 404, { runId })
    return header
  }

  tryGetHeader(runId: string): RunHeader | undefined {
    this.ensureHydrated()
    return this.headers.get(runId)
  }

  getTakenOverBy(runId: string): string | undefined {
    this.ensureHydrated()
    return this.takenOverBy.get(runId)
  }

  findByParentToolCall(conversationId: number, parentToolCallId: string): RunHeader | undefined {
    if (parentToolCallId === '') return undefined
    this.ensureHydrated()
    let match: RunHeader | undefined
    for (const header of this.headers.values()) {
      if (header.conversationId === conversationId && header.parentToolCallId === parentToolCallId) {
        if (match === undefined || header.createdAt > match.createdAt) match = header
      }
    }
    return match
  }

  private nextSnapshot(header: RunHeader, detail?: RunDetail): number {
    this.snapshotSeq = Math.max(this.snapshotSeq, header.snapshotSeq ?? 0, detail?.snapshotSeq ?? 0) + 1
    return this.snapshotSeq
  }

  checkpointHeader(header: RunHeader): RunHeader {
    return this.saveHeader({ ...header, snapshotSeq: this.nextSnapshot(header) })
  }

  checkpointRun(header: RunHeader, detail: RunDetail, headerFirst = false): Promise<RunHeader> {
    const snapshotSeq = this.nextSnapshot(header, detail)
    const captured = { ...header, snapshotSeq }
    if (captured.kind === 'subagent') {
      captured.execution = detail.subagentMeta?.execution ?? captured.execution
      if (detail.subagentSpec !== undefined) captured.modelSpec = compactObj({ model: detail.subagentSpec.model, effort: detail.subagentSpec.effort })
    }
    const compact = compactHeader(captured, this.redact)
    if (headerFirst) this.commitHeader(compact)
    return this.saveDetail({ ...detail, snapshotSeq }).then(() => headerFirst ? this.getHeader(header.id) : this.commitHeader(compact))
  }

  saveHeader(header: RunHeader): RunHeader {
    return this.commitHeader(compactHeader(header, this.redact))
  }

  confirmParentNotification(runId: string, getSettledHeader?: () => RunHeader): void {
    const header = this.tryGetHeader(runId)
    if (header === undefined || header.notifiedAt !== undefined) return
    const notifiedAt = Date.now()
    if (header.status !== 'running') {
      this.commitHeader({ ...header, notifiedAt })
      return
    }
    // If detail I/O failed, commit the terminal facts with the acknowledgement so recovery cannot restart the run.
    const settled = getSettledHeader?.()
    if (settled !== undefined && settled.status !== 'running') this.checkpointHeader({ ...settled, notifiedAt })
  }

  private commitHeader(compact: RunHeader): RunHeader {
    this.ensureHydrated()
    const current = this.headers.get(compact.id)
    if (current !== undefined && (current.snapshotSeq ?? 0) > (compact.snapshotSeq ?? 0)) return current
    if (current?.notifiedAt !== undefined) compact = { ...compact, notifiedAt: current.notifiedAt }
    this.kv.set(compact.id, compact)
    this.headers.set(compact.id, compact)
    if (compact.replayedFrom !== undefined) {
      const had = this.takenOverBy.get(compact.replayedFrom)
      this.takenOverBy.set(compact.replayedFrom, compact.id)
      if (had !== compact.id) {
        const prior = this.headers.get(compact.replayedFrom)
        if (prior !== undefined) this.onTakeoverUpdated?.(this.summaryOfHeader(prior))
      }
    }
    return compact
  }

  saveDetail(detail: RunDetail): Promise<void> {
    const dir = this.runsDir()
    const target = this.detailPathFor(detail.id)
    const redactedArgs = detail.args !== undefined ? redactJsonValue(detail.args, this.redact) : undefined
    const argsRedacted =
      detail.argsRedacted === true || (detail.args !== undefined && JSON.stringify(redactedArgs) !== JSON.stringify(detail.args))
    const sanitized: RunDetail = compactObj({
      id: detail.id,
      snapshotSeq: detail.snapshotSeq,
      error: detail.error !== undefined ? this.redact(detail.error) : undefined,
      result: detail.result !== undefined ? redactJsonValue(detail.result, this.redact) : undefined,
      liveOutput: detail.liveOutput !== undefined ? this.redact(detail.liveOutput) : undefined,
      description: detail.description,
      phases: detail.phases,
      script: detail.script !== undefined ? this.redact(detail.script) : undefined,
      args: redactedArgs,
      argsRedacted: argsRedacted ? true : undefined,
      ...this.redactProgress(detail),
      subagentSpec:
        detail.subagentSpec !== undefined ? (redactJsonValue(detail.subagentSpec, this.redact) as RunDetail['subagentSpec']) : undefined,
      subagentMeta:
        detail.subagentMeta !== undefined ? (redactJsonValue(detail.subagentMeta, this.redact) as RunDetail['subagentMeta']) : undefined,
    })
    const payload = encodeBoundedJson(sanitized, MAX_DETAIL_BYTES, 'workflow detail')!
    this.cacheDetail(sanitized, Buffer.byteLength(payload))

    const prev = this.detailWriteChains.get(detail.id) ?? Promise.resolve()
    const runWrite = () => this.writeDetailFileAtomic(dir, target, detail.id, payload, sanitized)
    const writeTask = prev.then(runWrite, runWrite)
    const settled = writeTask.then(() => undefined, () => undefined)
    this.detailWriteChains.set(detail.id, settled)
    void settled.finally(() => {
      if (this.detailWriteChains.get(detail.id) === settled) this.detailWriteChains.delete(detail.id)
    })
    return writeTask
  }

  async acceptAutomationRun(header: RunHeader, detail: RunDetail): Promise<void> {
    const { id } = header
    // Publish the delivery receipt to readers only after both the replay snapshot and the header are durable.
    const snapshotSeq = this.nextSnapshot(header, detail)
    const compact = compactHeader({ ...header, snapshotSeq }, this.redact)
    let headerQueued = false
    try {
      await this.saveDetail({ ...detail, snapshotSeq })
      this.ensureHydrated()
      this.kv.set(id, compact)
      headerQueued = true
      await this.kv.flush()
      this.headers.set(id, compact)
    } catch (error) {
      this.evictDetail(id)
      // Even if KV is no longer writable, recovery must never execute an unaccepted snapshot.
      const rollback = await Promise.allSettled([
        fsPromises.rm(this.detailPathFor(id), { force: true }),
        ...(headerQueued ? [(async () => { this.kv.delete(id); await this.kv.flush() })()] : []),
      ])
      for (const item of rollback) {
        if (item.status === 'rejected') writeRedactedStderr(this.redact, `workflow ${id}: automation acceptance rollback failed`, item.reason)
      }
      throw error
    }
  }

  private async writeDetailFileAtomic(
    dir: string,
    target: string,
    runId: string,
    payload: string,
    cachedSnapshot: RunDetail,
  ): Promise<void> {
    const tmp = join(dir, `.detail-${runId}-${randomUUID()}.tmp`)
    try {
      await fsPromises.mkdir(dir, { recursive: true })
      const handle = await fsPromises.open(tmp, 'wx', 0o644)
      try {
        await handle.writeFile(payload, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fsPromises.rename(tmp, target)
    } catch (error) {
      if (this.detailLru.get(runId)?.detail === cachedSnapshot) this.evictDetail(runId)
      await fsPromises.unlink(tmp).catch(() => {})
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      throw new HelmxError('io_error', `failed to write workflow detail ${target}: ${err.message}`, 500, {
        path: target,
        code: err.code,
      })
    }
  }

  loadDetail(header: RunHeader): RunDetail {
    const cached = this.detailLru.get(header.id)
    if (cached !== undefined) {
      this.detailLru.delete(header.id)
      this.detailLru.set(header.id, cached)
      return detailWithCurrentSubagentFacts(header, cached.detail)
    }
    const path = this.detailPathFor(header.id)
    const fail: (message: string) => never = (message) => {
      throw new HelmxError('workflow_record_corrupt', message, 500, { runId: header.id, path })
    }
    const tooLarge = (): never => {
      throw new HelmxError('workflow_detail_too_large', `workflow detail ${path} exceeds its read budget (${MAX_DETAIL_BYTES} bytes, depth 64)`, 413, { runId: header.id, path })
    }
    let fd: number | undefined
    let bytes: number
    let parsed: unknown
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
      const stat = fstatSync(fd)
      if (!stat.isFile()) fail(`workflow detail ${path} is not a regular file`)
      if (stat.size > MAX_DETAIL_BYTES) tooLarge()
      const buffer = Buffer.allocUnsafe(stat.size + 1)
      bytes = 0
      while (bytes < buffer.length) {
        const count = readSync(fd, buffer, bytes, buffer.length - bytes, null)
        if (count === 0) break
        bytes += count
      }
      if (bytes > MAX_DETAIL_BYTES) tooLarge()
      if (bytes !== stat.size) fail(`workflow detail ${path} changed during read`)
      parsed = JSON.parse(buffer.toString('utf8', 0, bytes))
      checkJsonBudget(parsed, MAX_DETAIL_BYTES * 2, tooLarge)
    } catch (error) {
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return { id: header.id }
      return fail(`failed to read workflow detail ${path}: ${err.message}`)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    if (!isPlainObject(parsed) || parsed['id'] !== header.id) {
      fail(`workflow detail ${path} has corrupted shape or id mismatch`)
    }
    const detail = parsed as unknown as RunDetail
    if (!validSnapshot(parsed)) fail(`workflow detail ${path} has invalid progress snapshot coordinates`)
    if (detail.subagentSpec?.nodeId !== undefined && !isValidNodeId(detail.subagentSpec.nodeId)) {
      fail(`workflow detail ${path} has invalid subagentSpec.nodeId`)
    }
    this.cacheDetail(detail, bytes)
    return detailWithCurrentSubagentFacts(header, detail)
  }

  private evictDetail(runId: string): void {
    const previous = this.detailLru.get(runId)
    if (previous === undefined) return
    this.detailLru.delete(runId)
    this.detailCacheBytes -= previous.bytes
  }

  private cacheDetail(detail: RunDetail, bytes: number): void {
    this.evictDetail(detail.id)
    this.detailLru.set(detail.id, { detail, bytes })
    this.detailCacheBytes += bytes
    while (this.detailLru.size > DETAIL_LRU_CAP || this.detailCacheBytes > MAX_DETAIL_CACHE_BYTES) {
      this.evictDetail(this.detailLru.keys().next().value!)
    }
  }

  private async purgeMatchingTerminalRuns(
    excludeRunIds: ReadonlySet<string>,
    shouldPurge: (header: RunHeader) => boolean,
  ): Promise<string[]> {
    this.ensureHydrated()
    const victims = new Set<string>()
    let detached = false
    for (const header of this.headers.values()) {
      if (excludeRunIds.has(header.id) || header.status === 'running' || header.phase !== 'settled' || !shouldPurge(header)) continue
      if (header.kind === 'workflow' && header.trigger !== undefined && header.carrierConversationId !== undefined) {
        // An automated launch is a standalone receipt even when an execution-only carrier disappears.
        const { carrierConversationId: _carrier, ...retained } = header
        this.commitHeader(retained)
        detached = true
      } else {
        victims.add(header.id)
      }
    }
    // A surviving run may read settled results from its predecessors on its next replay.
    if (victims.size > 0) for (const header of this.headers.values()) {
      if (header.kind !== 'workflow' || victims.has(header.id)) continue
      let prior = header.replayedFrom
      while (prior !== undefined && victims.delete(prior)) prior = this.headers.get(prior)?.replayedFrom
    }
    if (victims.size === 0) {
      if (detached) await this.kv.flush()
      return []
    }

    const purgedIds: string[] = []
    const unlinkTasks: Promise<void>[] = []
    for (const runId of victims) {
      const header = this.headers.get(runId)!
      purgedIds.push(runId)
      this.kv.delete(runId)
      this.headers.delete(runId)
      this.evictDetail(runId)
      this.takenOverBy.delete(runId)
      if (header.replayedFrom !== undefined && this.takenOverBy.get(header.replayedFrom) === runId) {
        this.takenOverBy.delete(header.replayedFrom)
      }
      const pendingWrite = this.detailWriteChains.get(runId) ?? Promise.resolve()
      const detailPath = this.detailPathFor(runId)
      const journalPath = header.kind === 'workflow' ? header.journalPath : undefined
      unlinkTasks.push(
        pendingWrite.then(async () => {
          await fsPromises.unlink(detailPath).catch(() => {})
          if (journalPath !== undefined) await fsPromises.unlink(journalPath).catch(() => {})
        }),
      )
    }
    await Promise.all([this.kv.flush(), ...unlinkTasks])
    return purgedIds
  }

  purgeConversationTerminalRuns(conversationId: number, excludeRunIds: ReadonlySet<string>): Promise<string[]> {
    return this.purgeMatchingTerminalRuns(
      excludeRunIds,
      (h) => h.conversationId === conversationId || (h.kind === 'workflow' && h.carrierConversationId === conversationId),
    )
  }

  purgeOrphanedTerminalRuns(isConversationAlive: (id: number) => boolean, excludeRunIds: ReadonlySet<string>): Promise<string[]> {
    return this.purgeMatchingTerminalRuns(excludeRunIds, (h) => {
      const bound: number[] = []
      if (h.conversationId !== undefined) bound.push(h.conversationId)
      if (h.kind === 'workflow' && h.carrierConversationId !== undefined) bound.push(h.carrierConversationId)
      return bound.length > 0 && bound.every((cid) => !isConversationAlive(cid))
    })
  }

  async flush(): Promise<void> {
    while (this.detailWriteChains.size > 0) await Promise.allSettled([...this.detailWriteChains.values()])
    await this.kv.flush()
  }

  latestRunByPresetId(): Map<string, WorkflowPresetLastRun> {
    this.ensureHydrated()
    const latest = new Map<string, WorkflowPresetLastRun>()
    for (const header of this.headers.values()) {
      if (header.kind !== 'workflow' || header.presetId === undefined) continue
      const existing = latest.get(header.presetId)
      if (existing === undefined || header.createdAt > existing.createdAt) {
        latest.set(header.presetId, presetLastRunOfHeader(header))
      }
    }
    return latest
  }

  summaryOfHeader(header: RunHeader): WorkflowRunSummary {
    const resumedByRunId = this.takenOverBy.get(header.id)
    const isInterrupted = header.status === 'failed' || header.status === 'aborted'
    const resumable = isInterrupted ? header.resumable === true && resumedByRunId === undefined : undefined
    const nonResumableCode =
      isInterrupted && resumable === false && resumedByRunId === undefined ? header.nonResumableCode : undefined
    const wf = header.kind === 'workflow' ? header : undefined
    return compactObj({
      id: header.id, name: header.name, conversationId: header.conversationId, kind: header.kind, ...workIdentity(header),
      runtime: wf?.runtime, savedName: wf?.savedName, presetId: wf?.presetId, presetName: wf?.presetName,
      notify: wf?.notify,
      trigger: wf?.trigger === undefined ? undefined : { ...wf.trigger },
      skillSource: wf?.skillSource, description: wf?.description, phases: wf?.phases,
      carrierConversationId: wf?.carrierConversationId, nodeId: wf?.nodeId, cwd: wf?.cwd, profileId: wf?.profileId,
      parentToolCallId: header.parentToolCallId, status: header.status, createdAt: header.createdAt,
      updatedAt: header.updatedAt, settledAt: header.settledAt, error: header.error, errorCode: header.errorCode,
      resumable, nonResumableCode, hasResult: header.hasResult, resultPreview: header.resultPreview,
      nodes: header.nodes, progress: header.progress?.length ? header.progress : undefined,
      replayedFrom: header.replayedFrom, resumedByRunId,
      journalIoErrors: header.journalIoErrors?.length ? header.journalIoErrors : undefined,
    })
  }

  redactProgress(snapshot: RunProgressSnapshot): RunProgressSnapshot {
    return {
      nodeEpoch: snapshot.nodeEpoch,
      progressEpoch: snapshot.progressEpoch,
      progressCount: snapshot.progressCount,
      progressIndexes: snapshot.progressIndexes,
      nodes: snapshot.nodes?.map((node) => redactNodeForDetail(node, this.redact)),
      progress: snapshot.progress?.map((entry) => redactProgressEntry(entry, this.redact)),
    }
  }

  fullSummaryOf(header: RunHeader, detail = this.loadDetail(header), includeArgs = true): WorkflowRunSummary {
    const base = this.summaryOfHeader(header)
    const { nodes, progress } = progressOf(header, detail)
    const argsRedacted = includeArgs && (detail.argsRedacted === true || containsRedactedMarker(detail.args))
    return compactObj({
      ...base,
      error: detail.error !== undefined && (detail.error === base.error || truncateText(detail.error, MAX_HEADER_TEXT_CHARS) === base.error) ? detail.error : base.error,
      result: detail.result,
      description: detail.description ?? base.description,
      phases: detail.phases ?? base.phases,
      liveOutput: detail.liveOutput,
      args: includeArgs ? detail.args : undefined,
      argsRedacted: argsRedacted ? true : undefined,
      nodes,
      progress,
    })
  }
}
