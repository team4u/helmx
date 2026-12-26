/**
 * dsl/meta.ts — Comment-safe pure-literal `export const meta = { ... }` extraction.
 */
import { createContext, Script } from 'node:vm'
import { ENV_EXEC_MAX_TIMEOUT_MS, errorMessageOf } from '@helmx/protocol'
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES, MAX_WORKFLOW_PHASES } from '../budgets.js'
import { assertBoundarySafe, compileWorkflowObjectSchema, MAX_SCRIPT_LENGTH, omitUndefined, WorkflowRuntimeError } from './boundary.js'
import type { MetaExtraction, WorkflowMeta, WorkflowPhaseMeta, WorkflowRuntimeKind } from './types.js'

export class WorkflowMetaError extends Error {}

// 仅用于兜底拒绝不终止的 meta 表达式（如自旋 IIFE），不是延迟预算：纯字面量求值远低于 1ms，
// 但高负载机器（CI 并发 + GC 停顿 / 线程饥饿）下 vm 看门狗按墙钟计时，100ms 会误杀合法脚本。
const META_EVAL_TIMEOUT_MS = 2_000
const PURE_LITERAL_HINT =
  'The `meta` object must be a PURE LITERAL — no variables, function calls, spreads, or template interpolation.'

/** Single-line determinism prelude shared by meta evaluation and the worker VM root context. */
export const DETERMINISM_PRELUDE =
  'const Date = (function () {' +
  ' const RealDate = globalThis.Date;' +
  ' const die = function (what) {' +
  ' throw new Error(what + " is unavailable in workflow scripts (breaks resume). " +' +
  '   "Stamp results after the workflow returns, or pass timestamps via args.");' +
  ' };' +
  ' RealDate.now = function () { return die("Date.now()"); };' +
  ' Math.random = function () { return die("Math.random()"); };' +
  ' const Restricted = class WorkflowDate extends RealDate {' +
  ' constructor() { if (arguments.length === 0) die("new Date()"); super(...arguments); }' +
  ' };' +
  ' Object.defineProperty(globalThis, "Date", { value: Restricted, writable: false, configurable: false });' +
  ' return Restricted;' +
  '})();'

function fail(message: string): never {
  throw new WorkflowMetaError(message)
}

const isIdentChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
const matchKeyword = (source: string, i: number, word: string): boolean =>
  source.startsWith(word, i) && !isIdentChar(source[i - 1]) && !isIdentChar(source[i + word.length])

function isRegexPosition(source: string, i: number): boolean {
  let j = i - 1
  while (j >= 0 && /\s/.test(source.charAt(j))) j--
  return j < 0 || !/[\w$)\]]/.test(source.charAt(j))
}

function skipWhitespaceAndComments(source: string, i: number): number {
  while (i < source.length) {
    const c = source[i]
    const next = source[i + 1]
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') i++
    else if (c === '/' && next === '/') { i += 2; while (i < source.length && source[i] !== '\n') i++ }
    else if (c === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++
      if (i >= source.length) return source.length
      i += 2
    } else break
  }
  return i
}

function scanTopLevelCode<T>(source: string, onTopLevel: (i: number, c: string) => T | undefined): T | undefined {
  let i = 0
  let braceDepth = 0
  while (i < source.length) {
    const c = source[i]!
    const next = source[i + 1]
    if (c === '/' && next === '/') { i += 2; while (i < source.length && source[i] !== '\n') i++ }
    else if (c === '/' && next === '*') { i += 2; while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++; i += 2 }
    else if (c === "'" || c === '"') { i++; while (i < source.length && source[i] !== c && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1; i++ }
    else if (c === '`') { i++; while (i < source.length && source[i] !== '`') i += source[i] === '\\' ? 2 : 1; i++ }
    else if (c === '{') { braceDepth++; i++ }
    else if (c === '}') { if (braceDepth > 0) braceDepth--; i++ }
    else {
      if (braceDepth === 0) {
        const hit = onTopLevel(i, c)
        if (hit !== undefined) return hit
      }
      i++
    }
  }
  return undefined
}

function findMetaDeclaration(source: string): { exportAt: number; afterEquals: number } | undefined {
  return scanTopLevelCode(source, (i) => {
    if (!matchKeyword(source, i, 'export')) return undefined
    const p1 = skipWhitespaceAndComments(source, i + 6)
    if (!matchKeyword(source, p1, 'const')) return undefined
    const p2 = skipWhitespaceAndComments(source, p1 + 5)
    if (!matchKeyword(source, p2, 'meta')) return undefined
    const p3 = skipWhitespaceAndComments(source, p2 + 4)
    return source[p3] === '=' && source[p3 + 1] !== '=' ? { exportAt: i, afterEquals: p3 + 1 } : undefined
  })
}

export const hasMetaDeclaration = (source: string): boolean => findMetaDeclaration(source) !== undefined

export function hasDefaultExport(source: string): boolean {
  return (
    scanTopLevelCode(source, (i, c) => {
      if (c !== 'e' || !matchKeyword(source, i, 'export')) return undefined
      return matchKeyword(source, skipWhitespaceAndComments(source, i + 6), 'default') ? true : undefined
    }) === true
  )
}

type ScanMode = 'code' | 'line-comment' | 'block-comment' | 'single' | 'double' | 'template' | 'regex'

function scanObjectLiteral(source: string, open: number): { end: number; sawInterpolation: boolean } {
  let i = open
  let depth = 0
  let mode: ScanMode = 'code'
  let inRegexCharClass = false
  const templateStack: number[] = []
  let sawInterpolation = false

  while (i < source.length) {
    const c = source[i]
    const next = source[i + 1]
    switch (mode) {
      case 'code':
        if (c === '/' && next === '/') { mode = 'line-comment'; i += 2 }
        else if (c === '/' && next === '*') { mode = 'block-comment'; i += 2 }
        else if (c === "'") { mode = 'single'; i++ }
        else if (c === '"') { mode = 'double'; i++ }
        else if (c === '`') { mode = 'template'; i++ }
        else if (c === '/' && isRegexPosition(source, i)) { inRegexCharClass = false; mode = 'regex'; i++ }
        else if (c === '{') { depth++; i++ }
        else if (c === '}') {
          depth--; i++
          if (templateStack.length > 0 && depth === templateStack[templateStack.length - 1]) {
            templateStack.pop()
            mode = 'template'
          } else if (depth === 0) return { end: i, sawInterpolation }
        } else i++
        break
      case 'line-comment':
        if (c === '\n') mode = 'code'
        i++
        break
      case 'block-comment':
        if (c === '*' && next === '/') { mode = 'code'; i += 2 } else i++
        break
      case 'single':
      case 'double':
        if (c === '\\') { i += 2; break }
        if (c === (mode === 'single' ? "'" : '"') || c === '\n') mode = 'code'
        i++
        break
      case 'regex':
        if (c === '\\') { i += 2; break }
        if (c === '[') inRegexCharClass = true
        else if (c === ']') inRegexCharClass = false
        else if ((c === '/' && !inRegexCharClass) || c === '\n') { inRegexCharClass = false; mode = 'code' }
        i++
        break
      case 'template':
        if (c === '\\') { i += 2; break }
        if (c === '`') { mode = 'code'; i++ }
        else if (c === '$' && next === '{') {
          sawInterpolation = true
          templateStack.push(depth)
          depth++
          mode = 'code'
          i += 2
        } else i++
        break
    }
  }
  return { end: -1, sawInterpolation }
}

function assertPhases(value: unknown): WorkflowPhaseMeta[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) fail('`meta.phases` must be an array of { title, detail?, model? } objects.')
  if (value.length > MAX_WORKFLOW_PHASES) fail(`\`meta.phases\` exceeds ${MAX_WORKFLOW_PHASES} entries.`)
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`\`meta.phases[${index}]\` must be an object with a \`title\`.`)
    }
    const { title, detail, model } = entry as Record<string, unknown>
    if (typeof title !== 'string' || title.trim() === '') fail(`\`meta.phases[${index}].title\` must be a non-empty string.`)
    if (detail !== undefined && typeof detail !== 'string') fail(`\`meta.phases[${index}].detail\` must be a string.`)
    if (model !== undefined && typeof model !== 'string') fail(`\`meta.phases[${index}].model\` must be a string.`)
    return omitUndefined({ title, detail, model })
  })
}

export function extractMeta(source: string): MetaExtraction {
  const decl = findMetaDeclaration(source)
  if (!decl) fail('A workflow script must begin with `export const meta = { name, description }`.\n' + PURE_LITERAL_HINT)

  const open = skipWhitespaceAndComments(source, decl.afterEquals)
  if (source[open] !== '{') fail('`export const meta` must be assigned an object literal.\n' + PURE_LITERAL_HINT)

  const { end: close, sawInterpolation } = scanObjectLiteral(source, open)
  if (close === -1) fail('`meta` object literal is never closed — check for an unbalanced `{`.')
  if (sawInterpolation) fail('`meta` must not use template interpolation (`${...}`).\n' + PURE_LITERAL_HINT)

  let value: unknown
  try {
    const ctx = createContext({}, { codeGeneration: { strings: false, wasm: false } })
    const rawValue = new Script(`(() => { ${DETERMINISM_PRELUDE} return (${source.slice(open, close)}); })()`, {
      filename: 'workflow-meta.js',
    }).runInContext(ctx, { timeout: META_EVAL_TIMEOUT_MS })
    value = JSON.parse(encodeBoundedJson(rawValue, MAX_WORKER_MESSAGE_BYTES, 'workflow meta')!)
    assertBoundarySafe(value, 'meta')
  } catch (error) {
    const detail = errorMessageOf(error)
    if (/timed out|Script execution/i.test(detail)) {
      fail(`\`meta\` did not finish evaluating within ${META_EVAL_TIMEOUT_MS}ms — it must be a literal, not a computation.\n` + PURE_LITERAL_HINT)
    }
    fail(`\`meta\` could not be evaluated: ${detail}\n${PURE_LITERAL_HINT}`)
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('`meta` must be an object literal.\n' + PURE_LITERAL_HINT)
  }
  const raw = value as Record<string, unknown>
  if (typeof raw['name'] !== 'string' || raw['name'].trim() === '') fail('`meta.name` is required and must be a non-empty string.')
  if (typeof raw['description'] !== 'string' || raw['description'].trim() === '') fail('`meta.description` is required and must be a non-empty string.')
  if (raw['whenToUse'] !== undefined && typeof raw['whenToUse'] !== 'string') fail('`meta.whenToUse` must be a string.')

  let runtime: WorkflowRuntimeKind | undefined
  if (raw['runtime'] !== undefined) {
    if (raw['runtime'] !== 'workflow' && raw['runtime'] !== 'node') fail('`meta.runtime` must be "workflow" or "node".')
    runtime = raw['runtime']
  }
  let idempotent: boolean | undefined
  if (raw['idempotent'] !== undefined) {
    if (typeof raw['idempotent'] !== 'boolean') fail('`meta.idempotent` must be a boolean.')
    if (runtime !== 'node') fail('`meta.idempotent` is only supported when `meta.runtime` is "node".')
    idempotent = raw['idempotent']
  }
  let timeoutMs: number | undefined
  if (raw['timeoutMs'] !== undefined) {
    const t = raw['timeoutMs']
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 1_000 || t > ENV_EXEC_MAX_TIMEOUT_MS) {
      fail(`\`meta.timeoutMs\` must be an integer between 1000 and ${ENV_EXEC_MAX_TIMEOUT_MS}.`)
    }
    if (runtime !== 'node') fail('`meta.timeoutMs` is only supported when `meta.runtime` is "node".')
    timeoutMs = t
  }
  const phases = assertPhases(raw['phases'])
  let inputSchema: Record<string, unknown> | undefined
  if (raw['inputSchema'] !== undefined) {
    const compiled = compileWorkflowObjectSchema(raw['inputSchema'], '`meta.inputSchema`')
    if (!compiled.ok) fail(compiled.message)
    inputSchema = compiled.compiled.schema
  }

  const meta: WorkflowMeta = omitUndefined({
    name: raw['name'],
    description: raw['description'],
    runtime,
    idempotent,
    timeoutMs,
    whenToUse: raw['whenToUse'] as string | undefined,
    phases,
    inputSchema,
  })
  const body = `${source.slice(0, decl.exportAt)}${' '.repeat(6)}${source.slice(decl.exportAt + 6)}`
  return { meta, body }
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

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
