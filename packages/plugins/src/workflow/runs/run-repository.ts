/**
 * runs/run-repository.ts — Single persistence truth for workflow & background subagent runs.
 *
 * Design:
 * - Compact `RunHeader` rows live in `ctx.kv('runs')` (one key per runId; O(1) SQLite row UPSERT,
 *   auto-redacted by PluginKvRegistry, zero 2 MiB whole-array doc ceiling, bounded memory footprint);
 * - Heavy `RunDetail` (`script`, `args`, `result`, full `nodes` with prompt/schema/output, `progress`
 *   logs, `subagentSpec`) lives lazily in `runs/<runId>.detail.json` with a 128-entry
 *   in-memory LRU cache — `listRuns()` and session projections perform ZERO disk I/O;
 * - Takeover tracking (`resumedByRunId`) is NEVER dual-written to storage: derived purely in memory
 *   from each header's single-key atomic `replayedFrom` field (`takenOverBy` reverse index),
 *   eliminating dual-write crash windows and 4-surface ghost probing.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import {
  compareCodeUnit,
  errorMessageOf,
  HelmxError,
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
import type { RunDetail, RunHeader, RunPhase } from './types.js'

export const REDACTED_VALUE_MARKER = '[REDACTED]'

/** Recursively check whether a JSON value contains SecretStash's `[REDACTED]` marker. */
export function containsRedactedMarker(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(REDACTED_VALUE_MARKER)
  if (value === null || typeof value !== 'object') return false
  const visited = new WeakSet<object>()
  const visit = (current: unknown): boolean => {
    if (typeof current === 'string') return current.includes(REDACTED_VALUE_MARKER)
    if (current === null || typeof current !== 'object') return false
    if (visited.has(current)) return false
    visited.add(current)
    if (Array.isArray(current)) {
      for (const item of current) {
        if (visit(item)) return true
      }
      return false
    }
    for (const v of Object.values(current as Record<string, unknown>)) {
      if (visit(v)) return true
    }
    return false
  }
  return visit(value)
}

const VALID_STATUSES: ReadonlySet<string> = new Set<WorkflowRunStatus>(['running', 'completed', 'failed', 'aborted'])
const VALID_PHASES: ReadonlySet<string> = new Set<RunPhase>(['running', 'suspended', 'cleanup_pending', 'settled'])
export const MAX_HEADER_NODES = 128
export const MAX_HEADER_PROGRESS = 64
const MAX_HEADER_PROMPT_CHARS = 256
const MAX_HEADER_TEXT_CHARS = 512
const MAX_HEADER_OUTPUT_PREVIEW_CHARS = 160
const MAX_DETAIL_TEXT_CHARS = 1024
const RESULT_PREVIEW_MAX_CHARS = 200
const DETAIL_LRU_CAP = 128

export type WorkflowKvStore<T = RunHeader> = PluginKvHandle<T>
export type AnyWorkflowKvStore = PluginKvHandle<RunHeader> | PluginKvHandle<unknown>

export function newRunId(): string {
  return `wf_${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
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
  if (typeof result === 'string') {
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
        if (trimmed !== '' && firstCodeLine === undefined) {
          firstCodeLine = trimmed.replace(/\s+/g, ' ')
        }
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
  const serialized = JSON.stringify(result) ?? String(result)
  return truncateText(serialized, maxChars)
}

/** Slim node for compact RunHeader / sessionDoc storage (strips schema/output; keeps redacted single-line outputPreview & bounded prompt/error/gate.output). */
export function slimNodeForHeader(
  node: WorkflowNodeState,
  redact?: (text: string) => string,
): WorkflowNodeState {
  const { schema: _s, output, streamOutput: _so, ...rest } = node
  const clean: WorkflowNodeState = redact
    ? (redactJsonValue(rest, redact) as WorkflowNodeState)
    : {
        ...rest,
        ...(rest.gate !== undefined ? { gate: { ...rest.gate } } : {}),
        ...(rest.worktree !== undefined ? { worktree: { ...rest.worktree } } : {}),
      }
  if (output !== undefined) {
    // Redact BEFORE truncating so secrets spanning the preview cap are never sliced in half.
    const safeOutput = redact
      ? (typeof output === 'string' ? redact(output) : redactJsonValue(output, redact))
      : output
    const preview = formatResultPreview(safeOutput, MAX_HEADER_OUTPUT_PREVIEW_CHARS)
    if (preview !== '') clean.outputPreview = preview
    else delete clean.outputPreview
  } else if (clean.outputPreview !== undefined) {
    const bounded = truncateText(clean.outputPreview.trim(), MAX_HEADER_OUTPUT_PREVIEW_CHARS)
    if (bounded !== '') clean.outputPreview = bounded
    else delete clean.outputPreview
  }
  if (clean.prompt !== undefined) clean.prompt = truncateText(clean.prompt, MAX_HEADER_PROMPT_CHARS)
  if (clean.error !== undefined) clean.error = truncateText(clean.error, MAX_HEADER_TEXT_CHARS)
  if (clean.gate !== undefined) {
    clean.gate = { ...clean.gate, output: truncateText(clean.gate.output, MAX_HEADER_TEXT_CHARS) }
  }
  return clean
}

function redactProgressEntry(
  entry: WorkflowProgressEntry,
  redact: (text: string) => string,
  maxTextChars?: number,
): WorkflowProgressEntry {
  const format = (text: string): string => {
    const clean = redact(text)
    return maxTextChars === undefined ? clean : truncateText(clean, maxTextChars)
  }
  return entry.kind === 'phase'
    ? { at: entry.at, kind: 'phase', index: entry.index, title: format(entry.title) }
    : { at: entry.at, kind: 'log', message: format(entry.message) }
}

export function slimProgressForHeader(
  progress: RunHeader['progress'],
  redact?: (text: string) => string,
): RunHeader['progress'] {
  if (progress === undefined || progress.length === 0) return undefined
  const applyRedact = redact ?? ((t: string) => t)
  return progress.slice(-MAX_HEADER_PROGRESS).map((entry) =>
    redactProgressEntry(entry, applyRedact, MAX_HEADER_PROMPT_CHARS),
  )
}

/** Redact & bound node for RunDetail persistence (single-pass redaction; preserves prompt/schema/output). */
export function redactNodeForDetail(node: WorkflowNodeState, redact: (text: string) => string): WorkflowNodeState {
  const clean = redactJsonValue(node, redact) as WorkflowNodeState
  if (clean.prompt !== undefined) clean.prompt = truncateText(clean.prompt, MAX_DETAIL_TEXT_CHARS)
  if (clean.error !== undefined) clean.error = truncateText(clean.error, MAX_DETAIL_TEXT_CHARS)
  if (clean.gate !== undefined) {
    clean.gate = { ...clean.gate, output: truncateText(clean.gate.output, MAX_DETAIL_TEXT_CHARS) }
  }
  return clean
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
      const page = hasMore ? keys.slice(0, limit) : keys
      const items = page.map((key) => {
        const entry = map.get(key)!
        return { key, value: structuredClone(entry.value), updatedAt: entry.updatedAt }
      })
      return {
        items,
        ...(hasMore && items.length > 0 ? { nextCursor: items[items.length - 1]!.key } : {}),
      }
    },
    clear: () => {
      map.clear()
    },
    flush: async () => {},
  }
}

function validateHeader(key: string, value: unknown): RunHeader {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header is not an object`, 500, { runId: key })
  }
  const r = value as Record<string, unknown>
  if (r['id'] !== key) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header id mismatch`, 500, { runId: key })
  }
  if (typeof r['name'] !== 'string') {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header name invalid`, 500, { runId: key })
  }
  if (r['kind'] !== 'workflow' && r['kind'] !== 'subagent') {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header kind invalid`, 500, { runId: key })
  }
  if (r['kind'] === 'subagent') {
    if (!Number.isInteger(r['conversationId']) || (r['conversationId'] as number) < 1) {
      throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header conversationId invalid`, 500, { runId: key })
    }
  } else if (
    r['conversationId'] !== undefined &&
    (!Number.isInteger(r['conversationId']) || (r['conversationId'] as number) < 1)
  ) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header conversationId invalid`, 500, { runId: key })
  }
  if (
    r['carrierConversationId'] !== undefined &&
    (!Number.isInteger(r['carrierConversationId']) || (r['carrierConversationId'] as number) < 1)
  ) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header carrierConversationId invalid`, 500, { runId: key })
  }
  if (r['nodeId'] !== undefined && !isValidNodeId(r['nodeId'])) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header nodeId invalid`, 500, { runId: key })
  }
  if (r['cwd'] !== undefined && (typeof r['cwd'] !== 'string' || r['cwd'].trim() === '')) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header cwd invalid`, 500, { runId: key })
  }
  if (r['profileId'] !== undefined && (typeof r['profileId'] !== 'string' || r['profileId'].trim() === '')) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header profileId invalid`, 500, { runId: key })
  }
  if (r['presetId'] !== undefined && (typeof r['presetId'] !== 'string' || r['presetId'].trim() === '')) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header presetId invalid`, 500, { runId: key })
  }
  if (r['presetName'] !== undefined && (typeof r['presetName'] !== 'string' || r['presetName'].trim() === '')) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header presetName invalid`, 500, { runId: key })
  }
  if (typeof r['status'] !== 'string' || !VALID_STATUSES.has(r['status'])) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header status invalid`, 500, { runId: key })
  }
  if (typeof r['phase'] !== 'string' || !VALID_PHASES.has(r['phase'])) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header phase invalid`, 500, { runId: key })
  }
  if (typeof r['createdAt'] !== 'number' || !Number.isFinite(r['createdAt'])) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header createdAt invalid`, 500, { runId: key })
  }
  if (typeof r['updatedAt'] !== 'number' || !Number.isFinite(r['updatedAt'])) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header updatedAt invalid`, 500, { runId: key })
  }
  if (r['settledAt'] !== undefined && (typeof r['settledAt'] !== 'number' || !Number.isFinite(r['settledAt']) || r['settledAt'] < 0)) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header settledAt invalid`, 500, { runId: key })
  }
  if (r['errorCode'] !== undefined && typeof r['errorCode'] !== 'string') {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header errorCode invalid`, 500, { runId: key })
  }
  if (r['resumable'] !== undefined && typeof r['resumable'] !== 'boolean') {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header resumable invalid`, 500, { runId: key })
  }
  if (r['nonResumableCode'] !== undefined && !isWorkflowNonResumableCode(r['nonResumableCode'])) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header nonResumableCode invalid`, 500, { runId: key })
  }
  if (r['kind'] === 'workflow' && (typeof r['journalPath'] !== 'string' || r['journalPath'] === '')) {
    throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header journalPath invalid`, 500, { runId: key })
  }
  if (r['skillSource'] !== undefined) {
    const s = r['skillSource']
    if (
      s === null ||
      typeof s !== 'object' ||
      Array.isArray(s) ||
      typeof (s as Record<string, unknown>)['skillId'] !== 'string' ||
      ((s as Record<string, unknown>)['skillId'] as string).trim() === '' ||
      typeof (s as Record<string, unknown>)['path'] !== 'string' ||
      ((s as Record<string, unknown>)['path'] as string).trim() === ''
    ) {
      throw new HelmxError('workflow_record_corrupt', `workflow run ${key} header skillSource invalid`, 500, { runId: key })
    }
  }
  return value as RunHeader
}

export function childIdsOfHeader(header: RunHeader): number[] {
  const ids = new Set<number>()
  for (const id of header.childConversationIds ?? []) ids.add(id)
  if (header.kind === 'subagent' && header.execution?.conversationId !== undefined) {
    ids.add(header.execution.conversationId)
  }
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
  /** Derived single-source reverse index: `oldRunId -> newRunId` built exclusively from `header.replayedFrom`. */
  private readonly takenOverBy = new Map<string, string>()
  /** Bounded LRU cache for lazy-loaded RunDetail files. */
  private readonly detailLru = new Map<string, RunDetail>()
  /** Per-run serialized async atomic detail write queue. */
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

  /** Clear cached header index so next access re-hydrates from KV (e.g. after a failed init flush). */
  invalidate(): void {
    this.hydrated = false
    this.headers.clear()
    this.takenOverBy.clear()
  }

  /** Hydrate all RunHeaders from `ctx.kv('runs')` via paginated listing (O(N) pure memory reads). */
  ensureHydrated(): void {
    if (this.hydrated) return
    this.headers.clear()
    this.takenOverBy.clear()
    let cursor: string | undefined
    for (;;) {
      let page: PluginKvListResult<unknown>
      try {
        page = this.kv.list({ limit: 1000, ...(cursor !== undefined ? { cursor } : {}) })
      } catch (error) {
        if (error instanceof HelmxError) throw error
        throw new HelmxError(
          'workflow_index_corrupt',
          `failed to list workflow runs from KV store: ${errorMessageOf(error)}`,
          500,
          { cause: errorMessageOf(error) },
        )
      }
      for (const item of page.items) {
        const header = validateHeader(item.key, item.value)
        this.headers.set(header.id, header)
        if (header.replayedFrom !== undefined) {
          this.takenOverBy.set(header.replayedFrom, header.id)
        }
      }
      if (
        typeof page.nextCursor !== 'string' ||
        page.nextCursor === '' ||
        page.nextCursor === cursor ||
        page.items.length === 0
      ) {
        break
      }
      cursor = page.nextCursor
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
    if (header === undefined) {
      throw new HelmxError('not_found', `workflow run ${runId} does not exist`, 404, { runId })
    }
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

  /** O(N_mem) lookup by (conversationId, parentToolCallId) with zero disk I/O. */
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

  /** Build a compact header snapshot safe for KV storage and persist atomically as one KV row. */
  saveHeader(header: RunHeader): void {
    this.ensureHydrated()
    const compactNodes =
      header.nodes !== undefined && header.nodes.length > 0
        ? header.nodes.slice(0, MAX_HEADER_NODES).map((n) => slimNodeForHeader(n, this.redact))
        : undefined
    const compactProgress = slimProgressForHeader(header.progress, this.redact)
    const compact: RunHeader = {
      ...header,
      ...(compactNodes !== undefined ? { nodes: compactNodes } : { nodes: undefined }),
      ...(compactProgress !== undefined ? { progress: compactProgress } : { progress: undefined }),
    }
    if (compact.nodes === undefined) delete compact.nodes
    if (compact.progress === undefined) delete compact.progress
    this.kv.set(compact.id, compact)
    this.headers.set(compact.id, compact)
    if (compact.replayedFrom !== undefined) {
      const had = this.takenOverBy.get(compact.replayedFrom)
      this.takenOverBy.set(compact.replayedFrom, compact.id)
      if (had !== compact.id) {
        const prior = this.headers.get(compact.replayedFrom)
        if (prior !== undefined) {
          this.onTakeoverUpdated?.(this.summaryOfHeader(prior))
        }
      }
    }
  }

  /** Atomically write heavy RunDetail to disk (serialized per run, non-blocking async fsync) and cache in bounded LRU. */
  saveDetail(detail: RunDetail): Promise<void> {
    const dir = this.runsDir()
    const target = this.detailPathFor(detail.id)
    const redactedArgs = detail.args !== undefined ? redactJsonValue(detail.args, this.redact) : undefined
    const argsRedacted =
      detail.argsRedacted === true ||
      (detail.args !== undefined && JSON.stringify(redactedArgs) !== JSON.stringify(detail.args))
    const sanitized: RunDetail = {
      id: detail.id,
      ...(detail.result !== undefined ? { result: redactJsonValue(detail.result, this.redact) } : {}),
      ...(detail.liveOutput !== undefined ? { liveOutput: this.redact(detail.liveOutput) } : {}),
      ...(detail.script !== undefined ? { script: this.redact(detail.script) } : {}),
      ...(redactedArgs !== undefined ? { args: redactedArgs } : {}),
      ...(argsRedacted ? { argsRedacted: true } : {}),
      ...(detail.nodes !== undefined ? { nodes: detail.nodes.map((n) => redactNodeForDetail(n, this.redact)) } : {}),
      ...(detail.progress !== undefined
        ? { progress: detail.progress.map((entry) => redactProgressEntry(entry, this.redact)) }
        : {}),
      ...(detail.subagentSpec !== undefined
        ? { subagentSpec: redactJsonValue(detail.subagentSpec, this.redact) as RunDetail['subagentSpec'] }
        : {}),
      ...(detail.subagentMeta !== undefined
        ? { subagentMeta: redactJsonValue(detail.subagentMeta, this.redact) as RunDetail['subagentMeta'] }
        : {}),
    }
    const payload = JSON.stringify(sanitized)
    this.cacheDetail(sanitized)

    const prev = this.detailWriteChains.get(detail.id) ?? Promise.resolve()
    const writeTask = prev.then(
      () => this.writeDetailFileAtomic(dir, target, detail.id, payload, sanitized),
      () => this.writeDetailFileAtomic(dir, target, detail.id, payload, sanitized),
    )
    const settled = writeTask.then(
      () => undefined,
      () => undefined,
    )
    this.detailWriteChains.set(detail.id, settled)
    void settled.finally(() => {
      if (this.detailWriteChains.get(detail.id) === settled) {
        this.detailWriteChains.delete(detail.id)
      }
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
      if (this.detailLru.get(runId) === cachedSnapshot) {
        this.detailLru.delete(runId)
      }
      await fsPromises.unlink(tmp).catch(() => {})
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      throw new HelmxError('io_error', `failed to write workflow detail ${target}: ${err.message}`, 500, {
        path: target,
        code: err.code,
      })
    }
  }

  /** Lazy-read RunDetail (LRU cache first, then disk; missing file returns minimal `{ id }`). */
  loadDetail(header: RunHeader): RunDetail {
    const cached = this.detailLru.get(header.id)
    if (cached !== undefined) {
      this.detailLru.delete(header.id)
      this.detailLru.set(header.id, cached)
      return cached
    }
    const path = this.detailPathFor(header.id)
    let raw: string
    try {
      raw = readFileSync(path, 'utf-8')
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return { id: header.id }
      throw new HelmxError('workflow_record_corrupt', `failed to read workflow detail ${path}: ${err.message}`, 500, {
        runId: header.id,
        path,
      })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new HelmxError('workflow_record_corrupt', `workflow detail ${path} is invalid JSON: ${errorMessageOf(error)}`, 500, {
        runId: header.id,
        path,
      })
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as Record<string, unknown>)['id'] !== header.id) {
      throw new HelmxError('workflow_record_corrupt', `workflow detail ${path} has corrupted shape or id mismatch`, 500, {
        runId: header.id,
        path,
      })
    }
    const detail = parsed as RunDetail
    if (
      detail.subagentSpec !== undefined &&
      detail.subagentSpec.nodeId !== undefined &&
      !isValidNodeId(detail.subagentSpec.nodeId)
    ) {
      throw new HelmxError('workflow_record_corrupt', `workflow detail ${path} has invalid subagentSpec.nodeId`, 500, {
        runId: header.id,
        path,
      })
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

  /** Cascade-remove settled terminal runs belonging to a deleted conversation (KV + memory indexes + detail/journal files). */
  private async purgeTerminalVictims(victims: readonly RunHeader[]): Promise<string[]> {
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

  async purgeConversationTerminalRuns(conversationId: number, excludeRunIds: ReadonlySet<string>): Promise<string[]> {
    this.ensureHydrated()
    const victims: RunHeader[] = []
    for (const header of this.headers.values()) {
      const owns =
        header.conversationId === conversationId ||
        (header.kind === 'workflow' && header.carrierConversationId === conversationId)
      if (!owns) continue
      if (excludeRunIds.has(header.id)) continue
      if (header.status === 'running' || header.phase !== 'settled') continue
      victims.push(header)
    }
    return this.purgeTerminalVictims(victims)
  }

  /**
   * Reconcile orphaned terminal runs whose bound conversations were deleted while `builtin:workflow`
   * was disabled or offline. Never touches standalone runs with no bound conversation IDs.
   */
  async purgeOrphanedTerminalRuns(
    isConversationAlive: (id: number) => boolean,
    excludeRunIds: ReadonlySet<string>,
  ): Promise<string[]> {
    this.ensureHydrated()
    const victims: RunHeader[] = []
    for (const header of this.headers.values()) {
      if (excludeRunIds.has(header.id)) continue
      if (header.status === 'running' || header.phase !== 'settled') continue
      const boundConvIds: number[] = []
      if (header.conversationId !== undefined) boundConvIds.push(header.conversationId)
      if (header.kind === 'workflow' && header.carrierConversationId !== undefined) {
        boundConvIds.push(header.carrierConversationId)
      }
      if (boundConvIds.length === 0) continue
      if (boundConvIds.every((cid) => !isConversationAlive(cid))) {
        victims.push(header)
      }
    }
    return this.purgeTerminalVictims(victims)
  }

  async flush(): Promise<void> {
    while (this.detailWriteChains.size > 0) {
      await Promise.allSettled([...this.detailWriteChains.values()])
    }
    await this.kv.flush()
  }

  /** Zero-IO O(N) aggregation of latest run per presetId from in-memory headers. */
  latestRunByPresetId(): Map<string, WorkflowPresetLastRun> {
    this.ensureHydrated()
    const latest = new Map<string, WorkflowPresetLastRun>()
    for (const header of this.headers.values()) {
      if (header.kind !== 'workflow' || header.presetId === undefined) continue
      const existing = latest.get(header.presetId)
      if (existing === undefined || header.createdAt > existing.createdAt) {
        latest.set(header.presetId, {
          id: header.id,
          status: header.status,
          createdAt: header.createdAt,
          updatedAt: header.updatedAt,
          ...(header.settledAt !== undefined ? { settledAt: header.settledAt } : {}),
          ...(header.resultPreview !== undefined ? { resultPreview: header.resultPreview } : {}),
          ...(header.error !== undefined ? { error: header.error } : {}),
        })
      }
    }
    return latest
  }

  /** Zero-IO compact summary derived purely from RunHeader + reverse takeover index. */
  summaryOfHeader(header: RunHeader): WorkflowRunSummary {
    const resumedByRunId = this.takenOverBy.get(header.id)
    const isInterrupted = header.status === 'failed' || header.status === 'aborted'
    const resumable = isInterrupted
      ? header.resumable === true && resumedByRunId === undefined
      : undefined
    const nonResumableCode =
      isInterrupted && resumable === false && resumedByRunId === undefined
        ? header.nonResumableCode
        : undefined
    return {
      id: header.id,
      name: header.name,
      ...(header.conversationId !== undefined ? { conversationId: header.conversationId } : {}),
      kind: header.kind,
      ...(header.kind === 'workflow' && header.runtime !== undefined ? { runtime: header.runtime } : {}),
      ...(header.kind === 'workflow' && header.savedName !== undefined ? { savedName: header.savedName } : {}),
      ...(header.kind === 'workflow' && header.presetId !== undefined ? { presetId: header.presetId } : {}),
      ...(header.kind === 'workflow' && header.presetName !== undefined ? { presetName: header.presetName } : {}),
      ...(header.kind === 'workflow' && header.skillSource !== undefined ? { skillSource: header.skillSource } : {}),
      ...(header.kind === 'workflow' && header.description !== undefined ? { description: header.description } : {}),
      ...(header.kind === 'workflow' && header.phases !== undefined ? { phases: header.phases } : {}),
      ...(header.kind === 'workflow' && header.carrierConversationId !== undefined
        ? { carrierConversationId: header.carrierConversationId }
        : {}),
      ...(header.kind === 'workflow' && header.nodeId !== undefined ? { nodeId: header.nodeId } : {}),
      ...(header.kind === 'workflow' && header.cwd !== undefined ? { cwd: header.cwd } : {}),
      ...(header.kind === 'workflow' && header.profileId !== undefined ? { profileId: header.profileId } : {}),
      ...(header.parentToolCallId !== undefined ? { parentToolCallId: header.parentToolCallId } : {}),
      status: header.status,
      createdAt: header.createdAt,
      updatedAt: header.updatedAt,
      ...(header.settledAt !== undefined ? { settledAt: header.settledAt } : {}),
      ...(header.error !== undefined ? { error: header.error } : {}),
      ...(header.errorCode !== undefined ? { errorCode: header.errorCode } : {}),
      ...(resumable !== undefined ? { resumable } : {}),
      ...(nonResumableCode !== undefined ? { nonResumableCode } : {}),
      ...(header.hasResult !== undefined ? { hasResult: header.hasResult } : {}),
      ...(header.resultPreview !== undefined ? { resultPreview: header.resultPreview } : {}),
      ...(header.nodes !== undefined ? { nodes: header.nodes } : {}),
      ...(header.progress !== undefined && header.progress.length > 0 ? { progress: header.progress } : {}),
      ...(header.replayedFrom !== undefined ? { replayedFrom: header.replayedFrom } : {}),
      ...(resumedByRunId !== undefined ? { resumedByRunId } : {}),
      ...(header.journalIoErrors !== undefined && header.journalIoErrors.length > 0
        ? { journalIoErrors: header.journalIoErrors }
        : {}),
    }
  }

  /** Full inspect summary combining RunHeader with lazy-loaded RunDetail (full result, args, nodes, timeline). */
  fullSummaryOf(header: RunHeader, detailOverride?: RunDetail): WorkflowRunSummary {
    const base = this.summaryOfHeader(header)
    const detail = detailOverride ?? this.loadDetail(header)
    const argsRedacted = detail.argsRedacted === true || containsRedactedMarker(detail.args)
    return {
      ...base,
      ...(detail.result !== undefined ? { result: detail.result } : {}),
      ...(detail.liveOutput !== undefined ? { liveOutput: detail.liveOutput } : {}),
      ...(detail.args !== undefined ? { args: detail.args } : {}),
      ...(argsRedacted ? { argsRedacted: true } : {}),
      ...(detail.nodes !== undefined && detail.nodes.length > 0 ? { nodes: detail.nodes } : {}),
      ...(detail.progress !== undefined && detail.progress.length > 0 ? { progress: detail.progress } : {}),
    }
  }
}
