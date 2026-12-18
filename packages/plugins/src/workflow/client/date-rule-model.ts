/**
 * Pure relative date-rule model for `builtin:workflow` launch and preset forms
 * (zero React/DOM dependencies; confined strictly inside `workflow/client/`).
 * A rule binds one start/end pair of `format: date` string fields; the server
 * materializes both dates in the rule's IANA zone at launch, the form only owns the draft.
 */
import type { WorkflowPresetView } from '../../contracts-types.js'
import type { WorkflowArgsStateResult } from './hooks.js'
import type { ArgsFormFieldSpec } from './models.js'

export const WORKFLOW_DATE_RULE_PRESETS = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'lastNDays'] as const
export type WorkflowDateRulePreset = (typeof WORKFLOW_DATE_RULE_PRESETS)[number]

/** 客户端镜像 contracts 的 `WorkflowDateRule`；契约分支合入后改为从 contracts-types 直接 re-export。 */
export interface WorkflowDateRule {
  preset: WorkflowDateRulePreset
  /** IANA 时区名（服务端拒绝数字偏移）。 */
  timezone: string
  /** JSON Pointer（RFC 6901）指向 inputSchema 声明的 `format: date` 字符串字段。 */
  start: string
  end: string
  /** 仅 lastNDays 必填：含今天的自然日数。 */
  days?: number
}

/** 契约合入前的预设视图：服务端已随预设返回 `dateRules`。 */
export type WorkflowPresetViewWithDateRules = WorkflowPresetView & { dateRules?: WorkflowDateRule[] }

type Rec = Record<string, unknown>
// parsers.ts 反向依赖本模块的解析函数，这里不复用其 asPlainRecord 以避免运行时循环导入。
const rec = (v: unknown): Rec | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined)
const nonEmpty = (r: Rec, k: string): string | undefined => (typeof r[k] === 'string' && r[k] !== '' ? r[k] : undefined)
const PRESET_SET: ReadonlySet<string> = new Set(WORKFLOW_DATE_RULE_PRESETS)

export function parseWorkflowDateRules(raw: unknown): WorkflowDateRule[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const rules: WorkflowDateRule[] = []
  for (const item of raw) {
    const r = rec(item)
    const preset = r && typeof r['preset'] === 'string' && PRESET_SET.has(r['preset']) ? (r['preset'] as WorkflowDateRulePreset) : undefined
    const timezone = r ? nonEmpty(r, 'timezone') : undefined, start = r ? nonEmpty(r, 'start') : undefined, end = r ? nonEmpty(r, 'end') : undefined
    if (!r || !preset || !timezone || !start || !end) return undefined
    const days = r['days']
    if (days !== undefined && (typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1)) return undefined
    rules.push({ preset, timezone, start, end, ...(days !== undefined ? { days } : {}) })
  }
  return rules
}

// 1. Eligible date fields (fixed object properties only; array items are not supported yet)
export interface WorkflowDateField { pointer: string; label: string }

const pointerSegment = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1')
/** SchemaForm `presentField` 的 key 路径 -> 根 JSON Pointer。 */
export const dateRulePointer = (path: readonly string[]): string => `/${path.map(pointerSegment).join('/')}`

export function collectWorkflowDateFields(fields: ReadonlyArray<ArgsFormFieldSpec>): WorkflowDateField[] {
  const out: WorkflowDateField[] = []
  const walk = (specs: ReadonlyArray<ArgsFormFieldSpec>, parent: string, labels: readonly string[]): void => {
    for (const spec of specs) {
      const pointer = `${parent}/${pointerSegment(spec.key)}`
      if (spec.kind === 'string' && spec.format === 'date') out.push({ pointer, label: [...labels, spec.label].join(' / ') })
      else if (spec.kind === 'object') walk(spec.fields ?? [], pointer, [...labels, spec.label])
    }
  }
  walk(fields, '', [])
  return out
}

// 2. Editable draft (string days, optional endpoints) <-> strict rule
export interface WorkflowDateRuleDraft { preset: WorkflowDateRulePreset; timezone: string; start: string; end: string; days: string }
export const DATE_RULE_DEFAULT_DAYS = '7'

/** 以浏览器时区作为“今天”的缺省口径；日期由 Hub 在启动时按该时区物化。 */
export function defaultDateRuleTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

/** 当前被任一规则接管的日期字段 Pointer（含尚未补全的规则）。 */
export const dateRuleDraftPointers = (drafts: ReadonlyArray<WorkflowDateRuleDraft>): ReadonlySet<string> =>
  new Set(drafts.flatMap((d) => [d.start, d.end]).filter((p) => p !== ''))

/** 新规则默认接管前两个空闲日期字段，可改选。 */
export function createDateRuleDraft(dateFields: ReadonlyArray<WorkflowDateField>, taken: ReadonlySet<string>, timezone?: string): WorkflowDateRuleDraft {
  const free = dateFields.filter((f) => !taken.has(f.pointer))
  return { preset: 'lastNDays', timezone: timezone ?? defaultDateRuleTimezone(), start: free[0]?.pointer ?? '', end: free[1]?.pointer ?? '', days: DATE_RULE_DEFAULT_DAYS }
}

export const toDateRuleDrafts = (rules: ReadonlyArray<WorkflowDateRule> | undefined): WorkflowDateRuleDraft[] =>
  (rules ?? []).map((rule) => ({ preset: rule.preset, timezone: rule.timezone, start: rule.start, end: rule.end, days: rule.days === undefined ? DATE_RULE_DEFAULT_DAYS : String(rule.days) }))

/** 切换工作流后仅保留两端仍为日期字段的规则。 */
export const pruneDateRuleDrafts = (drafts: ReadonlyArray<WorkflowDateRuleDraft>, dateFields: ReadonlyArray<WorkflowDateField>): WorkflowDateRuleDraft[] => {
  const known = new Set(dateFields.map((f) => f.pointer))
  return drafts.filter((d) => known.has(d.start) && known.has(d.end))
}

export interface DateRuleOption { value: string; label: string }

/** 组合互斥：同一日期字段只能被一个规则的起点或终点接管，已被占用的字段不再出现在选项里。 */
export function dateRuleEndpointOptions(
  dateFields: ReadonlyArray<WorkflowDateField>, drafts: ReadonlyArray<WorkflowDateRuleDraft>, index: number, endpoint: 'start' | 'end', missingLabel: string,
): DateRuleOption[] {
  const draft = drafts[index]
  if (draft === undefined) return []
  const current = draft[endpoint], other = draft[endpoint === 'start' ? 'end' : 'start']
  const taken = new Set<string>()
  drafts.forEach((d, i) => { if (i !== index) { if (d.start !== '') taken.add(d.start); if (d.end !== '') taken.add(d.end) } })
  if (other !== '') taken.add(other)
  const free = dateFields.filter((f) => !taken.has(f.pointer))
  const options: DateRuleOption[] = free.map((f) => ({ value: f.pointer, label: f.label }))
  // A saved endpoint may reference a field the current schema no longer declares; keep it visible so the user can reselect.
  if (current !== '' && !free.some((f) => f.pointer === current)) options.push({ value: current, label: `${current} ${missingLabel}` })
  return options
}

export type DateRuleDraftIssue = 'missing_endpoint' | 'invalid_days'
export type BuildDateRulesResult = { ok: true; rules: WorkflowDateRule[] } | { ok: false; reason: DateRuleDraftIssue; index: number }

export function buildWorkflowDateRules(drafts: ReadonlyArray<WorkflowDateRuleDraft>, dateFields: ReadonlyArray<WorkflowDateField>): BuildDateRulesResult {
  const known = new Set(dateFields.map((f) => f.pointer))
  const rules: WorkflowDateRule[] = []
  for (const [index, d] of drafts.entries()) {
    if (!known.has(d.start) || !known.has(d.end)) return { ok: false, reason: 'missing_endpoint', index }
    if (d.preset !== 'lastNDays') {
      rules.push({ preset: d.preset, timezone: d.timezone, start: d.start, end: d.end })
      continue
    }
    const days = Number(d.days)
    if (d.days.trim() === '' || !Number.isSafeInteger(days) || days < 1) return { ok: false, reason: 'invalid_days', index }
    rules.push({ preset: d.preset, timezone: d.timezone, start: d.start, end: d.end, days })
  }
  return { ok: true, rules }
}

// 3. argsState contract owned by hooks (main agent): resolveArgs omitPaths + touched / applyServerError
export interface ResolveArgsOptions { objectOnly?: boolean; omitPaths?: readonly string[] }

/** `resolveArgs` 入参：表单提交时跳过被规则接管的日期字段（JSON 模式原样交服务端拒绝显式冲突）。 */
export const resolveArgsOptions = (objectOnly: boolean, omitPaths: ReadonlySet<string>): ResolveArgsOptions => ({
  ...(objectOnly ? { objectOnly: true } : {}),
  ...(omitPaths.size > 0 ? { omitPaths: [...omitPaths] } : {}),
})

/** hooks 正在补齐的 `touched` / `applyServerError`；合入后直接读取并删除本类型与函数。 */
type PendingArgsState = WorkflowArgsStateResult & {
  touched?: Readonly<Record<string, boolean>>
  applyServerError?: (message: string, error: unknown) => void
}
export const pendingArgsState = (state: WorkflowArgsStateResult): PendingArgsState => state as PendingArgsState
