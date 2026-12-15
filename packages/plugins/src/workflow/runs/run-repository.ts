/**
 * runs/run-repository.ts — Single persistence truth for workflow & background subagent runs:
 * compact `RunHeader` rows in `ctx.kv('runs')` + lazy `RunDetail` JSON on disk with 128-entry LRU.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import {
  compareCodeUnit,
  errorMessageOf,
  HelmxError,
  isAbsoluteTargetPath,
  isPlainObject,
  isValidNodeId,
  redactJsonValue,
  type PluginKvHandle,
  type PluginKvListOptions,
  type PluginKvListResult,
} from '@helmx/protocol'
import {
  isWorkflowNonResumableCode,
  type WorkflowNodeState,
  type WorkflowPresetLastRun,
  type WorkflowProgressEntry,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
} from '../../contracts.js'
import { listAllKvEntries } from '../../shared-helpers.js'
import type { DslWorkflowRunHeader, RunDetail, RunHeader, RunPhase } from './types.js'

export const REDACTED_VALUE_MARKER = '[REDACTED]'
export const MAX_HEADER_NODES = 128
export const MAX_HEADER_PROGRESS = 64

const VALID_STATUSES: ReadonlySet<string> = new Set<WorkflowRunStatus>(['running', 'completed', 'failed', 'aborted'])
const VALID_PHASES: ReadonlySet<string> = new Set<RunPhase>(['running', 'suspended', 'cleanup_pending', 'settled'])
const MAX_HEADER_PROMPT_CHARS = 256
const MAX_HEADER_TEXT_CHARS = 512
const MAX_HEADER_OUTPUT_PREVIEW_CHARS = 160
const MAX_DETAIL_TEXT_CHARS = 1024
const RESULT_PREVIEW_MAX_CHARS = 200
const DETAIL_LRU_CAP = 128

export type WorkflowKvStore<T = RunHeader> = PluginKvHandle<T>
export type AnyWorkflowKvStore = PluginKvHandle<RunHeader> | PluginKvHandle<unknown>

/** Strip `undefined`-valued own properties while preserving key order and exact object shape. */
export function compactObj<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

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

function cleanInlinePreviewText(text: string): string {
  return text
    .replace(/^\s*(?:[-*+>]|\d+\.)\s+/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function formatResultPreview(result: unknown, maxChars = RESULT_PREVIEW_MAX_CHARS): string {
  if (typeof result !== 'string') {
    return truncateText(JSON.stringify(result) ?? String(result), maxChars)
  }
  const stripped = result.replace(/<structured_output_contract>[\s\S]*?<\/structured_output_contract>/gi, '').trim()
  if (stripped === '') return ''
  let inFence = false
  let firstHeadingLine: string | undefined
  let firstCodeLine: string | undefined
  for (const raw of stripped.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      if (trimmed !== '' && firstCodeLine === undefined) firstCodeLine = trimmed.replace(/\s+/g, ' ')
      continue
    }
    if (trimmed === '' || /^[-=_*#]{2,}$/.test(trimmed)) continue
    const headingMatch = /^\s*#{1,6}(?:\s+(.*))?$/.exec(trimmed)
    if (headingMatch !== null) {
      const headingClean = cleanInlinePreviewText(headingMatch[1] ?? '')
      if (headingClean !== '' && !/^[-=_*#]{2,}$/.test(headingClean) && firstHeadingLine === undefined) {
        firstHeadingLine = headingClean
      }
      continue
    }
    const cleaned = cleanInlinePreviewText(raw)
    if (cleaned === '' || /^[-=_*#]{2,}$/.test(cleaned)) continue
    return truncateText(cleaned, maxChars)
  }
  const fallback = firstHeadingLine ?? firstCodeLine ?? ''
  return fallback === '' ? '' : truncateText(fallback, maxChars)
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
  const clean: WorkflowNodeState = redact
    ? (redactJsonValue(rest, redact) as WorkflowNodeState)
    : compactObj({
        ...rest,
        gate: rest.gate !== undefined ? { ...rest.gate } : undefined,
        worktree: rest.worktree !== undefined ? { ...rest.worktree } : undefined,
      })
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
  if (r['carrierConversationId'] !== undefined && !isPosInt(r['carrierConversationId'])) fail('carrierConversationId invalid')
  if (r['nodeId'] !== undefined && !isValidNodeId(r['nodeId'])) fail('nodeId invalid')
  for (const field of ['cwd', 'profileId', 'presetId', 'presetName']) {
    if (r[field] !== undefined && !isNonEmptyStr(r[field])) fail(`${field} invalid`)
  }
  if (typeof r['status'] !== 'string' || !VALID_STATUSES.has(r['status'])) fail('status invalid')
  if (typeof r['phase'] !== 'string' || !VALID_PHASES.has(r['phase'])) fail('phase invalid')
  if (!isFiniteNum(r['createdAt'])) fail('createdAt invalid')
  if (!isFiniteNum(r['updatedAt'])) fail('updatedAt invalid')
  if (r['settledAt'] !== undefined && (!isFiniteNum(r['settledAt']) || (r['settledAt'] as number) < 0)) fail('settledAt invalid')
  if (r['errorCode'] !== undefined && typeof r['errorCode'] !== 'string') fail('errorCode invalid')
  if (r['resumable'] !== undefined && typeof r['resumable'] !== 'boolean') fail('resumable invalid')
  if (r['nonResumableCode'] !== undefined && !isWorkflowNonResumableCode(r['nonResumableCode'])) fail('nonResumableCode invalid')
  if (r['kind'] === 'workflow' && (typeof r['journalPath'] !== 'string' || r['journalPath'] === '')) fail('journalPath invalid')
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
  private readonly headers = new Map<string, RunHeader>()
  private readonly takenOverBy = new Map<string, string>()
  private readonly detailLru = new Map<string, RunDetail>()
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
    let entries: Array<{ key: string; value: unknown }>
    try {
      entries = listAllKvEntries(this.kv as PluginKvHandle<unknown>)
    } catch (error) {
      if (error instanceof HelmxError) throw error
      throw new HelmxError('workflow_index_corrupt', `failed to list workflow runs from KV store: ${errorMessageOf(error)}`, 500, {
        cause: errorMessageOf(error),
      })
    }
    for (const item of entries) {
      const header = validateHeader(item.key, item.value)
      this.headers.set(header.id, header)
      if (header.replayedFrom !== undefined) this.takenOverBy.set(header.replayedFrom, header.id)
    }
    this.hydrated = true
  }

  listHeaders(): RunHeader[] {
    this.ensureHydrated()
    return [...this.headers.values()].sort((a, b) => b.createdAt - a.createdAt)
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

  saveHeader(header: RunHeader): void {
    this.ensureHydrated()
    const compact: RunHeader = compactObj({
      ...header,
      nodes:
        header.nodes !== undefined && header.nodes.length > 0
          ? header.nodes.slice(0, MAX_HEADER_NODES).map((n) => slimNodeForHeader(n, this.redact))
          : undefined,
      progress: slimProgressForHeader(header.progress, this.redact),
    })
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
  }

  saveDetail(detail: RunDetail): Promise<void> {
    const dir = this.runsDir()
    const target = this.detailPathFor(detail.id)
    const redactedArgs = detail.args !== undefined ? redactJsonValue(detail.args, this.redact) : undefined
    const argsRedacted =
      detail.argsRedacted === true || (detail.args !== undefined && JSON.stringify(redactedArgs) !== JSON.stringify(detail.args))
    const sanitized: RunDetail = compactObj({
      id: detail.id,
      result: detail.result !== undefined ? redactJsonValue(detail.result, this.redact) : undefined,
      liveOutput: detail.liveOutput !== undefined ? this.redact(detail.liveOutput) : undefined,
      script: detail.script !== undefined ? this.redact(detail.script) : undefined,
      args: redactedArgs,
      argsRedacted: argsRedacted ? true : undefined,
      nodes: detail.nodes !== undefined ? detail.nodes.map((n) => redactNodeForDetail(n, this.redact)) : undefined,
      progress: detail.progress !== undefined ? detail.progress.map((e) => redactProgressEntry(e, this.redact)) : undefined,
      subagentSpec:
        detail.subagentSpec !== undefined ? (redactJsonValue(detail.subagentSpec, this.redact) as RunDetail['subagentSpec']) : undefined,
      subagentMeta:
        detail.subagentMeta !== undefined ? (redactJsonValue(detail.subagentMeta, this.redact) as RunDetail['subagentMeta']) : undefined,
    })
    const payload = JSON.stringify(sanitized)
    this.cacheDetail(sanitized)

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
      if (this.detailLru.get(runId) === cachedSnapshot) this.detailLru.delete(runId)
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
      return cached
    }
    const path = this.detailPathFor(header.id)
    const fail: (message: string) => never = (message) => {
      throw new HelmxError('workflow_record_corrupt', message, 500, { runId: header.id, path })
    }
    let raw: string
    try {
      raw = readFileSync(path, 'utf-8')
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return { id: header.id }
      fail(`failed to read workflow detail ${path}: ${err.message}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      fail(`workflow detail ${path} is invalid JSON: ${errorMessageOf(error)}`)
    }
    if (!isPlainObject(parsed) || parsed['id'] !== header.id) {
      fail(`workflow detail ${path} has corrupted shape or id mismatch`)
    }
    const detail = parsed as unknown as RunDetail
    if (detail.subagentSpec?.nodeId !== undefined && !isValidNodeId(detail.subagentSpec.nodeId)) {
      fail(`workflow detail ${path} has invalid subagentSpec.nodeId`)
    }
    this.cacheDetail(detail)
    return detail
  }

  private cacheDetail(detail: RunDetail): void {
    this.detailLru.delete(detail.id)
    this.detailLru.set(detail.id, detail)
    if (this.detailLru.size > DETAIL_LRU_CAP) {
      const oldest = this.detailLru.keys().next().value
      if (oldest !== undefined) this.detailLru.delete(oldest)
    }
  }

  private async purgeMatchingTerminalRuns(
    excludeRunIds: ReadonlySet<string>,
    shouldPurge: (header: RunHeader) => boolean,
  ): Promise<string[]> {
    this.ensureHydrated()
    const victims: RunHeader[] = []
    for (const header of this.headers.values()) {
      if (excludeRunIds.has(header.id) || header.status === 'running' || header.phase !== 'settled') continue
      if (shouldPurge(header)) victims.push(header)
    }
    if (victims.length === 0) return []

    const purgedIds: string[] = []
    const unlinkTasks: Promise<void>[] = []
    for (const header of victims) {
      const runId = header.id
      purgedIds.push(runId)
      this.kv.delete(runId)
      this.headers.delete(runId)
      this.detailLru.delete(runId)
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
      id: header.id, name: header.name, conversationId: header.conversationId, kind: header.kind,
      runtime: wf?.runtime, savedName: wf?.savedName, presetId: wf?.presetId, presetName: wf?.presetName,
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

  fullSummaryOf(header: RunHeader, detailOverride?: RunDetail): WorkflowRunSummary {
    const base = this.summaryOfHeader(header)
    const detail = detailOverride ?? this.loadDetail(header)
    const argsRedacted = detail.argsRedacted === true || containsRedactedMarker(detail.args)
    return compactObj({
      ...base,
      result: detail.result,
      liveOutput: detail.liveOutput,
      args: detail.args,
      argsRedacted: argsRedacted ? true : undefined,
      nodes: detail.nodes !== undefined && detail.nodes.length > 0 ? detail.nodes : base.nodes,
      progress: detail.progress !== undefined && detail.progress.length > 0 ? detail.progress : base.progress,
    })
  }
}
