/**
 * Pure boundary parsers and text formatting helpers for builtin:workflow UI
 * (zero React/DOM dependencies; strict validation at every external boundary).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { formatModelShortName } from '@helmx/plugin-client'
import type { ConversationSummary, TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import type { SavedWorkflowDetail, SavedWorkflowSummary } from '../../contracts.js'
import type { WorkflowPresetHealthStatus, WorkflowPresetLastRun, WorkflowPresetView, WorkflowRunStatus, WorkflowRunSummary } from '../../contracts-types.js'
import { buildWorkflowEditRequestLines, libArgsInvalidJson } from './copy.js'
import { parseWorkflowDateRules, type WorkflowPresetViewWithDateRules } from './date-rule-model.js'

// Compact default-safe boundary decoder primitives
type Rec = Record<string, unknown>
const opt = <K extends string, V>(k: K, v: V | undefined): Partial<Record<K, V>> => (v !== undefined ? ({ [k]: v } as Record<K, V>) : {})
export const asPlainRecord = (v: unknown): Rec | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined)
export const inspectString = (r: Rec, k: string): string | undefined => (typeof r[k] === 'string' && r[k].trim() !== '' ? r[k].trim() : undefined)
export const inputString = (input: unknown, key: string): string | undefined => {
  const r = asPlainRecord(input)
  return r ? inspectString(r, key) : undefined
}
const rec = asPlainRecord
const str = inspectString
const rawStr = (r: Rec, k: string): string | undefined => (typeof r[k] === 'string' ? r[k] : undefined)
const nonEmpty = (r: Rec, k: string): string | undefined => (typeof r[k] === 'string' && r[k] !== '' ? r[k] : undefined)
const num = (r: Rec, k: string): number | undefined => (typeof r[k] === 'number' ? r[k] : undefined)
const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined)
const nonNegInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)
const bool = (r: Rec, k: string): boolean | undefined => (typeof r[k] === 'boolean' ? r[k] : undefined)
const enm = <T extends string>(v: unknown, valid: ReadonlySet<T>): T | undefined => (typeof v === 'string' && valid.has(v as T) ? (v as T) : undefined)
const pickStr = <K extends string>(r: Rec, keys: readonly K[]): Partial<Record<K, string>> => {
  const out: Partial<Record<K, string>> = {}
  for (const k of keys) {
    const v = str(r, k)
    if (v !== undefined) out[k] = v
  }
  return out
}
function arr<T>(v: unknown, parseItem: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: T[] = []
  for (const item of v) {
    const p = parseItem(item)
    if (p === undefined) return undefined
    out.push(p)
  }
  return out
}
const strictFieldList = <T>(raw: unknown, key: string, parseItem: (item: unknown) => T | undefined): T[] | undefined => {
  const r = rec(raw)
  return r ? arr(r[key], parseItem) : undefined
}
const createdEnvelope = <K extends string, T>(raw: unknown, key: K, parseItem: (item: unknown) => T | undefined): ({ created: boolean } & Record<K, T>) | undefined => {
  const r = rec(raw), created = r ? bool(r, 'created') : undefined, item = r && created !== undefined ? parseItem(r[key]) : undefined
  return created !== undefined && item !== undefined ? ({ created, [key]: item } as { created: boolean } & Record<K, T>) : undefined
}
const filterByQuery = <T>(items: ReadonlyArray<T>, query: string, fields: (item: T) => Array<string | undefined>): T[] => {
  const q = query.trim().toLowerCase()
  return q === '' ? [...items] : items.filter((item) => fields(item).some((f) => f !== undefined && f.toLowerCase().includes(q)))
}

// Text & formatting primitives
const truncate = (text: string, maxChars: number): string => (text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1))}…`)
export const firstLineOf = (text: string, maxChars = 120): string => truncate(text.trim().split(/\r?\n/, 1)[0]?.trim() ?? '', maxChars)
export const stripStructuredOutputContract = (text: string): string => text.replace(/<structured_output_contract>[\s\S]*?<\/structured_output_contract>/gi, '').trim()
export const cleanInlineMarkdown = (text: string): string =>
  text.replace(/^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/g, '').replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1').replace(/\s+/g, ' ').trim()

export function extractCleanPreviewLine(text: string, maxChars = 100): string {
  const stripped = stripStructuredOutputContract(text)
  if (!stripped) return ''
  let inFence = false, firstHeading: string | undefined, firstCode: string | undefined
  for (const raw of stripped.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      if (trimmed && !firstCode) firstCode = trimmed.replace(/\s+/g, ' ')
      continue
    }
    if (!trimmed || /^[-=_*#]{2,}$/.test(trimmed)) continue
    const heading = /^\s*#{1,6}(?:\s+(.*))?$/.exec(trimmed)
    if (heading) {
      const clean = cleanInlineMarkdown(heading[1] ?? '')
      if (clean && !/^[-=_*#]{2,}$/.test(clean) && !firstHeading) firstHeading = clean
      continue
    }
    const cleaned = cleanInlineMarkdown(raw)
    if (cleaned && !/^[-=_*#]{2,}$/.test(cleaned)) return truncate(cleaned, maxChars)
  }
  const fallback = firstHeading ?? firstCode ?? ''
  return fallback ? truncate(fallback, maxChars) : ''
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
export const formatShortModelName = (model: string | undefined): string | undefined => formatModelShortName(model) || undefined
export const isPlaceholderRunName = (name: string | undefined, runId?: string): boolean => {
  const t = name?.trim() ?? ''
  return !t || t === runId || /^wf_[0-9a-zA-Z_-]+$/.test(t) || /^subagent(?::[^\s]+)?$/i.test(t)
}
export const isPlaceholderNodeLabel = (label: string | undefined): boolean => {
  const t = label?.trim() ?? ''
  return !t || /^(?:agent|action|subagent)(?:-\d+|:[^\s]+)?$/i.test(t) || /^wf_[0-9a-zA-Z_-]+$/.test(t)
}
export const isPlaceholderSubagentTitle = (title: string | undefined, conversationId: number): boolean => {
  const t = title?.trim() ?? ''
  return !t || t === 'Subagent' || t === '子代理' || new RegExp(`^(?:subagent|子代理|子会话)\\s*#?${conversationId}$`, 'i').test(t)
}
export function summarizeJsonPreview(value: unknown, maxChars = 120): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return extractCleanPreviewLine(value, maxChars)
  try {
    return truncate(JSON.stringify(value) ?? String(value), maxChars)
  } catch {
    return firstLineOf(String(value), maxChars)
  }
}

// Subagent tool presentationMeta & trace entry parsers
export interface SubagentExecutionInfo {
  nodeId?: string; conversationId?: number; executionId?: string; effectiveCwd?: string
  worktree?: { path: string; branch: string; id?: string; baseCommit?: string }
  runId?: string; background?: boolean; status?: string
}
export const readToolPresentationMeta = (props: Pick<ToolViewProps, 'presentationMeta'>): Readonly<Rec> | undefined => rec(props.presentationMeta)

export function parseSubagentExecutionInfo(presentationMeta: unknown): SubagentExecutionInfo | undefined {
  const env = rec(presentationMeta)
  if (!env || (env['execution'] === undefined && env['runId'] === undefined)) return undefined
  const exec = rec(env['execution']), wt = exec ? rec(exec['worktree']) : undefined
  const wtPath = wt ? nonEmpty(wt, 'path') : undefined, wtBranch = wt ? rawStr(wt, 'branch') : undefined
  const worktree = wt && wtPath !== undefined && wtBranch !== undefined ? { path: wtPath, branch: wtBranch, ...pickStr(wt, ['id', 'baseCommit']) } : undefined
  const info: SubagentExecutionInfo = {
    ...(exec ? { ...pickStr(exec, ['nodeId', 'executionId', 'effectiveCwd']), ...opt('conversationId', posInt(exec['conversationId'])), ...opt('worktree', worktree) } : {}),
    ...pickStr(env, ['runId', 'status']),
    ...opt('background', bool(env, 'background')),
  }
  return info.conversationId !== undefined || info.executionId !== undefined || info.worktree !== undefined || info.runId !== undefined ? info : undefined
}

export type BackgroundReportKind = 'subagent_report' | 'workflow_report'
export type BackgroundReportStatus = 'completed' | 'failed' | 'aborted'
export interface BackgroundReportOtherTask { runId: string; name: string; kind: string }
export interface BackgroundReportView {
  invalid: false; kind: BackgroundReportKind; runId: string; name?: string; status: BackgroundReportStatus; createdAt?: number
  hasResult: boolean; result: unknown; error: string | undefined; executionConversationId: number | undefined
  otherRunningTasks: BackgroundReportOtherTask[]; rawText: string
}
export interface BackgroundReportInvalidView { invalid: true; createdAt?: number; rawText: string }
export type BackgroundReportParse = BackgroundReportView | BackgroundReportInvalidView

const REPORT_KINDS = new Set<BackgroundReportKind>(['subagent_report', 'workflow_report'])
const TERMINAL_STATUSES = new Set<BackgroundReportStatus>(['completed', 'failed', 'aborted'])
const VALID_RUN_STATUSES = new Set<WorkflowRunStatus>(['running', 'completed', 'failed', 'aborted'])
const VALID_PRESET_HEALTH = new Set<WorkflowPresetHealthStatus>(['ok', 'missing_workflow', 'metadata_error', 'invalid_args'])

const entryCreatedAt = (entry: TimelineRendererProps['entry'], data: Rec | undefined): number | undefined => {
  for (const raw of [entry.createdAt, data?.['createdAt']]) if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  return undefined
}
const invalidTraceEntry = (entry: TimelineRendererProps['entry']): BackgroundReportInvalidView => {
  const d = rec(entry.data)
  return { invalid: true, ...opt('createdAt', entryCreatedAt(entry, d)), rawText: d ? (rawStr(d, 'text') ?? '') : '' }
}
const optionalPosInt = (r: Rec, k: string): { ok: true; value?: number } | { ok: false } =>
  r[k] === undefined ? { ok: true } : posInt(r[k]) !== undefined ? { ok: true, value: posInt(r[k]) } : { ok: false }

export function parseBackgroundReportEntry(entry: TimelineRendererProps['entry']): BackgroundReportParse {
  const d = rec(entry.data), text = d ? rawStr(d, 'text') : undefined, m = d ? rec(d['meta']) : undefined
  const kind = m ? enm(m['kind'], REPORT_KINDS) : undefined, runId = m ? str(m, 'backgroundRunId') : undefined
  const r = m ? rec(m['report']) : undefined, status = r ? enm(r['status'], TERMINAL_STATUSES) : undefined
  if (text === undefined || !kind || !runId || !r || r['runId'] !== runId || !status) return invalidTraceEntry(entry)
  if ((r['name'] !== undefined && typeof r['name'] !== 'string') || (r['error'] !== undefined && typeof r['error'] !== 'string')) return invalidTraceEntry(entry)
  let executionConversationId: number | undefined
  if (r['execution'] !== undefined) {
    const exec = rec(r['execution']), conv = exec ? optionalPosInt(exec, 'conversationId') : { ok: false as const }
    if (!conv.ok) return invalidTraceEntry(entry)
    executionConversationId = conv.value
  }
  const otherRunningTasks = r['otherRunningTasks'] === undefined ? [] : arr(r['otherRunningTasks'], (item) => {
    const t = rec(item), tId = t ? rawStr(t, 'runId') : undefined, tName = t ? rawStr(t, 'name') : undefined, tKind = t ? rawStr(t, 'kind') : undefined
    return tId !== undefined && tName !== undefined && tKind !== undefined ? { runId: tId, name: tName, kind: tKind } : undefined
  })
  if (!otherRunningTasks) return invalidTraceEntry(entry)
  const rawName = str(r, 'name')
  return {
    invalid: false, kind, runId, ...opt('name', rawName && !isPlaceholderRunName(rawName, runId) ? rawName : undefined),
    status, ...opt('createdAt', entryCreatedAt(entry, d)), hasResult: Object.hasOwn(r, 'result'), result: r['result'],
    error: rawStr(r, 'error'), executionConversationId, otherRunningTasks, rawText: text,
  }
}

export const isBackgroundReportDefaultOpen = (view: BackgroundReportParse): boolean => view.invalid || view.status === 'failed' || view.status === 'aborted'
export const backgroundReportPreview = (view: BackgroundReportView, maxChars = 120): string =>
  (view.status === 'failed' || view.status === 'aborted') && view.error?.trim() ? extractCleanPreviewLine(view.error, maxChars) : view.hasResult ? summarizeJsonPreview(view.result, maxChars) : ''

export interface SubagentSteerView {
  invalid: false; runId: string; guidance: string; parentConversationId?: number; callerConversationId?: number; createdAt?: number; rawText: string
}
export interface SubagentSteerInvalidView { invalid: true; createdAt?: number; rawText: string }
export type SubagentSteerParse = SubagentSteerView | SubagentSteerInvalidView

export function parseSubagentSteerEntry(entry: TimelineRendererProps['entry']): SubagentSteerParse {
  const d = rec(entry.data), text = d ? rawStr(d, 'text') : undefined, m = d ? rec(d['meta']) : undefined
  const runId = m && m['kind'] === 'subagent_steer' ? str(m, 'runId') : undefined
  const steer = m ? rec(m['steer']) : undefined, guidance = steer && steer['runId'] === runId ? str(steer, 'guidance') : undefined
  if (text === undefined || !runId || !steer || !guidance) return invalidTraceEntry(entry)
  const parent = optionalPosInt(steer, 'parentConversationId'), caller = optionalPosInt(steer, 'callerConversationId')
  if (!parent.ok || !caller.ok) return invalidTraceEntry(entry)
  return { invalid: false, runId, guidance, ...opt('parentConversationId', parent.value), ...opt('callerConversationId', caller.value), ...opt('createdAt', entryCreatedAt(entry, d)), rawText: text }
}
export const subagentSteerPreview = (view: SubagentSteerView, maxChars = 120): string => extractCleanPreviewLine(view.guidance, maxChars)

// Workflow library, runs, presets & resume_failed parsers
export type SavedWorkflowView = SavedWorkflowSummary
export type SavedWorkflowDetailView = SavedWorkflowDetail

function parseSavedWorkflowEntry(item: unknown): SavedWorkflowView | undefined {
  const r = rec(item)
  if (!r) return undefined
  const name = str(r, 'name'), updatedAt = nonNegInt(r['updatedAt']), size = nonNegInt(r['size'])
  if (!name || updatedAt === undefined || size === undefined) return undefined
  let phases: Array<{ title: string; detail?: string; model?: string }> | undefined
  if (r['phases'] !== undefined) {
    const parsed = arr(r['phases'], (p) => {
      const pr = rec(p)
      const title = pr ? str(pr, 'title') : undefined
      return pr && title ? { title, ...pickStr(pr, ['detail', 'model']) } : undefined
    })
    if (!parsed) return undefined
    if (parsed.length > 0) phases = parsed
  }
  const runtime: SavedWorkflowView['runtime'] = r['runtime'] === 'workflow' || r['runtime'] === 'node' ? r['runtime'] : undefined
  return { name, updatedAt, size, ...pickStr(r, ['path', 'metadataError', 'description', 'whenToUse']), ...opt('runtime', runtime), ...opt('phases', phases), ...opt('inputSchema', rec(r['inputSchema'])), ...opt('canRunWithoutArgs', bool(r, 'canRunWithoutArgs')) }
}

export const parseSavedWorkflowList = (raw: unknown): SavedWorkflowView[] | undefined => strictFieldList(raw, 'workflows', parseSavedWorkflowEntry)
export function parseWorkflowDetail(raw: unknown): SavedWorkflowDetailView | undefined {
  const wf = rec(rec(raw)?.['workflow']), entry = parseSavedWorkflowEntry(wf), script = wf ? nonEmpty(wf, 'script') : undefined
  return entry && script ? { ...entry, script } : undefined
}
export const parseWorkflowSaveResult = (raw: unknown): { created: boolean; workflow: SavedWorkflowView } | undefined => createdEnvelope(raw, 'workflow', parseSavedWorkflowEntry)

export function parseWorkflowArgsInput(text: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): { ok: true; args?: unknown } | { ok: false; error: string } {
  const trimmed = text.trim()
  if (!trimmed) return { ok: true }
  try {
    return { ok: true, args: JSON.parse(trimmed) as unknown }
  } catch (error) {
    return { ok: false, error: libArgsInvalidJson(error instanceof Error ? error.message : String(error), locale) }
  }
}

export const filterSavedWorkflows = (items: ReadonlyArray<SavedWorkflowView>, query: string): SavedWorkflowView[] =>
  filterByQuery(items, query, (i) => [i.name, i.description, i.whenToUse])

export const buildWorkflowRunTargetOptions = (
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'updatedAt' | 'title' | 'profileId'>>,
): Array<{ value: string; label: string }> =>
  conversations.filter((c) => c.parentConversationId === undefined).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50).map((c) => ({ value: String(c.id), label: `#${c.id} ${c.title || c.profileId}`.slice(0, 40) }))

export const buildWorkflowEditRequest = (name: string, detail?: { description?: string }, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  buildWorkflowEditRequestLines(name, detail?.description !== undefined ? firstLineOf(detail.description, 120) : undefined, locale).join('\n')

export function parseResumeFailedResult(raw: unknown): { resumedCount: number; skippedCount: number } | undefined {
  const r = rec(raw)
  if (!r) return undefined
  const resumed = arr(r['resumed'], (i) => {
    const o = rec(i)
    return o && nonEmpty(o, 'id') ? true : undefined
  })
  const skipped = arr(r['skipped'], (i) => {
    const o = rec(i)
    return o && rawStr(o, 'runId') !== undefined && rawStr(o, 'reason') !== undefined ? true : undefined
  })
  return resumed && skipped ? { resumedCount: resumed.length, skippedCount: skipped.length } : undefined
}

export function parseWorkflowRunSummary(raw: unknown): WorkflowRunSummary | undefined {
  const r = rec(raw)
  if (!r || !nonEmpty(r, 'id') || rawStr(r, 'name') === undefined || !enm(r['status'], VALID_RUN_STATUSES) || num(r, 'createdAt') === undefined || num(r, 'updatedAt') === undefined) return undefined
  return r as unknown as WorkflowRunSummary
}
export const parseWorkflowRunList = (raw: unknown): WorkflowRunSummary[] | undefined => strictFieldList(raw, 'runs', parseWorkflowRunSummary)
export const parseWorkflowRunResult = (raw: unknown): WorkflowRunSummary | undefined => parseWorkflowRunSummary(rec(raw)?.['run'])
export const extractWorkflowRunId = (raw: unknown): string | undefined => {
  const run = rec(rec(raw)?.['run'])
  return run ? str(run, 'id') : undefined
}

export const filterWorkflowRuns = (runs: ReadonlyArray<WorkflowRunSummary>, query: string): WorkflowRunSummary[] =>
  filterByQuery(runs, query, (r) => [r.id, r.name, r.savedName, r.presetName, r.presetId, r.skillSource ? `${r.skillSource.skillId}/${r.skillSource.path}` : undefined, r.cwd, r.nodeId, r.profileId, r.error, r.conversationId !== undefined ? `#${r.conversationId}` : undefined])

function parsePresetLastRun(raw: unknown): WorkflowPresetLastRun | undefined {
  const r = rec(raw), id = r ? nonEmpty(r, 'id') : undefined, status = r ? enm(r['status'], VALID_RUN_STATUSES) : undefined
  const createdAt = r ? num(r, 'createdAt') : undefined, updatedAt = r ? num(r, 'updatedAt') : undefined
  if (!r || !id || !status || createdAt === undefined || updatedAt === undefined) return undefined
  const preview = rawStr(r, 'resultPreview')
  return { id, status, createdAt, updatedAt, ...opt('settledAt', num(r, 'settledAt')), ...opt('resultPreview', preview?.trim() ? preview : undefined), ...opt('error', rawStr(r, 'error')) }
}

export function parseWorkflowPresetView(raw: unknown): WorkflowPresetViewWithDateRules | undefined {
  const r = rec(raw)
  if (!r) return undefined
  const id = str(r, 'id'), name = str(r, 'name'), workflowName = str(r, 'workflowName'), createdAt = num(r, 'createdAt'), updatedAt = num(r, 'updatedAt')
  if (!id || !name || !workflowName || createdAt === undefined || updatedAt === undefined) return undefined
  const healthRec = rec(r['health'])
  const dateRules = r['dateRules'] === undefined ? undefined : parseWorkflowDateRules(r['dateRules'])
  if (r['dateRules'] !== undefined && dateRules === undefined) return undefined
  return {
    id, name, workflowName, createdAt, updatedAt,
    ...pickStr(r, ['description', 'nodeId', 'cwd', 'profileId']),
    ...opt('args', rec(r['args'])),
    ...opt('dateRules', dateRules),
    ...opt('confirmBeforeRun', r['confirmBeforeRun'] === true ? true : undefined),
    ...opt('pinned', r['pinned'] === true ? true : undefined),
    health: { status: (healthRec ? enm(healthRec['status'], VALID_PRESET_HEALTH) : undefined) ?? 'ok', ...opt('message', healthRec ? str(healthRec, 'message') : undefined) },
    ...opt('lastRun', parsePresetLastRun(r['lastRun'])),
  }
}

export const parseWorkflowPresetList = (raw: unknown): WorkflowPresetViewWithDateRules[] | undefined => strictFieldList(raw, 'presets', parseWorkflowPresetView)
export const parseWorkflowPresetSaveResult = (raw: unknown): { created: boolean; preset: WorkflowPresetViewWithDateRules } | undefined => createdEnvelope(raw, 'preset', parseWorkflowPresetView)
export const filterWorkflowPresets = (presets: ReadonlyArray<WorkflowPresetView>, query: string): WorkflowPresetView[] =>
  filterByQuery(presets, query, (p) => [p.name, p.id, p.workflowName, p.description, p.nodeId, p.cwd])

export function canQuickRunWorkflow(item: SavedWorkflowView): boolean {
  return item.metadataError === undefined && item.canRunWithoutArgs === true
}

const DISCUSS_RESULT_MAX_CHARS = 6000
export function buildDiscussRunPrompt(run: WorkflowRunSummary, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  const title = run.savedName ?? run.name, isZh = locale === 'zh-CN'
  const lines = [isZh ? `工作流「${title}」（runId: ${run.id}，状态: ${run.status}）已结束，请基于以下运行信息继续协助处理：` : `Workflow "${title}" (runId: ${run.id}, status: ${run.status}) finished. Continue working with this output:`]
  if (run.cwd !== undefined) lines.push(isZh ? `- 工作目录：\`${run.cwd}\`` : `- Working directory: \`${run.cwd}\``)
  if (run.nodeId !== undefined) lines.push(isZh ? `- 执行节点：\`${run.nodeId}\`` : `- Node: \`${run.nodeId}\``)
  if (run.error?.trim()) lines.push('', isZh ? '### 错误信息' : '### Error', run.error.trim())
  if (run.result !== undefined) {
    const rawText = typeof run.result === 'string' ? run.result : (stringifyPretty(run.result) ?? String(run.result))
    const truncated = rawText.length > DISCUSS_RESULT_MAX_CHARS ? `${rawText.slice(0, DISCUSS_RESULT_MAX_CHARS)}\n…(truncated, ${rawText.length} chars total)` : rawText
    lines.push('', isZh ? '### 运行结果' : '### Output', typeof run.result === 'string' ? truncated : `\`\`\`json\n${truncated}\n\`\`\``)
  } else if (run.hasResult === true) {
    lines.push('', isZh ? `（结果体积较大未内联，可调用 builtin:workflow.inspect({ runId: "${run.id}" }) 读取完整结果。）` : `(Result omitted inline; call builtin:workflow.inspect({ runId: "${run.id}" }) to read full output.)`)
  }
  return lines.join('\n')
}
