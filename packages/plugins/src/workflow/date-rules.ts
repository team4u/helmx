import {
  HelmxError, definePlainJsonProperty, errorMessageOf, isPlainObject, parseOrThrow, readSchemaValuePath,
} from '@helmx/protocol'
import { WORKFLOW_DATE_RULES_SCHEMA, type WorkflowDateRule } from '../contracts.js'
import { assertBoundarySafe, inactiveWorkflowArgumentPaths } from './dsl/boundary.js'

const DAY_MS = 86_400_000

// Intl accepts ICU shortcuts such as PST and CST in addition to tzdb identifiers.
const TZDB_UNQUALIFIED_NAMES = new Set([
  'CET', 'CST6CDT', 'CUBA', 'EET', 'EGYPT', 'EIRE', 'EST', 'EST5EDT', 'FACTORY', 'GB', 'GB-EIRE',
  'GMT', 'GMT+0', 'GMT-0', 'GMT0', 'GREENWICH', 'HONGKONG', 'HST', 'ICELAND', 'IRAN', 'ISRAEL',
  'JAMAICA', 'JAPAN', 'KWAJALEIN', 'LIBYA', 'MET', 'MST', 'MST7MDT', 'NAVAJO', 'NZ', 'NZ-CHAT',
  'POLAND', 'PORTUGAL', 'PRC', 'PST8PDT', 'ROC', 'ROK', 'SINGAPORE', 'TURKEY', 'UCT', 'UNIVERSAL',
  'UTC', 'WET', 'W-SU', 'ZULU',
])

function invalid(message: string, fields: readonly string[] = []): never {
  throw new HelmxError('validation_error', message, 400, fields.length > 0 ? { errors: fields.map((instancePath) => ({ instancePath, message })) } : undefined)
}

function dateFieldPath(schema: Record<string, unknown> | undefined, pointer: string): string[] {
  const path = readSchemaValuePath(pointer)
  if (!path) invalid(`dateRules endpoint ${JSON.stringify(pointer)} must be a valid JSON Pointer`)
  let node = schema
  for (const key of path) {
    const properties = node?.['properties']
    if (node?.['type'] !== 'object' || !isPlainObject(properties) || !Object.hasOwn(properties, key)) {
      invalid(`dateRules endpoint ${JSON.stringify(pointer)} must identify a fixed object property declared in meta.inputSchema`)
    }
    const property = properties[key]
    node = isPlainObject(property) ? property : undefined
  }
  if (node?.['type'] !== 'string' || node['format'] !== 'date') {
    invalid(`dateRules endpoint ${JSON.stringify(pointer)} must have type "string" and format "date" in meta.inputSchema`)
  }
  return path
}

function dateFormatter(timezone: string): Intl.DateTimeFormat {
  const invalidZone = `dateRules timezone ${JSON.stringify(timezone)} must be an IANA time zone`
  if (!timezone.includes('/') && !TZDB_UNQUALIFIED_NAMES.has(timezone.toUpperCase())) invalid(invalidZone)
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone, calendar: 'gregory', year: 'numeric', month: 'numeric', day: 'numeric' })
  } catch {
    invalid(invalidZone)
  }
}

function dateRange(rule: WorkflowDateRule, formatter: Intl.DateTimeFormat, now: number): [number, number] {
  const parts = formatter.formatToParts(now)
  const year = Number(parts.find(({ type }) => type === 'year')?.value)
  const month = Number(parts.find(({ type }) => type === 'month')?.value) - 1
  const day = Number(parts.find(({ type }) => type === 'day')?.value)
  // Represent local calendar dates as UTC midnights for arithmetic independent of DST.
  const date = new Date(0)
  const today = date.setUTCFullYear(year, month, day)
  const monday = today - ((date.getUTCDay() + 6) % 7) * DAY_MS
  switch (rule.preset) {
    case 'today': return [today, today]
    case 'yesterday': return [today - DAY_MS, today - DAY_MS]
    case 'thisWeek': return [monday, monday + 6 * DAY_MS]
    case 'lastWeek': return [monday - 7 * DAY_MS, monday - DAY_MS]
    case 'thisMonth': return [date.setUTCFullYear(year, month, 1), date.setUTCFullYear(year, month + 1, 0)]
    case 'lastMonth': return [date.setUTCFullYear(year, month - 1, 1), date.setUTCFullYear(year, month, 0)]
    case 'lastNDays': return [today - (rule.days! - 1) * DAY_MS, today]
  }
}

function isoDate(ms: number): string {
  const date = new Date(ms)
  const year = date.getUTCFullYear()
  if (!Number.isFinite(year) || year < 1 || year > 9999) invalid('dateRules produced a date outside 0001-01-01..9999-12-31')
  return date.toISOString().slice(0, 10)
}

function hasField(value: unknown, path: string[]): boolean {
  for (const key of path) {
    if (!isPlainObject(value) || !Object.hasOwn(value, key)) return false
    value = value[key]
  }
  return true
}

function writeDate(args: Record<string, unknown>, path: string[], pointer: string, value: string): void {
  let object = args
  for (const key of path.slice(0, -1)) {
    const existing = Object.hasOwn(object, key) ? object[key] : undefined
    if (existing !== undefined && !isPlainObject(existing)) {
      invalid(`dateRules endpoint ${JSON.stringify(pointer)} cannot be filled through a non-object argument`)
    }
    const nested = { ...existing }
    definePlainJsonProperty(object, key, nested)
    object = nested
  }
  definePlainJsonProperty(object, path.at(-1)!, value)
}

export function materializeWorkflowDateRules(options: {
  dateRules: unknown
  schema: Record<string, unknown> | undefined
  args: unknown
  explicitArgs: unknown
  inherited?: boolean
  now: number
}): unknown {
  const { dateRules, schema, args, explicitArgs, inherited, now } = options
  if (dateRules === undefined) return args
  const rules = parseOrThrow(WORKFLOW_DATE_RULES_SCHEMA, dateRules, 'Invalid workflow dateRules')
  if (rules.length === 0) return args
  if (args !== undefined && !isPlainObject(args)) invalid('dateRules require object args')
  try { assertBoundarySafe(args, 'args') }
  catch (error) { invalid(errorMessageOf(error)) }
  const result = { ...args }
  const inactive = inactiveWorkflowArgumentPaths(schema, result)
  const endpoints = new Set<string>()
  for (const rule of rules) {
    if ((rule.preset === 'lastNDays') !== (rule.days !== undefined)) {
      invalid('dateRules days is required for lastNDays and must be omitted for other presets')
    }
    const formatter = dateFormatter(rule.timezone)
    const startPath = dateFieldPath(schema, rule.start)
    const endPath = dateFieldPath(schema, rule.end)
    for (const pointer of [rule.start, rule.end]) {
      if (endpoints.has(pointer)) invalid(`dateRules endpoint ${JSON.stringify(pointer)} is used more than once`)
      endpoints.add(pointer)
    }
    const excluded = [rule.start, rule.end].filter((pointer) => [...inactive].some((path) => pointer === path || pointer.startsWith(`${path}/`)))
    if (excluded.length > 0) {
      if (inherited) continue
      invalid('dateRules select fields unavailable for the selected option', excluded)
    }
    const hasStart = hasField(explicitArgs, startPath)
    const hasEnd = hasField(explicitArgs, endPath)
    if (hasStart || hasEnd) {
      if (inherited && hasStart && hasEnd) continue
      const fields = `${JSON.stringify(rule.start)} and ${JSON.stringify(rule.end)}`
      invalid(inherited ? `Override both inherited dateRules endpoints ${fields} together` : `Explicit args conflict with dateRules endpoints ${fields}`, [rule.start, rule.end])
    }
    const [start, end] = dateRange(rule, formatter, now)
    writeDate(result, startPath, rule.start, isoDate(start))
    writeDate(result, endPath, rule.end, isoDate(end))
  }
  return result
}
