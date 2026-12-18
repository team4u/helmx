/**
 * Pure relative date-rule model for `builtin:workflow` launch and preset forms
 * (zero React/DOM dependencies; confined strictly inside `workflow/client/`).
 * A rule binds one start/end pair of `format: date` string fields; the server
 * materializes both dates in the rule's IANA zone at launch, the form only owns the draft.
 */
import { isSchemaTimezoneValue, readSchemaValuePath, schemaValuePath } from '@helmx/plugin-client'
import { WORKFLOW_DATE_RULE_PRESETS, type WorkflowDateRule } from '../date-rule-contract.js'
import type { ArgsFormFieldSpec } from './models.js'

export type WorkflowDateRulePreset = WorkflowDateRule['preset']

const PRESET_SET: ReadonlySet<string> = new Set(WORKFLOW_DATE_RULE_PRESETS)

export function parseWorkflowDateRules(raw: unknown): WorkflowDateRule[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const rules: WorkflowDateRule[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const { preset, timezone, start, end, days } = item as Record<string, unknown>
    if (typeof preset !== 'string' || !PRESET_SET.has(preset) || typeof timezone !== 'string' || timezone === '' ||
      typeof start !== 'string' || !readSchemaValuePath(start) || typeof end !== 'string' || !readSchemaValuePath(end)) return undefined
    if (preset === 'lastNDays' ? typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1 : days !== undefined) return undefined
    rules.push({ preset: preset as WorkflowDateRulePreset, timezone, start, end, ...(typeof days === 'number' ? { days } : {}) })
  }
  return rules
}

// 1. Eligible date fields (fixed object properties only; array items are not supported yet)
export interface WorkflowDateField { pointer: string; label: string }

/** SchemaForm `presentField` 的 key 路径 -> 根 JSON Pointer。 */
export const dateRulePointer = (path: readonly string[]): string => path.reduce(schemaValuePath, '')

export function collectWorkflowDateFields(fields: ReadonlyArray<ArgsFormFieldSpec>): WorkflowDateField[] {
  const out: WorkflowDateField[] = []
  const walk = (specs: ReadonlyArray<ArgsFormFieldSpec>, parent: string, labels: readonly string[]): void => {
    for (const spec of specs) {
      const pointer = schemaValuePath(parent, spec.key)
      if ((spec.kind === 'string' || spec.kind === 'enum') && spec.format === 'date') out.push({ pointer, label: [...labels, spec.label].join(' / ') })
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
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return typeof zone === 'string' && isSchemaTimezoneValue(zone) ? zone : 'UTC'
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

export type DateRuleDraftIssue = 'missing_endpoint' | 'duplicate_endpoint' | 'invalid_days' | 'invalid_timezone'
export type BuildDateRulesResult = { ok: true; rules: WorkflowDateRule[] } | { ok: false; reason: DateRuleDraftIssue; index: number }

export function buildWorkflowDateRules(drafts: ReadonlyArray<WorkflowDateRuleDraft>, dateFields: ReadonlyArray<WorkflowDateField>): BuildDateRulesResult {
  const known = new Set(dateFields.map((f) => f.pointer))
  const rules: WorkflowDateRule[] = []
  const used = new Set<string>()
  for (const [index, d] of drafts.entries()) {
    if (!known.has(d.start) || !known.has(d.end)) return { ok: false, reason: 'missing_endpoint', index }
    if (d.start === d.end || used.has(d.start) || used.has(d.end)) return { ok: false, reason: 'duplicate_endpoint', index }
    used.add(d.start); used.add(d.end)
    if (!isSchemaTimezoneValue(d.timezone)) return { ok: false, reason: 'invalid_timezone', index }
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
