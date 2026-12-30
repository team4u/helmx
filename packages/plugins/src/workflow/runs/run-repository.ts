/**
 * runs/run-repository.ts — Single persistence truth for workflow & background subagent runs:
 * compact `RunHeader` rows in `ctx.kv('runs')` + lazy `RunDetail` JSON on disk with a byte-bounded LRU.
 */
import { randomUUID } from 'node:crypto'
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
  EXECUTION_SOURCE_SCHEMA, HARD_MAX_SUBAGENT_DEPTH, sameInput, type ExecutionSource,
  WORKFLOW_NOTIFY_SCHEMA,
  type WorkflowTrigger,
  isWorkflowNonResumableCode,
  extractWorktreeExecutionMeta,
  worktreeExecutionMeta,
  type WorkflowNodeState,
  type WorkflowPresetLastRun,
  type WorkflowProgressEntry,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
} from '../../contracts.js'
import { encodeBoundedJson, MAX_DETAIL_BYTES } from '../budgets.js'
import { previewLine } from '../preview.js'
import { omitUndefined as compactObj } from '../dsl/boundary.js'
import { MAX_WORKFLOW_NESTING_DEPTH } from '../dsl/worker-source.js'
import type { RunProgressSnapshot } from '../dsl/progress.js'
import { statusOnly } from './access.js'
import { writeRedactedStderr } from './diagnostics.js'
import { RunDetailStore, validSnapshotCoordinates } from './run-detail-store.js'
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

export function hasRedactedArgs(detail: RunDetail): boolean {
  return detail.argsRedacted === true || containsRedactedMarker(detail.args)
}

export function redactRunArgs(args: unknown, redact: (text: string) => string, alreadyRedacted = false) {
  const safe = args === undefined ? undefined : redactJsonValue(args, redact)
  const changed = alreadyRedacted === true || (args !== undefined && JSON.stringify(safe) !== JSON.stringify(args))
  return { args: safe, argsRedacted: changed ? true : undefined }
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
    ...(header.kind === 'workflow' && header.status !== 'running' ? { receiptIndexes: undefined } : {}),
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
    resultPreview: includePreview && header.receiptDigest === undefined ? header.resultPreview : undefined,
    error: header.receiptDigest === undefined ? header.error : undefined,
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
  if (r['dispatchKey'] !== undefined && (r['kind'] !== 'workflow' || typeof r['dispatchKey'] !== 'string' || !/^[a-f0-9]{64}$/.test(r['dispatchKey']))) fail('dispatch key invalid')
  if (r['source'] !== undefined) validateOrThrow(EXECUTION_SOURCE_SCHEMA, r['source'], `workflow run ${key} source invalid`, 'workflow_record_corrupt', 500, { runId: key })
  const validGuidance = (g: unknown) => r['kind'] === 'subagent' && isPlainObject(g) && isNonEmptyStr(g['inputId'])
  if (r['guidance'] !== undefined || r['guidanceSubmissionId'] !== undefined) {
    if (!validGuidance(r['guidance']) || !isPosInt(r['guidanceSubmissionId'])) fail('guidance invalid')
  }
  const pending = r['pendingGuidance']
  const execution = r['execution']
  if (pending !== undefined && (!Array.isArray(pending) || !pending.length || !isPlainObject(execution) ||
    pending.some(g => !validGuidance(g) || !isPosInt(g.childId) || g.childId !== execution['conversationId'] || !isNonEmptyStr(g.requestId)))) {
    fail('pending guidance invalid')
  }
  const parent = r['spawnParent']
  if (parent !== undefined && (!isPlainObject(parent) || !isPosInt(parent.depth) || !isPosInt(parent.maxSubagentDepth) ||
    Number(parent.depth) >= Number(parent.maxSubagentDepth) || Number(parent.maxSubagentDepth) > HARD_MAX_SUBAGENT_DEPTH)) fail('spawn parent invalid')
  const nesting = r['nesting']
  if (nesting !== undefined && (r['kind'] !== 'workflow' || !isPlainObject(nesting) || typeof nesting.depth !== 'number' ||
    !Number.isInteger(nesting.depth) || nesting.depth < 0 || nesting.depth > MAX_WORKFLOW_NESTING_DEPTH ||
    !Array.isArray(nesting.scripts) || !nesting.scripts.length || nesting.scripts.length > nesting.depth + 1 ||
    nesting.scripts.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) ||
    new Set(nesting.scripts).size !== nesting.scripts.length)) fail('workflow nesting invalid')
  if (r['callerConversationId'] !== undefined && !isPosInt(r['callerConversationId'])) fail('callerConversationId invalid')
  if (r['carrierConversationId'] !== undefined && !isPosInt(r['carrierConversationId'])) fail('carrierConversationId invalid')
  if (r['nodeId'] !== undefined && !isValidNodeId(r['nodeId'])) fail('nodeId invalid')
  for (const field of ['cwd', 'profileId', 'presetId', 'presetName']) {
    if (r[field] !== undefined && !isNonEmptyStr(r[field])) fail(`${field} invalid`)
  }
  if (typeof r['status'] !== 'string' || !VALID_STATUSES.has(r['status'])) fail('status invalid')
  if (typeof r['phase'] !== 'string' || !VALID_PHASES.has(r['phase'])) fail('phase invalid')
  if (!isFiniteNum(r['createdAt'])) fail('createdAt invalid')
  if (!isFiniteNum(r['updatedAt'])) fail('updatedAt invalid')
  if (!validSnapshotCoordinates(r)) fail('invalid progress snapshot coordinates')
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
    if (r['notify'] === undefined || typeof r['automationSourceHash'] !== 'string' ||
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

export function subagentModelSpec(spec: PersistedSubagentSpec) {
  return compactObj({ model: spec.model, effort: spec.effort })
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
  checkReceipts?: (header: DslWorkflowRunHeader, detail: RunDetail) => void
}

export class RunRepository {
  private readonly kv: AnyWorkflowKvStore
  private readonly redact: (text: string) => string
  private readonly checkReceipts: RunRepositoryOptions['checkReceipts']
  private readonly onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void

  private hydrated = false
  private snapshotSeq = 0
  private readonly headers = new Map<string, RunHeader>()
  private readonly takenOverBy = new Map<string, string>()
  private readonly details: RunDetailStore

  constructor(options: RunRepositoryOptions) {
    this.details = new RunDetailStore(options.dataDir)
    this.kv = options.kv
    this.redact = options.redact
    this.onTakeoverUpdated = options.onTakeoverUpdated
    this.checkReceipts = options.checkReceipts
  }

  runsDir(): string {
    return this.details.dir
  }

  journalPathFor(runId: string): string {
    return join(this.runsDir(), `${runId}.jsonl`)
  }

  detailPathFor(runId: string): string {
    return this.details.pathFor(runId)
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

  headerValues(): Iterable<RunHeader> {
    this.ensureHydrated()
    return this.headers.values()
  }

  listHeaders(): RunHeader[] {
    return [...this.headerValues()].sort((a, b) => b.createdAt - a.createdAt)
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

  findByParentToolCall(conversationId: number, parentToolCallId: string, source?: ExecutionSource): RunHeader | undefined {
    if (parentToolCallId === '') return undefined
    this.ensureHydrated()
    let match: RunHeader | undefined
    for (const header of this.headers.values()) {
      if (header.conversationId === conversationId && header.parentToolCallId === parentToolCallId && sameInput(header.source, source)) {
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

  private captureSnapshot(header: RunHeader, detail: RunDetail) {
    const snapshotSeq = this.nextSnapshot(header, detail)
    const captured = { ...header, snapshotSeq }
    if (captured.kind === 'subagent') {
      captured.execution = detail.subagentMeta?.execution ?? captured.execution
      if (detail.subagentSpec !== undefined) captured.modelSpec = subagentModelSpec(detail.subagentSpec)
    }
    return { compact: compactHeader(captured, this.redact), snapshot: { ...detail, snapshotSeq } }
  }

  checkpointRun(header: RunHeader, detail: RunDetail, headerFirst = false): Promise<RunHeader> {
    const { compact, snapshot } = this.captureSnapshot(header, detail)
    if (headerFirst) this.commitHeader(compact)
    return this.saveDetail(snapshot).then(() => headerFirst ? this.getHeader(compact.id) : this.commitHeader(compact))
  }

  saveHeader(header: RunHeader): RunHeader {
    return this.commitHeader(compactHeader(header, this.redact))
  }

  confirmSettlementNotification(runId: string, getSettledHeader?: () => RunHeader): void {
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
    const args = redactRunArgs(detail.args, this.redact, detail.argsRedacted)
    const sanitized: RunDetail = compactObj({
      id: detail.id,
      snapshotSeq: detail.snapshotSeq,
      error: detail.error !== undefined ? this.redact(detail.error) : undefined,
      result: detail.result !== undefined ? redactJsonValue(detail.result, this.redact) : undefined,
      liveOutput: detail.liveOutput !== undefined ? this.redact(detail.liveOutput) : undefined,
      description: detail.description,
      phases: detail.phases,
      script: detail.script !== undefined ? this.redact(detail.script) : undefined,
      dslVersion: detail.dslVersion,
      delegation: detail.delegation,
      receiptKeys: detail.receiptKeys,
      ...args,
      ...this.redactProgress(detail),
      subagentSpec:
        detail.subagentSpec !== undefined ? (redactJsonValue(detail.subagentSpec, this.redact) as RunDetail['subagentSpec']) : undefined,
      subagentMeta:
        detail.subagentMeta !== undefined ? (redactJsonValue(detail.subagentMeta, this.redact) as RunDetail['subagentMeta']) : undefined,
    })
    return this.details.write(sanitized)
  }

  async acceptAutomationRun(header: RunHeader, detail: RunDetail): Promise<void> {
    const { id } = header
    // Publish the delivery receipt to readers only after both the replay snapshot and the header are durable.
    const { compact, snapshot } = this.captureSnapshot(header, detail)
    let headerQueued = false
    try {
      await this.saveDetail(snapshot)
      this.ensureHydrated()
      this.kv.set(id, compact)
      headerQueued = true
      await this.kv.flush()
      this.headers.set(id, compact)
    } catch (error) {
      // Even if KV is no longer writable, recovery must never execute an unaccepted snapshot.
      const rollback = await Promise.allSettled([
        this.details.remove(id),
        ...(headerQueued ? [(async () => { this.kv.delete(id); await this.kv.flush() })()] : []),
      ])
      for (const item of rollback) {
        if (item.status === 'rejected') writeRedactedStderr(this.redact, `workflow ${id}: automation acceptance rollback failed`, item.reason)
      }
      throw error
    }
  }

  loadDetail(header: RunHeader): RunDetail {
    const detail = this.details.read(header.id)
    return detail === undefined ? { id: header.id } : detailWithCurrentSubagentFacts(header, detail)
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

    const unlinkTasks: Promise<void>[] = []
    for (const runId of victims) {
      const header = this.headers.get(runId)!
      this.kv.delete(runId)
      this.headers.delete(runId)
      this.takenOverBy.delete(runId)
      if (header.replayedFrom !== undefined && this.takenOverBy.get(header.replayedFrom) === runId) {
        this.takenOverBy.delete(header.replayedFrom)
      }
      const removed = this.details.remove(runId).catch(() => {})
      unlinkTasks.push(header.kind === 'workflow'
        ? removed.then(() => fsPromises.unlink(header.journalPath).catch(() => {}))
        : removed)
    }
    await Promise.all([this.kv.flush(), ...unlinkTasks])
    return [...victims]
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
    await this.details.flush()
    await this.kv.flush()
  }

  latestRunByPresetId(active: Iterable<ActiveRun> = []): Map<string, WorkflowPresetLastRun> {
    this.ensureHydrated()
    const latest = new Map<string, WorkflowPresetLastRun>()
    const consider = (header: RunHeader, live: boolean) => {
      if (header.kind !== 'workflow' || header.presetId === undefined) return
      const existing = latest.get(header.presetId)
      // A live run supersedes its persisted checkpoint even with the same creation time.
      if (!existing || header.createdAt > existing.createdAt || (live && header.createdAt === existing.createdAt)) {
        latest.set(header.presetId, presetLastRunOfHeader(header, !live))
      }
    }
    for (const header of this.headers.values()) consider(header, false)
    for (const run of active) consider(run.header, true)
    return latest
  }

  summaryOfHeader(header: RunHeader): WorkflowRunSummary {
    const summary = this.rawSummary(header)
    return header.kind === 'workflow' && header.receiptDigest !== undefined ? statusOnly(summary) : summary
  }

  private rawSummary(header: RunHeader): WorkflowRunSummary {
    const resumedByRunId = this.takenOverBy.get(header.id)
    const isInterrupted = header.status === 'failed' || header.status === 'aborted'
    const resumable = isInterrupted ? header.resumable === true && resumedByRunId === undefined : undefined
    const nonResumableCode =
      isInterrupted && resumable === false && resumedByRunId === undefined ? header.nonResumableCode : undefined
    const wf = header.kind === 'workflow' ? header : undefined
    return compactObj({
      id: header.id, name: header.name, conversationId: header.conversationId, kind: header.kind, source: header.source, guidance: header.guidance,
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
    const base = this.rawSummary(header)
    const { nodes, progress } = progressOf(header, detail)
    if (header.kind === 'workflow' && (header.receiptDigest !== undefined || detail.receiptKeys !== undefined)) {
      try {
        if (!this.checkReceipts) throw new HelmxError('platform_unavailable', '缺少回执读取端口', 503)
        this.checkReceipts(header, detail)
      } catch {
        return statusOnly({ ...base, nodes }, true)
      }
    }
    const argsRedacted = includeArgs && hasRedactedArgs(detail)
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
