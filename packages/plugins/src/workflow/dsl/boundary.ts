/**
 * dsl/boundary.ts — Single-source boundary validation, canonical JSON serialization,
 * value redaction, script precheck, JSON Schema compilation, and Gate evaluation.
 */
import { availableParallelism } from 'node:os'
import { Script } from 'node:vm'
import {
  activeSchemaFieldBranch, agentTypeSyntaxError, assertJsonSafe, assertSchemaCompilable, compileValidator, definePlainJsonProperty,
  ENV_EXEC_MAX_TIMEOUT_MS, errorMessageOf, formatValidationIssues, FORBIDDEN_JSON_KEY_SET, isPlainObject, isValidNodeId, NODE_ID_PATTERN,
  readSchemaFieldCondition, schemaFormInputIssues, schemaFormMetadataIssue, schemaValuePath, validateOrThrow, type JsonSchema, type SchemaFormInputIssue,
} from '@helmx/protocol'
import { HARD_MAX_SUBAGENT_DEPTH } from '../../contracts.js'
import { extractMeta, hasDefaultExport } from './meta.js'
import type {
  CompiledSchema, JournalAgentExecution, JournalScope,
  WorkflowGateResult, WorkflowHost, WorkflowMeta, WorkflowSpawnResult,
} from './types.js'

export const MAX_SCHEMA_BYTES = 64 * 1024
export const MAX_SCRIPT_LENGTH = 524_288
export const WORKFLOW_AGENT_CAP = 1000
export const WORKFLOW_ACTION_CAP = 4096
export const WORKFLOW_TIMELINE_CAP = 1000
export const WORKFLOW_ITEM_CAP = 4096
export const WORKFLOW_NESTED_CAP = 256
export const MAX_AGENT_ATTEMPTS = 10
export const MAX_WORKFLOW_SLEEP_MS = 3_600_000
const PREVIEW_LENGTH = 200

/** Shared effort levels across subagent tool, DSL agent(), and kernel THINKING_LEVELS. */
export const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const EFFORT_SET: ReadonlySet<string> = new Set(EFFORT_LEVELS)

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

export class WorkflowRuntimeError extends Error {}

/** Non-fatal option error returned to the script so try/catch & parallel/pipeline can handle it. */
export class ScriptCallOptionError extends Error {}

export type SchemaCompilation = { ok: true; compiled: CompiledSchema } | { ok: false; message: string }

export interface ValidateWorkflowInputArgsOptions {
  /** Whether to fill missing properties from schema `default` declarations (default: true). */
  applyDefaults?: boolean
}

export function omitUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as T
}

const hasDefault = (prop: Record<string, unknown>): boolean =>
  Object.hasOwn(prop, 'default') && prop['default'] !== undefined

/**
 * 按属性子 Schema 为一个已有值补全嵌套 `default`：对象按 `properties` 递归；数组只对已存在的对象元素按 `items.properties`
 * 逐个补全，非对象元素原样保留。绝不凭空实例化可选子对象或新增数组元素——调用方没给的结构不会被制造出来。
 */
function completeNestedDefaults(rawProp: Record<string, unknown>, value: unknown, visited: Set<object>): unknown {
  if (isPlainObject(value) && isPlainObject(rawProp['properties'])) return applyObjectSchemaDefaults(rawProp, value, visited)
  const itemSchema = rawProp['items']
  if (Array.isArray(value) && isPlainObject(itemSchema) && isPlainObject(itemSchema['properties'])) {
    return value.map((item) => (isPlainObject(item) ? applyObjectSchemaDefaults(itemSchema, item, visited) : item))
  }
  return value
}

function applyObjectSchemaDefaults(
  schemaNode: Record<string, unknown>,
  value: Record<string, unknown>,
  visited = new Set<object>(),
): Record<string, unknown> {
  const properties = schemaNode['properties']
  if (!isPlainObject(properties) || visited.has(schemaNode)) return { ...value }
  visited.add(schemaNode)
  try {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) definePlainJsonProperty(out, k, v)
    const forbidden = inactiveFields(schemaNode, out)
    for (const [key, rawProp] of Object.entries(properties)) {
      if (!isPlainObject(rawProp) || forbidden?.has(key)) continue
      if (Object.hasOwn(out, key) && out[key] !== undefined) {
        const completed = completeNestedDefaults(rawProp, out[key], visited)
        if (completed !== out[key]) definePlainJsonProperty(out, key, completed)
      } else if (hasDefault(rawProp)) {
        definePlainJsonProperty(out, key, completeNestedDefaults(rawProp, assertJsonSafe(rawProp['default'], { path: 'default' }), visited))
      }
    }
    return out
  } finally {
    visited.delete(schemaNode)
  }
}

function validateSchemaPropertyDefaults(
  root: Record<string, unknown>,
  schemaNode: Record<string, unknown>,
  path: string,
  visited = new Set<object>(),
): string | undefined {
  const properties = schemaNode['properties']
  if (!isPlainObject(properties) || visited.has(schemaNode)) return undefined
  visited.add(schemaNode)
  try {
    const rootDefs = isPlainObject(root['$defs']) ? root['$defs'] : undefined
    const rootDefinitions = isPlainObject(root['definitions']) ? root['definitions'] : undefined
    for (const [key, rawProp] of Object.entries(properties)) {
      if (!isPlainObject(rawProp)) continue
      const propPath = `${path}.properties.${key}`
      // 嵌套 default 校验覆盖对象属性与对象数组元素（items.properties），与运行期补全范围一致。
      for (const [suffix, nested] of [['', rawProp], ['.items', rawProp['items']]] as const) {
        if (!isPlainObject(nested) || !isPlainObject(nested['properties'])) continue
        const nestedErr = validateSchemaPropertyDefaults(root, nested, `${propPath}${suffix}`, visited)
        if (nestedErr !== undefined) return nestedErr
      }
      if (!hasDefault(rawProp)) continue
      let candidate: unknown
      try { candidate = assertJsonSafe(rawProp['default'], { path: `${propPath}.default` }) }
      catch (error) { return `${propPath}.default is not JSON-safe: ${errorMessageOf(error)}` }
      candidate = completeNestedDefaults(rawProp, candidate, new Set())
      const formIssue = schemaFormInputIssues(rawProp, candidate)[0]
      if (formIssue) return `${propPath}.default${formIssue.instancePath} ${formIssue.message}`
      const subSchema: Record<string, unknown> = { ...rawProp }
      if (rootDefs !== undefined && !Object.hasOwn(subSchema, '$defs')) subSchema['$defs'] = rootDefs
      if (rootDefinitions !== undefined && !Object.hasOwn(subSchema, 'definitions')) subSchema['definitions'] = rootDefinitions
      try { validateOrThrow(subSchema as JsonSchema, candidate, 'invalid default') }
      catch (error) { return `${propPath}.default is invalid: ${errorMessageOf(error).replace(/^invalid default:\s*/, '')}` }
    }
    return undefined
  } finally {
    visited.delete(schemaNode)
  }
}

function workflowFormMetadataIssue(schema: JsonSchema, path: string): string | undefined {
  const issue = schemaFormMetadataIssue(schema)
  if (issue) return `${path} ${issue}`
  for (const key of ['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas']) {
    const fields = schema[key]
    if (!isPlainObject(fields)) continue
    for (const [name, child] of Object.entries(fields)) {
      if (isPlainObject(child)) {
        const invalid = workflowFormMetadataIssue(child, schemaValuePath(schemaValuePath(path, key), name))
        if (invalid) return invalid
      }
    }
  }
  for (const key of ['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else', 'oneOf', 'anyOf', 'allOf', 'prefixItems']) {
    const subset = schema[key]
    const children = Array.isArray(subset) ? subset : [subset]
    for (const [index, child] of children.entries()) {
      if (isPlainObject(child)) {
        const location = schemaValuePath(path, key)
        const invalid = workflowFormMetadataIssue(child, Array.isArray(subset) ? schemaValuePath(location, index) : location)
        if (invalid) return invalid
      }
    }
  }
}

export function compileWorkflowObjectSchema(schema: unknown, label = 'schema'): SchemaCompilation {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return { ok: false, message: `${label} must be a JSON Schema object.` }
  }
  const root = schema as Record<string, unknown>
  if (root['type'] !== 'object') {
    return {
      ok: false,
      message:
        label === 'agent() opts.schema'
          ? 'agent() opts.schema must have `type: "object"` at its root — it becomes the structured-output contract, and a non-object root is not something a model can be asked to fill.'
          : `${label} must have \`type: "object"\` at its root.`,
    }
  }
  let serialized: string
  try { serialized = JSON.stringify(root) }
  catch { return { ok: false, message: `${label} must be JSON-serializable.` } }
  if (serialized.length > MAX_SCHEMA_BYTES) {
    return { ok: false, message: `${label} is too large (${serialized.length} bytes; the limit is ${MAX_SCHEMA_BYTES}).` }
  }
  try { assertSchemaCompilable(root as JsonSchema) }
  catch (error) { return { ok: false, message: `${label} is not a schema this runtime can validate: ${errorMessageOf(error)}` } }
  if (label.includes('meta.inputSchema')) {
    const metadata = workflowFormMetadataIssue(root, label)
    if (metadata) return { ok: false, message: metadata }
  }
  const defaultError = validateSchemaPropertyDefaults(root, root, label)
  if (defaultError !== undefined) return { ok: false, message: defaultError }
  return {
    ok: true,
    compiled: {
      schema: root,
      check(value: unknown): true | string {
        try { validateOrThrow(root as JsonSchema, value, 'schema mismatch'); return true }
        catch (error) { return errorMessageOf(error).replace(/^schema mismatch:\s*/, '') }
      },
    },
  }
}

export function validateWorkflowInputArgs(
  schema: Record<string, unknown>,
  args: unknown,
  options?: ValidateWorkflowInputArgsOptions,
): { ok: true; args: unknown } | { ok: false; message: string; errors?: SchemaFormInputIssue[] } {
  const compiled = compileWorkflowObjectSchema(schema, 'meta.inputSchema')
  if (!compiled.ok) return compiled
  const raw = args === undefined ? {} : args
  const candidate = options?.applyDefaults !== false && isPlainObject(raw) ? applyObjectSchemaDefaults(schema, raw) : raw
  const errors = schemaFormInputIssues(schema, candidate)
  if (errors.length > 0) return {
    ok: false, errors,
    message: `workflow args do not match meta.inputSchema: ${errors.slice(0, 5).map(({ instancePath, message }) => `${instancePath} ${message}`).join(', ')}`,
  }
  const validator = compileValidator(schema)
  if (validator.check(candidate)) return { ok: true, args: candidate }
  const validation = validator.errors(candidate)
  return { ok: false, message: `workflow args do not match meta.inputSchema: ${formatValidationIssues(validation)}`, errors: validation.map(({ instancePath, message }) => ({ instancePath: instancePath ?? '', message: message ?? 'is invalid' })) }
}

/**
 * 无参可运行判定，与实际启动同源：省略 `args` 视为 `{}`，按 `meta.inputSchema` 补全 `default` 后严格校验。
 * 未声明 `inputSchema` 的脚本在入口不做参数校验，恒可无参运行。
 */
export function canRunWithoutArgs(inputSchema: Record<string, unknown> | undefined): boolean {
  return inputSchema === undefined || validateWorkflowInputArgs(inputSchema, undefined).ok
}

/**
 * 预设参数（base）与本次运行显式入参（override）的合并：仅对 `schema.properties` 中显式声明、且子 Schema 自带
 * `properties` 的对象属性递归合并，让本次输入只改嵌套对象的个别字段而不必复述整个对象；数组、未声明键、
 * 无 `properties` 的对象与 `null`（Schema 合法值，不是「缺省」）沿用顶层浅合并的整体替换语义。
 * 两侧先经 VM 边界检查（非 JSON 值、原型污染键均拒绝并给出字段路径）。
 */
export function mergeWorkflowArgs(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  try {
    assertBoundarySafe(base, 'preset.args')
    assertBoundarySafe(override, 'args')
  } catch (error) {
    return { ok: false, message: errorMessageOf(error) }
  }
  return { ok: true, args: mergePlainObjects(base, override, schema) }
}

function inactiveFields(schema: JsonSchema, value: Record<string, unknown>): ReadonlySet<string> | undefined {
  const condition = readSchemaFieldCondition(schema)
  if (!condition) return undefined
  const props = schema['properties'] as Record<string, JsonSchema>
  const selector = Object.hasOwn(value, condition.field) ? value[condition.field] : props[condition.field]?.['default']
  return activeSchemaFieldBranch(condition, selector).forbidden
}

export function inactiveWorkflowArgumentPaths(schema: JsonSchema | undefined, value: unknown): Set<string> {
  const result = new Set<string>()
  if (!schema || !isPlainObject(value)) return result
  function visit(node: JsonSchema, data: Record<string, unknown>, path: string): void {
    const forbidden = inactiveFields(node, data)
    const properties = node['properties']
    if (!isPlainObject(properties)) return
    for (const [key, child] of Object.entries(properties)) {
      const childPath = schemaValuePath(path, key)
      if (forbidden?.has(key)) result.add(childPath)
      else if (isPlainObject(child) && isPlainObject(child['properties'])) {
        const next = Object.hasOwn(data, key) ? data[key] : child['default']
        visit(child, isPlainObject(next) ? next : {}, childPath)
      }
    }
  }
  visit(schema, value, '')
  return result
}

function mergePlainObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  schema: JsonSchema | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(base)) definePlainJsonProperty(out, key, value)
  const properties = schema?.['properties']
  for (const [key, overrideValue] of Object.entries(override)) {
    const sub = isPlainObject(properties) && Object.hasOwn(properties, key) ? properties[key] : undefined
    const baseValue = Object.hasOwn(out, key) ? out[key] : undefined
    const recurse = isPlainObject(sub) && isPlainObject(sub['properties']) && isPlainObject(baseValue) && isPlainObject(overrideValue)
    definePlainJsonProperty(out, key, recurse ? mergePlainObjects(baseValue, overrideValue, sub) : overrideValue)
  }
  if (schema) {
    for (const key of inactiveFields(schema, out) ?? []) if (!Object.hasOwn(override, key)) delete out[key]
  }
  return out
}

const boundaryError = (what: string, path: string): WorkflowRuntimeError =>
  new WorkflowRuntimeError(`Cannot pass ${what} across the workflow VM boundary (at ${path}).`)

const REJECTED_PRIMITIVES: Readonly<Record<string, string>> = { bigint: 'a BigInt', symbol: 'a symbol', function: 'a function' }

function walkBoundary(value: unknown, path: string, seen: Set<object>, allowRootUndefined: boolean): void {
  if (value === null) return
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return
  if (kind === 'number') { if (!Number.isFinite(value)) throw boundaryError('a non-finite number', path); return }
  if (kind === 'undefined') { if (!allowRootUndefined) throw boundaryError('undefined', path); return }
  if (kind !== 'object') throw boundaryError(REJECTED_PRIMITIVES[kind] ?? `a ${kind}`, path)
  const object = value as object
  if (seen.has(object)) throw boundaryError('a circular structure', path)
  seen.add(object)
  if (Object.getOwnPropertySymbols(object).length > 0) throw boundaryError('an object with symbol keys', path)
  if (Array.isArray(object)) {
    for (let i = 0; i < object.length; i++) {
      if (!Object.hasOwn(object, i)) throw boundaryError('a sparse array', `${path}[${i}]`)
      walkBoundary(object[i], `${path}[${i}]`, seen, false)
    }
  } else {
    const proto = Object.getPrototypeOf(object)
    if (proto !== null && proto !== Object.prototype) throw boundaryError('a non-plain object', path)
    for (const [key, entry] of Object.entries(object)) {
      if (FORBIDDEN_JSON_KEY_SET.has(key)) throw boundaryError(`the forbidden prototype key "${key}"`, `${path}.${key}`)
      walkBoundary(entry, `${path}.${key}`, seen, false)
    }
  }
  seen.delete(object)
}

export function assertBoundarySafe(value: unknown, path: string, allowRootUndefined = path === 'args'): void {
  walkBoundary(value, path, new Set(), allowRootUndefined)
}

export const defaultWorkflowConcurrency = (cpuCount = availableParallelism()): number =>
  Math.max(2, Math.min(32, cpuCount * 2))

/** Deterministic key-sorted JSON serialization for journal fingerprint stability. */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonStringify(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const parts: string[] = []
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) parts.push(`${JSON.stringify(key)}:${canonicalJsonStringify(obj[key])}`)
  }
  return `{${parts.join(',')}}`
}

/** Value-level redaction covering plain objects including `Object.create(null)` (fixes null-proto leak). */
export function redactPlainValue(value: unknown, redactText: (text: string) => string): unknown {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map((item) => redactPlainValue(item, redactText))
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) out[key] = redactPlainValue(entry, redactText)
      return out
    }
  }
  return value
}

export function normalizeWorkflowArgs(raw: unknown): unknown {
  let current = raw
  for (let i = 0; i < 2 && typeof current === 'string'; i++) {
    const trimmed = current.trim()
    if (!/^(\{[\s\S]*\}|\[[\s\S]*\]|"[\s\S]*")$/.test(trimmed)) break
    try { current = JSON.parse(trimmed) } catch { break }
  }
  return current
}

export const preview = (text: string): string =>
  text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1)}…`

export function derivedLabel(prompt: string): string {
  const line = (prompt.split('\n', 1)[0] ?? '').trim()
  return line.length <= 60 ? line || 'agent' : `${line.slice(0, 59)}…`
}

export const scopedResumeKey = (workflowRootPath: string, label: string): string => `${workflowRootPath}:${label}`

export const agentRetryPrompt = (originalPrompt: string, failedAttempt: number, reason: string): string =>
  `${originalPrompt}\n\n[attempt ${failedAttempt} failed]\n${reason}\nFix the problem above and complete the original task.`

export function hasValidScopeIdentity(value: unknown): value is JournalScope {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return (
    typeof e['scopePath'] === 'string' && e['scopePath'].length <= 4096 &&
    /^root(?:\/(?:0|[1-9][0-9]*))*$/.test(e['scopePath']) &&
    Number.isSafeInteger(e['scopeCallIndex']) && (e['scopeCallIndex'] as number) >= 0
  )
}

export function readCallScope(payload: unknown): JournalScope {
  if (!hasValidScopeIdentity(payload)) throw new WorkflowRuntimeError('Workflow call scope identity is invalid.')
  return { scopePath: payload.scopePath, scopeCallIndex: payload.scopeCallIndex }
}

export const isValidAttachments = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string' && id.trim() !== '')

export const compileJsonSchema = (schema: unknown): SchemaCompilation =>
  compileWorkflowObjectSchema(schema, 'agent() opts.schema')

export function applySchema(result: WorkflowSpawnResult, compiled: CompiledSchema): WorkflowSpawnResult {
  let parsed: unknown
  try { parsed = JSON.parse(result.text ?? '') }
  catch { return { ...result, ok: false, error: 'The agent did not return structured output: its answer was not JSON.' } }
  const verdict = compiled.check(parsed)
  return verdict === true
    ? result
    : { ...result, ok: false, error: `The agent's answer did not match the requested schema: ${verdict}` }
}

export interface ApplyGateInput {
  result: WorkflowSpawnResult
  command: string
  agentId: string
  runGate: NonNullable<WorkflowHost['runGate']> | undefined
  reported?: WorkflowGateResult
  gateTimeoutMs?: number
  effectiveCwd?: string
}

export async function applyGate(input: ApplyGateInput): Promise<WorkflowSpawnResult> {
  const { result, command, agentId, runGate, reported, gateTimeoutMs, effectiveCwd } = input
  let outcome = reported ?? result.gate
  if (outcome === undefined) {
    if (runGate === undefined) throw new WorkflowRuntimeError('This workflow host cannot run gate commands.')
    outcome = await runGate(command, omitUndefined({ agentId, cwd: effectiveCwd, gateTimeoutMs }))
  }
  const kept = { ...result, gate: outcome, ...(outcome.timedOut === true ? { timedOut: true } : {}) }
  if (outcome.ok) return kept
  const { text: _discarded, ...rest } = kept
  const output = outcome.output.trim()
  const detail =
    output !== '' ? output
      : outcome.timedOut === true ? `Gate command timed out: ${command}`
      : outcome.exitCode !== undefined && outcome.exitCode !== null ? `Gate command failed with exit code ${outcome.exitCode}: ${command}`
      : `Gate command failed: ${command}`
  return { ...rest, ok: false, error: detail }
}

// ---------------------------------------------------------------------------
// Declarative option validators (single-source parser tables -> runtime + types)
// ---------------------------------------------------------------------------

const reqText = (what: string) => (v: unknown): string => {
  if (typeof v !== 'string' || v.trim() === '') throw new ScriptCallOptionError(`${what} requires a non-empty string.`)
  return v
}
const optText = (what: string) => (v: unknown): string | undefined => (v === null ? undefined : reqText(what)(v))
const checkedOptText = <T extends string = string>(what: string, check: (s: string) => string | undefined) =>
  (v: unknown): T | undefined => {
    const s = optText(what)(v)
    if (s !== undefined) { const err = check(s); if (err !== undefined) throw new ScriptCallOptionError(err) }
    return s as T | undefined
  }
const intRange = (min: number, max: number, msg: string) => (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ScriptCallOptionError(msg)
  return v
}
const boolOpt = (msg: string) => (v: unknown): boolean => {
  if (typeof v !== 'boolean') throw new ScriptCallOptionError(msg)
  return v
}
const asRecord = (v: unknown, msg: string): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ScriptCallOptionError(msg)
  return v as Record<string, unknown>
}

type ParserTable = Record<string, (v: unknown) => unknown>
type ParsedOf<P extends ParserTable> = { [K in keyof P]?: Exclude<ReturnType<P[K]>, undefined> }

function parseOpts<P extends ParserTable>(
  raw: unknown,
  objMsg: string,
  parsers: P,
  formatUnknown: (key: string) => string,
  opts?: { allowNull?: boolean; extraAllowed?: string },
): ParsedOf<P> {
  if (raw === undefined || (opts?.allowNull && raw === null)) return {}
  const obj = asRecord(raw, objMsg)
  for (const key of Object.keys(obj)) {
    if (key !== opts?.extraAllowed && !Object.hasOwn(parsers, key)) throw new ScriptCallOptionError(formatUnknown(key))
  }
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(parsers)) {
    if (obj[key] === undefined) continue
    const val = parsers[key]!(obj[key])
    if (val !== undefined) out[key] = val
  }
  return out as ParsedOf<P>
}

const AGENT_PARSERS = {
  label: optText('agent() opts.label'),
  phase: optText('agent() opts.phase'),
  model: optText('agent() opts.model'),
  agentType: checkedOptText('agent() opts.agentType', (s) => {
    const err = agentTypeSyntaxError(s)
    return err !== undefined ? `agent() opts.agentType: ${err}` : undefined
  }),
  isolation: checkedOptText<'worktree'>('agent() opts.isolation', (s) =>
    s !== 'worktree' ? 'agent() opts.isolation must be "worktree".' : undefined,
  ),
  gate: optText('agent() opts.gate'),
  resume: optText('agent() opts.resume'),
  effort: checkedOptText('agent() opts.effort', (s) =>
    !EFFORT_SET.has(s) ? `agent() opts.effort must be one of: ${EFFORT_LEVELS.join(', ')}.` : undefined,
  ),
  schema: (v: unknown): Record<string, unknown> => {
    const obj = asRecord(v, 'agent() opts.schema must be a JSON Schema object.')
    assertBoundarySafe(obj, 'agent() opts.schema')
    return obj
  },
  attachments: (v: unknown): string[] => {
    if (!isValidAttachments(v)) {
      throw new ScriptCallOptionError('agent() opts.attachments must be an array of non-empty string artifact IDs.')
    }
    return v
  },
  maxSubagentDepth: intRange(1, HARD_MAX_SUBAGENT_DEPTH, `agent() opts.maxSubagentDepth must be an integer between 1 and ${HARD_MAX_SUBAGENT_DEPTH}.`),
  nodeId: checkedOptText('agent() opts.nodeId', (s) =>
    !isValidNodeId(s) ? `agent() opts.nodeId must match ${NODE_ID_PATTERN}.` : undefined,
  ),
  cwd: optText('agent() opts.cwd'),
  timeoutMs: intRange(1_000, 3_600_000, 'agent() opts.timeoutMs must be an integer between 1000 and 3600000 (milliseconds).'),
  gateTimeoutMs: intRange(1_000, ENV_EXEC_MAX_TIMEOUT_MS, `agent() opts.gateTimeoutMs must be an integer between 1000 and ${ENV_EXEC_MAX_TIMEOUT_MS} (milliseconds).`),
  maxAttempts: intRange(1, MAX_AGENT_ATTEMPTS, `agent() opts.maxAttempts must be an integer between 1 and ${MAX_AGENT_ATTEMPTS}.`),
} satisfies ParserTable
const AGENT_KEYS = Object.keys(AGENT_PARSERS).join(', ')

export type ValidatedAgentCall = { prompt: string } & ParsedOf<typeof AGENT_PARSERS>

const RESUME_CONFLICTS: ReadonlyArray<readonly [keyof typeof AGENT_PARSERS, string]> = [
  ['agentType', 'a resumed agent keeps the agent type it was started with.'],
  ['model', 'a resumed agent keeps the model it was started with.'],
  ['isolation', 'a resumed agent keeps the working tree it was started in.'],
  ['nodeId', 'a resumed agent keeps the compute node it was started on.'],
  ['cwd', 'a resumed agent keeps the working directory it was started in.'],
  ['effort', 'a resumed agent keeps the reasoning effort it was started with.'],
]

/** Single-source option validation for `agent()`, `agent.withMeta()`, and `goal()`. */
export function validateAgentCallOptions(rawPrompt: unknown, rawOpts: unknown, goalMode = false): ValidatedAgentCall {
  let prompt: string
  let parsed: ParsedOf<typeof AGENT_PARSERS>
  if (goalMode) {
    const spec = asRecord(rawOpts, 'goal(spec) expects an options object.')
    for (const k of Object.keys(spec)) {
      if (k !== 'objective' && !Object.hasOwn(AGENT_PARSERS, k)) {
        throw new ScriptCallOptionError(`goal() spec.${k} is not a recognised option. Supported: objective, ${AGENT_KEYS}.`)
      }
    }
    prompt = reqText('goal() spec.objective')(spec['objective'])
    parsed = parseOpts(spec, '', AGENT_PARSERS, () => '', { extraAllowed: 'objective' })
    if (parsed.maxAttempts === undefined) parsed.maxAttempts = 3
  } else {
    prompt = reqText('agent(prompt)')(rawPrompt)
    parsed = parseOpts(
      rawOpts, 'agent(prompt, opts) expects opts to be an object.', AGENT_PARSERS,
      (k) => `agent() opts.${k} is not a recognised option. Supported: ${AGENT_KEYS}.`, { allowNull: true },
    )
  }
  if (parsed.gateTimeoutMs !== undefined && parsed.gate === undefined) {
    throw new ScriptCallOptionError('agent() opts.gateTimeoutMs requires opts.gate: it bounds how long the gate command may run.')
  }
  if (parsed.resume !== undefined) {
    for (const [field, reason] of RESUME_CONFLICTS) {
      if (parsed[field] !== undefined) {
        throw new ScriptCallOptionError(`agent() opts.resume and opts.${field} are mutually exclusive: ${reason}`)
      }
    }
  }
  return { prompt, ...parsed }
}

const ACTION_PARSERS = {
  idempotent: boolOpt('action() opts.idempotent must be a boolean.'),
  label: reqText('action() opts.label'),
  phase: reqText('action() opts.phase'),
} satisfies ParserTable
export type ValidatedActionCall = { actionId: string; input: Record<string, unknown> } & ParsedOf<typeof ACTION_PARSERS>

export function validateActionCallOptions(rawActionId: unknown, rawInput: unknown, rawOpts: unknown): ValidatedActionCall {
  const actionId = reqText('action(actionId, input, opts)')(rawActionId)
  const input = asRecord(rawInput === undefined ? {} : rawInput, 'action(actionId, input, opts) expects input to be a JSON object.')
  assertBoundarySafe(input, `action('${actionId}') input`)
  return {
    actionId, input,
    ...parseOpts(rawOpts, 'action(actionId, input, opts) expects opts to be an object.', ACTION_PARSERS,
      (k) => `action() unknown option '${k}'. Allowed: idempotent, label, phase.`),
  }
}

const SLEEP_PARSERS = { label: reqText('sleep() opts.label'), phase: reqText('sleep() opts.phase') } satisfies ParserTable
const parseSleepMs = intRange(0, MAX_WORKFLOW_SLEEP_MS, `sleep(ms) requires an integer between 0 and ${MAX_WORKFLOW_SLEEP_MS}.`)
export type ValidatedSleepCall = { ms: number } & ParsedOf<typeof SLEEP_PARSERS>

export function validateSleepCallOptions(rawMs: unknown, rawOpts: unknown): ValidatedSleepCall {
  return {
    ms: parseSleepMs(rawMs),
    ...parseOpts(rawOpts, 'sleep() opts must be an object.', SLEEP_PARSERS,
      (k) => `sleep() opts contains unknown key '${k}' (allowed: label, phase).`),
  }
}

const NODE_WF_PARSERS = {
  nodeId: (v: unknown): string => {
    if (typeof v !== 'string' || !isValidNodeId(v)) throw new ScriptCallOptionError(`workflow() opts.nodeId must match ${NODE_ID_PATTERN}.`)
    return v
  },
  cwd: reqText('workflow() opts.cwd'),
  timeoutMs: intRange(1_000, ENV_EXEC_MAX_TIMEOUT_MS, `workflow() opts.timeoutMs must be an integer between 1000 and ${ENV_EXEC_MAX_TIMEOUT_MS}.`),
  idempotent: boolOpt('workflow() opts.idempotent must be a boolean.'),
  label: reqText('workflow() opts.label'),
  phase: reqText('workflow() opts.phase'),
} satisfies ParserTable
export type ValidatedNodeWorkflowCallOptions = ParsedOf<typeof NODE_WF_PARSERS>

export function validateNodeWorkflowCallOptions(rawOpts: unknown): ValidatedNodeWorkflowCallOptions {
  return parseOpts(rawOpts, 'workflow() opts must be an object.', NODE_WF_PARSERS,
    (k) => `workflow() opts contains unknown key '${k}' (allowed: nodeId, cwd, timeoutMs, idempotent, label, phase).`)
}

export function executionSnapshotOf(node: {
  nodeId?: string; conversationId?: number; executionId?: string; effectiveCwd?: string; worktree?: unknown
}): JournalAgentExecution | undefined {
  const snap = omitUndefined<JournalAgentExecution>({
    nodeId: node.nodeId, conversationId: node.conversationId, executionId: node.executionId,
    effectiveCwd: node.effectiveCwd, worktree: node.worktree as Record<string, unknown> | undefined,
  })
  return Object.keys(snap).length > 0 ? snap : undefined
}

export const unawaitedLaunchMessage = (labels: readonly string[]): string =>
  `workflow script completed with unawaited launch(es): ${labels.map((l) => `'${l}'`).join(', ')}. Await or return each launch.`

export function validateScript(script: string): { meta: WorkflowMeta; body: string } {
  if (script.length > MAX_SCRIPT_LENGTH) {
    throw new WorkflowRuntimeError(`Workflow script is ${script.length} characters, over the limit of ${MAX_SCRIPT_LENGTH}.`)
  }
  if (CONTROL_CHARACTERS.test(script)) {
    throw new WorkflowRuntimeError('Workflow script contains control characters. Only tab, carriage return and newline are allowed.')
  }
  return extractMeta(script)
}

export function precheckScriptSyntax(script: string): { meta: WorkflowMeta; body: string } {
  const { meta, body } = validateScript(script)
  if (meta.runtime === 'node') {
    if (!hasDefaultExport(script)) {
      throw new WorkflowRuntimeError(
        'Node runtime scripts (`meta.runtime: "node"`) must export a default async function: `export default async function ({ args, exec, sh, poll }) { ... }`.',
      )
    }
    return { meta, body }
  }
  try { new Script(`(async () => {\n${body}\n})()`, { filename: 'workflow-syntax-precheck.js', lineOffset: -1 }) }
  catch (error) { throw new WorkflowRuntimeError(`Workflow script has a syntax error: ${errorMessageOf(error)}`) }
  return { meta, body }
}
