/**
 * Pure boundary parsers and text formatting helpers for builtin:workflow UI
 * (zero React/DOM dependencies; strict validation at every external boundary).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { extractSchemaFormFields, formatModelShortName } from '@helmx/plugin-client'
import type { ConversationEntry, ConversationSummary, ToolViewProps } from '@helmx/protocol/browser'
import type {
  WorkflowPresetHealthStatus,
  WorkflowPresetLastRun,
  WorkflowPresetView,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from '../../contracts-types.js'
import {
  buildWorkflowEditRequestLines,
  libArgsInvalidJson,
} from './copy.js'

// ---------------------------------------------------------------------------
// Text & formatting primitives
// ---------------------------------------------------------------------------

export function asPlainRecord(source: unknown): Record<string, unknown> | undefined {
  return source !== null && typeof source === 'object' && !Array.isArray(source)
    ? (source as Record<string, unknown>)
    : undefined
}

export function inspectString(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed !== '' ? trimmed : undefined
}

export function inputString(input: unknown, key: string): string | undefined {
  const rec = asPlainRecord(input)
  return rec !== undefined ? inspectString(rec, key) : undefined
}

export function firstLineOf(text: string, maxChars = 120): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (line.length <= maxChars) return line
  return `${line.slice(0, Math.max(1, maxChars - 1))}…`
}

export function stripStructuredOutputContract(text: string): string {
  return text.replace(/<structured_output_contract>[\s\S]*?<\/structured_output_contract>/gi, '').trim()
}

export function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractCleanPreviewLine(text: string, maxChars = 100): string {
  const stripped = stripStructuredOutputContract(text)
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
      const headingClean = cleanInlineMarkdown(headingMatch[1] ?? '')
      if (headingClean !== '' && !/^[-=_*#]{2,}$/.test(headingClean) && firstHeadingLine === undefined) {
        firstHeadingLine = headingClean
      }
      continue
    }
    const cleaned = cleanInlineMarkdown(raw)
    if (cleaned === '' || /^[-=_*#]{2,}$/.test(cleaned)) continue
    return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
  }
  const fallback = firstHeadingLine ?? firstCodeLine ?? ''
  if (fallback === '') return ''
  return fallback.length <= maxChars ? fallback : `${fallback.slice(0, Math.max(1, maxChars - 1))}…`
}

export function stringifyPretty(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function formatShortModelName(model: string | undefined): string | undefined {
  const short = formatModelShortName(model)
  return short !== '' ? short : undefined
}

export function isPlaceholderRunName(name: string | undefined, runId?: string): boolean {
  if (name === undefined) return true
  const t = name.trim()
  if (t === '') return true
  if (runId !== undefined && t === runId) return true
  return /^wf_[0-9a-zA-Z_-]+$/.test(t) || /^subagent(?::[^\s]+)?$/i.test(t)
}

export function isPlaceholderNodeLabel(label: string | undefined): boolean {
  if (label === undefined) return true
  const t = label.trim()
  if (t === '') return true
  return /^(?:agent|action|subagent)(?:-\d+|:[^\s]+)?$/i.test(t) || /^wf_[0-9a-zA-Z_-]+$/.test(t)
}

export function isPlaceholderSubagentTitle(title: string | undefined, conversationId: number): boolean {
  if (title === undefined) return true
  const t = title.trim()
  if (t === '') return true
  const escaped = String(conversationId)
  return new RegExp(`^(?:subagent|子代理|子会话)\\s*#?${escaped}$`, 'i').test(t) || t === 'Subagent' || t === '子代理'
}

export function summarizeJsonPreview(value: unknown, maxChars = 120): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return extractCleanPreviewLine(value, maxChars)
  try {
    const serialized = JSON.stringify(value) ?? String(value)
    return serialized.length <= maxChars ? serialized : `${serialized.slice(0, Math.max(1, maxChars - 1))}…`
  } catch {
    return firstLineOf(String(value), maxChars)
  }
}

// ---------------------------------------------------------------------------
// Subagent tool presentationMeta parser
// ---------------------------------------------------------------------------

export interface SubagentExecutionInfo {
  nodeId?: string
  conversationId?: number
  executionId?: string
  effectiveCwd?: string
  worktree?: { path: string; branch: string; id?: string; baseCommit?: string }
  runId?: string
  background?: boolean
  status?: string
}

export function readToolPresentationMeta(props: Pick<ToolViewProps, 'presentationMeta'>): Readonly<Record<string, unknown>> | undefined {
  return asPlainRecord(props.presentationMeta)
}

export function parseSubagentExecutionInfo(presentationMeta: unknown): SubagentExecutionInfo | undefined {
  const envelope = asPlainRecord(presentationMeta)
  if (envelope === undefined) return undefined
  if (envelope['execution'] === undefined && envelope['runId'] === undefined) return undefined
  const info: SubagentExecutionInfo = {}
  const exec = asPlainRecord(envelope['execution'])
  if (exec !== undefined) {
    const nodeId = inspectString(exec, 'nodeId')
    if (nodeId !== undefined) info.nodeId = nodeId
    const convId = exec['conversationId']
    if (typeof convId === 'number' && Number.isSafeInteger(convId) && convId > 0) info.conversationId = convId
    const executionId = inspectString(exec, 'executionId')
    if (executionId !== undefined) info.executionId = executionId
    const effectiveCwd = inspectString(exec, 'effectiveCwd')
    if (effectiveCwd !== undefined) info.effectiveCwd = effectiveCwd
    const wt = asPlainRecord(exec['worktree'])
    if (wt !== undefined && typeof wt['path'] === 'string' && wt['path'] !== '' && typeof wt['branch'] === 'string') {
      const id = inspectString(wt, 'id')
      const baseCommit = inspectString(wt, 'baseCommit')
      info.worktree = {
        path: wt['path'],
        branch: wt['branch'],
        ...(id !== undefined ? { id } : {}),
        ...(baseCommit !== undefined ? { baseCommit } : {}),
      }
    }
  }
  const runId = inspectString(envelope, 'runId')
  if (runId !== undefined) info.runId = runId
  if (typeof envelope['background'] === 'boolean') info.background = envelope['background']
  const status = inspectString(envelope, 'status')
  if (status !== undefined) info.status = status

  return info.conversationId !== undefined ||
    info.executionId !== undefined ||
    info.worktree !== undefined ||
    info.runId !== undefined
    ? info
    : undefined
}

// ---------------------------------------------------------------------------
// Background settlement report parser
// ---------------------------------------------------------------------------

export type BackgroundReportKind = 'subagent_report' | 'workflow_report'
export type BackgroundReportStatus = 'completed' | 'failed' | 'aborted'

export interface BackgroundReportOtherTask {
  runId: string
  name: string
  kind: string
}

export interface BackgroundReportView {
  invalid: false
  kind: BackgroundReportKind
  runId: string
  name?: string
  status: BackgroundReportStatus
  createdAt?: number
  hasResult: boolean
  result: unknown
  error: string | undefined
  executionConversationId: number | undefined
  otherRunningTasks: BackgroundReportOtherTask[]
  rawText: string
}

export interface BackgroundReportInvalidView {
  invalid: true
  createdAt?: number
  rawText: string
}

export type BackgroundReportParse = BackgroundReportView | BackgroundReportInvalidView

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'aborted'])

function isSafePositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function extractEntryCreatedAt(entry: ConversationEntry, data: Record<string, unknown> | undefined): number | undefined {
  if (typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) && entry.createdAt > 0) return entry.createdAt
  const raw = data?.['createdAt']
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  return undefined
}

/** Shared invalid-shape fallback for report / steer entries: raw text plus the entry's own createdAt only. */
function invalidTraceEntry(entry: ConversationEntry): BackgroundReportInvalidView {
  const rec = asPlainRecord(entry.data)
  const text = typeof rec?.['text'] === 'string' ? rec['text'] : ''
  const createdAt = extractEntryCreatedAt(entry, rec)
  return {
    invalid: true,
    ...(createdAt !== undefined ? { createdAt } : {}),
    rawText: text,
  }
}

export function parseBackgroundReportEntry(entry: ConversationEntry): BackgroundReportParse {
  const d = asPlainRecord(entry.data)
  if (d === undefined || typeof d['text'] !== 'string') return invalidTraceEntry(entry)
  const createdAt = extractEntryCreatedAt(entry, d)
  const m = asPlainRecord(d['meta'])
  if (m === undefined) return invalidTraceEntry(entry)
  const kind: BackgroundReportKind | undefined =
    m['kind'] === 'subagent_report' || m['kind'] === 'workflow_report' ? m['kind'] : undefined
  const backgroundRunId = inspectString(m, 'backgroundRunId')
  if (kind === undefined || backgroundRunId === undefined) return invalidTraceEntry(entry)

  const r = asPlainRecord(m['report'])
  if (r === undefined) return invalidTraceEntry(entry)
  if (r['runId'] !== backgroundRunId) return invalidTraceEntry(entry)
  if (typeof r['status'] !== 'string' || !TERMINAL_STATUSES.has(r['status'])) return invalidTraceEntry(entry)
  if (r['name'] !== undefined && typeof r['name'] !== 'string') return invalidTraceEntry(entry)
  if (r['error'] !== undefined && typeof r['error'] !== 'string') return invalidTraceEntry(entry)
  const rawName = typeof r['name'] === 'string' ? r['name'].trim() : ''
  const name = rawName !== '' && !isPlaceholderRunName(rawName, backgroundRunId) ? rawName : undefined

  let executionConversationId: number | undefined
  if (r['execution'] !== undefined) {
    const exec = asPlainRecord(r['execution'])
    if (exec === undefined) return invalidTraceEntry(entry)
    if (exec['conversationId'] !== undefined) {
      if (!isSafePositiveInt(exec['conversationId'])) return invalidTraceEntry(entry)
      executionConversationId = exec['conversationId']
    }
  }

  const otherRunningTasks: BackgroundReportOtherTask[] = []
  if (r['otherRunningTasks'] !== undefined) {
    if (!Array.isArray(r['otherRunningTasks'])) return invalidTraceEntry(entry)
    for (const item of r['otherRunningTasks']) {
      const t = asPlainRecord(item)
      if (t === undefined || typeof t['runId'] !== 'string' || typeof t['name'] !== 'string' || typeof t['kind'] !== 'string') {
        return invalidTraceEntry(entry)
      }
      otherRunningTasks.push({ runId: t['runId'], name: t['name'], kind: t['kind'] })
    }
  }

  return {
    invalid: false,
    kind,
    runId: backgroundRunId,
    ...(name !== undefined ? { name } : {}),
    status: r['status'] as BackgroundReportStatus,
    ...(createdAt !== undefined ? { createdAt } : {}),
    hasResult: Object.hasOwn(r, 'result'),
    result: r['result'],
    error: typeof r['error'] === 'string' ? r['error'] : undefined,
    executionConversationId,
    otherRunningTasks,
    rawText: d['text'],
  }
}

export function isBackgroundReportDefaultOpen(view: BackgroundReportParse): boolean {
  return view.invalid || view.status === 'failed' || view.status === 'aborted'
}

export function backgroundReportPreview(view: BackgroundReportView, maxChars = 120): string {
  if ((view.status === 'failed' || view.status === 'aborted') && view.error !== undefined && view.error.trim() !== '') {
    return extractCleanPreviewLine(view.error, maxChars)
  }
  if (!view.hasResult) return ''
  return summarizeJsonPreview(view.result, maxChars)
}

// ---------------------------------------------------------------------------
// Subagent steer parser
// ---------------------------------------------------------------------------

export interface SubagentSteerView {
  invalid: false
  runId: string
  guidance: string
  parentConversationId?: number
  callerConversationId?: number
  createdAt?: number
  rawText: string
}

export interface SubagentSteerInvalidView {
  invalid: true
  createdAt?: number
  rawText: string
}

export type SubagentSteerParse = SubagentSteerView | SubagentSteerInvalidView

export function parseSubagentSteerEntry(entry: ConversationEntry): SubagentSteerParse {
  const d = asPlainRecord(entry.data)
  if (d === undefined || typeof d['text'] !== 'string') return invalidTraceEntry(entry)
  const createdAt = extractEntryCreatedAt(entry, d)
  const m = asPlainRecord(d['meta'])
  if (m === undefined || m['kind'] !== 'subagent_steer') return invalidTraceEntry(entry)
  const runId = inspectString(m, 'runId')
  const steer = asPlainRecord(m['steer'])
  if (runId === undefined || steer === undefined || steer['runId'] !== runId) return invalidTraceEntry(entry)
  const guidance = inspectString(steer, 'guidance')
  if (guidance === undefined) return invalidTraceEntry(entry)

  let parentConversationId: number | undefined
  if (steer['parentConversationId'] !== undefined) {
    if (!isSafePositiveInt(steer['parentConversationId'])) return invalidTraceEntry(entry)
    parentConversationId = steer['parentConversationId']
  }
  let callerConversationId: number | undefined
  if (steer['callerConversationId'] !== undefined) {
    if (!isSafePositiveInt(steer['callerConversationId'])) return invalidTraceEntry(entry)
    callerConversationId = steer['callerConversationId']
  }

  return {
    invalid: false,
    runId,
    guidance,
    ...(parentConversationId !== undefined ? { parentConversationId } : {}),
    ...(callerConversationId !== undefined ? { callerConversationId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    rawText: d['text'],
  }
}

export function subagentSteerPreview(view: SubagentSteerView, maxChars = 120): string {
  return extractCleanPreviewLine(view.guidance, maxChars)
}

// ---------------------------------------------------------------------------
// Workflow library & resume_failed parsers
// ---------------------------------------------------------------------------

export interface SavedWorkflowView {
  name: string
  path?: string
  runtime?: 'workflow' | 'node'
  updatedAt: number
  size: number
  metadataError?: string
  description?: string
  whenToUse?: string
  phases?: Array<{ title: string; detail?: string; model?: string }>
  inputSchema?: Record<string, unknown>
}

export interface SavedWorkflowDetailView extends SavedWorkflowView {
  script: string
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseSavedWorkflowEntry(item: unknown): SavedWorkflowView | undefined {
  const rec = asPlainRecord(item)
  if (rec === undefined) return undefined
  const name = inspectString(rec, 'name')
  if (name === undefined || !nonNegativeInteger(rec['updatedAt']) || !nonNegativeInteger(rec['size'])) return undefined
  let phases: Array<{ title: string; detail?: string; model?: string }> | undefined
  if (rec['phases'] !== undefined) {
    if (!Array.isArray(rec['phases'])) return undefined
    const list: Array<{ title: string; detail?: string; model?: string }> = []
    for (const p of rec['phases']) {
      const pr = asPlainRecord(p)
      const title = pr !== undefined ? inspectString(pr, 'title') : undefined
      if (pr === undefined || title === undefined) return undefined
      const detail = inspectString(pr, 'detail')
      const model = inspectString(pr, 'model')
      list.push({ title, ...(detail !== undefined ? { detail } : {}), ...(model !== undefined ? { model } : {}) })
    }
    if (list.length > 0) phases = list
  }
  const path = inspectString(rec, 'path')
  const runtime = rec['runtime'] === 'workflow' || rec['runtime'] === 'node' ? rec['runtime'] : undefined
  const metadataError = inspectString(rec, 'metadataError')
  const description = inspectString(rec, 'description')
  const whenToUse = inspectString(rec, 'whenToUse')
  const inputSchema = asPlainRecord(rec['inputSchema'])
  return {
    name,
    updatedAt: rec['updatedAt'],
    size: rec['size'],
    ...(path !== undefined ? { path } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(metadataError !== undefined ? { metadataError } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    ...(phases !== undefined ? { phases } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
  }
}

export function parseSavedWorkflowList(raw: unknown): SavedWorkflowView[] | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined || !Array.isArray(rec['workflows'])) return undefined
  const out: SavedWorkflowView[] = []
  for (const item of rec['workflows']) {
    const entry = parseSavedWorkflowEntry(item)
    if (entry === undefined) return undefined
    out.push(entry)
  }
  return out
}

export function parseWorkflowDetail(raw: unknown): SavedWorkflowDetailView | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const wf = asPlainRecord(rec['workflow'])
  const entry = parseSavedWorkflowEntry(wf)
  if (entry === undefined || typeof wf?.['script'] !== 'string' || wf['script'] === '') return undefined
  return { ...entry, script: wf['script'] }
}

export function parseWorkflowSaveResult(
  raw: unknown,
): { created: boolean; workflow: SavedWorkflowView } | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined || typeof rec['created'] !== 'boolean') return undefined
  const workflow = parseSavedWorkflowEntry(rec['workflow'])
  if (workflow === undefined) return undefined
  return { created: rec['created'], workflow }
}

export function parseWorkflowArgsInput(
  text: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): { ok: true; args?: unknown } | { ok: false; error: string } {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: true }
  try {
    return { ok: true, args: JSON.parse(trimmed) as unknown }
  } catch (error) {
    return { ok: false, error: libArgsInvalidJson(error instanceof Error ? error.message : String(error), locale) }
  }
}

export function filterSavedWorkflows(items: ReadonlyArray<SavedWorkflowView>, query: string): SavedWorkflowView[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...items]
  return items.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      (item.description ?? '').toLowerCase().includes(q) ||
      (item.whenToUse ?? '').toLowerCase().includes(q),
  )
}

export function buildWorkflowRunTargetOptions(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'updatedAt' | 'title' | 'profileId'>>,
): Array<{ value: string; label: string }> {
  return conversations
    .filter((c) => c.parentConversationId === undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 50)
    .map((c) => ({
      value: String(c.id),
      label: `#${c.id} ${c.title && c.title !== '' ? c.title : c.profileId}`.slice(0, 40),
    }))
}

export function buildWorkflowEditRequest(
  name: string,
  detail?: { description?: string },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const desc = detail?.description !== undefined ? firstLineOf(detail.description, 120) : undefined
  return buildWorkflowEditRequestLines(name, desc, locale).join('\n')
}

export function parseResumeFailedResult(raw: unknown): { resumedCount: number; skippedCount: number } | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined || !Array.isArray(rec['resumed']) || !Array.isArray(rec['skipped'])) return undefined
  for (const item of rec['resumed']) {
    const r = asPlainRecord(item)
    if (r === undefined || typeof r['id'] !== 'string' || r['id'] === '') return undefined
  }
  for (const item of rec['skipped']) {
    const s = asPlainRecord(item)
    if (s === undefined || typeof s['runId'] !== 'string' || typeof s['reason'] !== 'string') return undefined
  }
  return { resumedCount: rec['resumed'].length, skippedCount: rec['skipped'].length }
}

const VALID_RUN_STATUSES = new Set(['running', 'completed', 'failed', 'aborted'])

export function parseWorkflowRunSummary(raw: unknown): WorkflowRunSummary | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  if (typeof rec['id'] !== 'string' || rec['id'] === '') return undefined
  if (typeof rec['name'] !== 'string') return undefined
  if (typeof rec['status'] !== 'string' || !VALID_RUN_STATUSES.has(rec['status'])) return undefined
  if (typeof rec['createdAt'] !== 'number' || typeof rec['updatedAt'] !== 'number') return undefined
  return rec as unknown as WorkflowRunSummary
}

export function parseWorkflowRunList(raw: unknown): WorkflowRunSummary[] | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined || !Array.isArray(rec['runs'])) return undefined
  const out: WorkflowRunSummary[] = []
  for (const item of rec['runs']) {
    const parsed = parseWorkflowRunSummary(item)
    if (parsed === undefined) return undefined
    out.push(parsed)
  }
  return out
}

export function parseWorkflowRunResult(raw: unknown): WorkflowRunSummary | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  return parseWorkflowRunSummary(rec['run'])
}

export function filterWorkflowRuns(runs: ReadonlyArray<WorkflowRunSummary>, query: string): WorkflowRunSummary[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...runs]
  return runs.filter((run) => {
    const convText = run.conversationId !== undefined ? `#${run.conversationId}` : ''
    const skillText =
      run.skillSource !== undefined ? `${run.skillSource.skillId}/${run.skillSource.path}`.toLowerCase() : ''
    return (
      run.id.toLowerCase().includes(q) ||
      run.name.toLowerCase().includes(q) ||
      (run.savedName ?? '').toLowerCase().includes(q) ||
      (run.presetName ?? '').toLowerCase().includes(q) ||
      (run.presetId ?? '').toLowerCase().includes(q) ||
      skillText.includes(q) ||
      (run.cwd ?? '').toLowerCase().includes(q) ||
      (run.nodeId ?? '').toLowerCase().includes(q) ||
      (run.profileId ?? '').toLowerCase().includes(q) ||
      (run.error ?? '').toLowerCase().includes(q) ||
      convText.includes(q)
    )
  })
}

const VALID_PRESET_HEALTH_STATUSES = new Set<WorkflowPresetHealthStatus>([
  'ok',
  'missing_workflow',
  'metadata_error',
  'invalid_args',
])

export function parseWorkflowPresetView(raw: unknown): WorkflowPresetView | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const id = inspectString(rec, 'id')
  const name = inspectString(rec, 'name')
  const workflowName = inspectString(rec, 'workflowName')
  if (
    id === undefined ||
    name === undefined ||
    workflowName === undefined ||
    typeof rec['createdAt'] !== 'number' ||
    typeof rec['updatedAt'] !== 'number'
  ) {
    return undefined
  }
  const healthRec = asPlainRecord(rec['health'])
  const healthStatus =
    healthRec !== undefined &&
    typeof healthRec['status'] === 'string' &&
    VALID_PRESET_HEALTH_STATUSES.has(healthRec['status'] as WorkflowPresetHealthStatus)
      ? (healthRec['status'] as WorkflowPresetHealthStatus)
      : 'ok'
  const healthMessage = healthRec !== undefined ? inspectString(healthRec, 'message') : undefined

  let lastRun: WorkflowPresetLastRun | undefined
  const lastRunRec = asPlainRecord(rec['lastRun'])
  if (
    lastRunRec !== undefined &&
    typeof lastRunRec['id'] === 'string' &&
    lastRunRec['id'] !== '' &&
    typeof lastRunRec['status'] === 'string' &&
    VALID_RUN_STATUSES.has(lastRunRec['status']) &&
    typeof lastRunRec['createdAt'] === 'number' &&
    typeof lastRunRec['updatedAt'] === 'number'
  ) {
    lastRun = {
      id: lastRunRec['id'],
      status: lastRunRec['status'] as WorkflowRunStatus,
      createdAt: lastRunRec['createdAt'],
      updatedAt: lastRunRec['updatedAt'],
      ...(typeof lastRunRec['settledAt'] === 'number' ? { settledAt: lastRunRec['settledAt'] } : {}),
      ...(typeof lastRunRec['resultPreview'] === 'string' && lastRunRec['resultPreview'].trim() !== ''
        ? { resultPreview: lastRunRec['resultPreview'] }
        : {}),
      ...(typeof lastRunRec['error'] === 'string' ? { error: lastRunRec['error'] } : {}),
    }
  }

  const description = inspectString(rec, 'description')
  const nodeId = inspectString(rec, 'nodeId')
  const cwd = inspectString(rec, 'cwd')
  const profileId = inspectString(rec, 'profileId')
  const args = asPlainRecord(rec['args'])

  return {
    id,
    name,
    workflowName,
    createdAt: rec['createdAt'],
    updatedAt: rec['updatedAt'],
    ...(description !== undefined ? { description } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(rec['confirmBeforeRun'] === true ? { confirmBeforeRun: true } : {}),
    ...(rec['pinned'] === true ? { pinned: true } : {}),
    health: {
      status: healthStatus,
      ...(healthMessage !== undefined ? { message: healthMessage } : {}),
    },
    ...(lastRun !== undefined ? { lastRun } : {}),
  }
}

export function parseWorkflowPresetList(raw: unknown): WorkflowPresetView[] | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined || !Array.isArray(rec['presets'])) return undefined
  const out: WorkflowPresetView[] = []
  for (const item of rec['presets']) {
    const parsed = parseWorkflowPresetView(item)
    if (parsed === undefined) return undefined
    out.push(parsed)
  }
  return out
}

export function parseWorkflowPresetSaveResult(
  raw: unknown,
): { created: boolean; preset: WorkflowPresetView } | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined || typeof rec['created'] !== 'boolean') return undefined
  const preset = parseWorkflowPresetView(rec['preset'])
  if (preset === undefined) return undefined
  return { created: rec['created'], preset }
}

export function filterWorkflowPresets(
  presets: ReadonlyArray<WorkflowPresetView>,
  query: string,
): WorkflowPresetView[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...presets]
  return presets.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      p.id.toLowerCase().includes(q) ||
      p.workflowName.toLowerCase().includes(q) ||
      (p.description ?? '').toLowerCase().includes(q) ||
      (p.nodeId ?? '').toLowerCase().includes(q) ||
      (p.cwd ?? '').toLowerCase().includes(q),
  )
}

/** True when a saved workflow definition can be quick-run with zero user-supplied arguments. */
export function canQuickRunWorkflow(item: SavedWorkflowView): boolean {
  if (item.metadataError !== undefined) return false
  if (item.inputSchema === undefined) return true
  const extracted = extractSchemaFormFields(item.inputSchema)
  if (!extracted.supported) {
    const req = item.inputSchema['required']
    return !Array.isArray(req) || req.length === 0
  }
  return extracted.fields.every((field) => !field.required || field.defaultValue !== undefined)
}

const DISCUSS_RESULT_MAX_CHARS = 6000

export function buildDiscussRunPrompt(
  run: WorkflowRunSummary,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const title = run.savedName ?? run.name
  const isZh = locale === 'zh-CN'
  const lines: string[] = [
    isZh
      ? `工作流「${title}」（runId: ${run.id}，状态: ${run.status}）已结束，请基于以下运行信息继续协助处理：`
      : `Workflow "${title}" (runId: ${run.id}, status: ${run.status}) finished. Continue working with this output:`,
  ]
  if (run.cwd !== undefined) {
    lines.push(isZh ? `- 工作目录：\`${run.cwd}\`` : `- Working directory: \`${run.cwd}\``)
  }
  if (run.nodeId !== undefined) {
    lines.push(isZh ? `- 执行节点：\`${run.nodeId}\`` : `- Node: \`${run.nodeId}\``)
  }
  if (run.error !== undefined && run.error.trim() !== '') {
    lines.push('')
    lines.push(isZh ? '### 错误信息' : '### Error')
    lines.push(run.error.trim())
  }
  if (run.result !== undefined) {
    const rawText = typeof run.result === 'string' ? run.result : (stringifyPretty(run.result) ?? String(run.result))
    const truncated =
      rawText.length > DISCUSS_RESULT_MAX_CHARS
        ? `${rawText.slice(0, DISCUSS_RESULT_MAX_CHARS)}\n…(truncated, ${rawText.length} chars total)`
        : rawText
    lines.push('')
    lines.push(isZh ? '### 运行结果' : '### Output')
    lines.push(typeof run.result === 'string' ? truncated : `\`\`\`json\n${truncated}\n\`\`\``)
  } else if (run.hasResult === true) {
    lines.push('')
    lines.push(
      isZh
        ? `（结果体积较大未内联，可调用 builtin:workflow.inspect({ runId: "${run.id}" }) 读取完整结果。）`
        : `(Result omitted inline; call builtin:workflow.inspect({ runId: "${run.id}" }) to read full output.)`,
    )
  }
  return lines.join('\n')
}
