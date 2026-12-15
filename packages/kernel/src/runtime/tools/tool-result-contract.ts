/**
 * Tool execution result contract helpers: normalize plugin / action / hook results into
 * SDK `ToolExecutionResult` with strict plain-JSON validation, redaction, and schema checks.
 */
import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import {
  HelmxError,
  assertBoundedPresentationMeta,
  assertJsonSafe,
  compileValidator,
  formatValidationIssues,
  isPlainObject,
  s,
  safeResultText,
  validateOrThrow,
  type JsonSchema,
  type PluginToolControl,
  type PluginToolTextBlock,
} from '@helmx/protocol'

export type { ToolExecutionResult }

export interface ToolResultSchemaOptions {
  structuredOutputSchema?: JsonSchema
  presentationMetaSchema?: JsonSchema
  toolName?: string
  callId?: string
}

export interface ActionToolResultOptions extends ToolResultSchemaOptions {
  projectPresentationMeta?: (input: unknown, output: unknown) => Record<string, unknown> | undefined
  formatOutput?: (input: unknown, output: unknown) => string | PluginToolTextBlock[]
}

export interface GuardToolResultOptions extends ToolResultSchemaOptions {
  enforceSchemas?: boolean
}

const FORBIDDEN_ENVELOPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_TOOL_RESULT_KEYS = new Set(['output', 'structuredOutput', 'isError', 'details', 'diagnostics', 'usage', 'control'])
const PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES = 128 * 1024
const utf8Encoder = new TextEncoder()

const TOOL_OUTPUT_VALIDATOR = compileValidator(
  s.array(s.union([
    s.object({ type: s.literal('text'), text: s.string(), textSignature: s.optional(s.string()) }),
    s.object({ type: s.literal('image'), data: s.string(), mimeType: s.string() }),
  ])),
)
const TOOL_DIAGNOSTICS_VALIDATOR = compileValidator(
  s.array(s.object({ severity: s.enum(['info', 'warn', 'error'] as const), message: s.string(), code: s.optional(s.string()) })),
)
const TOOL_USAGE_VALIDATOR = compileValidator(
  s.object({
    input: s.number(), output: s.number(), cacheRead: s.number(), cacheWrite: s.number(), totalTokens: s.number(),
    cacheWrite1h: s.optional(s.number()), reasoning: s.optional(s.number()),
    cost: s.object({ input: s.number(), output: s.number(), cacheRead: s.number(), cacheWrite: s.number(), total: s.number(), totalFromProvider: s.optional(s.boolean()) }),
  }),
)
const TOOL_CONTROL_VALIDATOR = compileValidator(
  s.object({ addTools: s.optional(s.array(s.string())), terminate: s.optional(s.boolean()), handoff: s.optional(s.string()) }),
)
const PLUGIN_TOOL_CONTROL_VALIDATOR = compileValidator(
  s.object({ handoff: s.optional(s.string()), terminate: s.optional(s.boolean()) }),
)

function failResult(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('invalid_tool_result', message, 500, details)
}

const formatToolWhere = (options?: { toolName?: string; callId?: string }): string =>
  options?.toolName !== undefined ? `tool ${options.toolName}${options.callId !== undefined ? `(callId=${options.callId})` : ''}` : 'plugin tool'

const assertStrictJson = (value: unknown, redact: (t: string) => string, where: string, path: string): unknown =>
  assertJsonSafe(value, { label: where, path, redact, code: 'invalid_tool_result', status: 500 })

function validateSchemaField<T>(
  raw: unknown,
  validator: ReturnType<typeof compileValidator<T>>,
  redact: (t: string) => string,
  where: string,
  field: string,
): T {
  const safe = assertStrictJson(raw, redact, where, field)
  if (!validator.check(safe)) failResult(`${where} ${field} is invalid: ${formatValidationIssues(validator.errors(safe))}`, { path: field })
  return safe
}

function validatePluginToolControl(raw: unknown, redact: (t: string) => string, where: string): PluginToolControl {
  const safe = assertJsonSafe(raw, { label: where, path: 'control', requirePlainObject: true, redact, code: 'invalid_tool_result', status: 500 })
  if (!PLUGIN_TOOL_CONTROL_VALIDATOR.check(safe)) failResult(`${where} control is invalid: ${formatValidationIssues(PLUGIN_TOOL_CONTROL_VALIDATOR.errors(safe))}`, { path: 'control' })
  if (safe.handoff !== undefined) {
    if (safe.handoff.trim() === '') failResult(`${where} control.handoff must be a non-empty string`)
    const bytes = utf8Encoder.encode(safe.handoff).byteLength
    if (bytes > PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES) {
      failResult(`${where} control.handoff exceeds max byte size (${bytes} > ${PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES} bytes)`, { maxBytes: PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES, actualBytes: bytes })
    }
  }
  return safe
}

function validateStructured(raw: unknown, redact: (t: string) => string, opts: { structuredOutputSchema?: JsonSchema; requireSchema: boolean; where: string }): unknown {
  if (!opts.structuredOutputSchema && opts.requireSchema) {
    failResult(`${opts.where} returned structuredOutput without declaring structuredOutputSchema (forbidden by SDK contract; declare a schema or return plain text in output)`)
  }
  const redacted = assertStrictJson(raw, redact, opts.where, 'structuredOutput')
  if (opts.structuredOutputSchema) {
    validateOrThrow(opts.structuredOutputSchema, redacted, `${opts.where} structuredOutput does not conform to structuredOutputSchema`, 'invalid_tool_result', 500)
  }
  return redacted
}

function validateMeta(raw: unknown, redact: (t: string) => string, opts: { presentationMetaSchema?: JsonSchema; requireSchema: boolean; where: string }): Record<string, unknown> {
  if (!opts.presentationMetaSchema && opts.requireSchema) {
    failResult(`${opts.where} returned presentationMeta without declaring presentationMetaSchema`)
  }
  return assertBoundedPresentationMeta(raw, {
    label: opts.where,
    redact,
    ...(opts.presentationMetaSchema !== undefined ? { schema: opts.presentationMetaSchema } : {}),
    code: 'invalid_tool_result',
    status: 500,
  })
}

function normalizeTextBlocks(rawOutput: unknown, where: string, redact?: (t: string) => string): PluginToolTextBlock[] {
  if (typeof rawOutput === 'string') return [{ type: 'text', text: redact ? redact(rawOutput) : rawOutput }]
  if (rawOutput === undefined) return []
  if (!Array.isArray(rawOutput)) failResult(`${where} result envelope output must be a string or an array of { type: 'text', text }`)
  return rawOutput.map((block) => {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'text' || typeof (block as { text?: unknown }).text !== 'string') {
      failResult(`${where} result envelope output array only accepts { type: 'text', text } blocks`)
    }
    const text = (block as { text: string }).text
    return { type: 'text' as const, text: redact ? redact(text) : text }
  })
}

function inspectOwnDesc(raw: Record<string, unknown>, key: string) {
  const desc = Object.getOwnPropertyDescriptor(raw, key)
  const bad = desc !== undefined && (!desc.enumerable || desc.get !== undefined || desc.set !== undefined)
  return { present: bad || (desc !== undefined && desc.value !== undefined), bad, value: desc?.value }
}

function envelopeProblem(raw: Record<string, unknown>): { isEnvelope: boolean; problem?: string } {
  const hasOutput = raw['output'] !== undefined
  const hasStructured = raw['structuredOutput'] !== undefined
  const hasMeta = raw['presentationMeta'] !== undefined
  const hasError = raw['isError'] !== undefined
  const ctrl = inspectOwnDesc(raw, 'control')
  const det = inspectOwnDesc(raw, 'details')
  if (!hasOutput && !hasStructured && !hasMeta && !hasError && !ctrl.present && !det.present) return { isEnvelope: false }
  if (hasOutput && typeof raw['output'] !== 'string' && !Array.isArray(raw['output'])) return { isEnvelope: true, problem: "output must be a string or an array of { type: 'text', text }" }
  if (hasError && typeof raw['isError'] !== 'boolean') return { isEnvelope: true, problem: 'isError must be a boolean' }
  if (hasMeta && !isPlainObject(raw['presentationMeta'])) return { isEnvelope: true, problem: 'presentationMeta must be a plain JSON object' }
  if (ctrl.bad) return { isEnvelope: true, problem: 'control must be an enumerable plain data property' }
  if (ctrl.present && !isPlainObject(ctrl.value)) return { isEnvelope: true, problem: 'control must be a plain JSON object' }
  if (det.present) return { isEnvelope: true, problem: 'details is not supported in plugin tool result envelopes; use presentationMeta with presentationMetaSchema' }
  return { isEnvelope: true }
}

export function pluginToolResult(
  raw: unknown,
  redact: (text: string) => string,
  options?: ToolResultSchemaOptions,
): { output: PluginToolTextBlock[]; structuredOutput?: unknown; details?: Record<string, unknown>; isError?: boolean; control?: PluginToolControl } {
  const where = formatToolWhere(options)
  if (isPlainObject(raw)) {
    const verdict = envelopeProblem(raw)
    if (verdict.isEnvelope) {
      if (verdict.problem !== undefined) failResult(`${where} result envelope has invalid field type: ${verdict.problem}`)
      const result: { output: PluginToolTextBlock[]; structuredOutput?: unknown; details?: Record<string, unknown>; isError?: boolean; control?: PluginToolControl } = {
        output: normalizeTextBlocks(raw['output'], where, redact),
      }
      if (raw['structuredOutput'] !== undefined) {
        result.structuredOutput = validateStructured(raw['structuredOutput'], redact, { structuredOutputSchema: options?.structuredOutputSchema, requireSchema: true, where })
      }
      if (raw['presentationMeta'] !== undefined) {
        result.details = validateMeta(raw['presentationMeta'], redact, { presentationMetaSchema: options?.presentationMetaSchema, requireSchema: true, where })
      }
      if (raw['control'] !== undefined) {
        if (raw['isError'] === true) failResult(`${where} control cannot be combined with isError: true`)
        result.control = validatePluginToolControl(raw['control'], redact, where)
      }
      if (raw['isError'] === true) result.isError = true
      return result
    }
  }
  return { output: [{ type: 'text', text: safeResultText(raw, redact) }] }
}

export function actionToolResult(
  raw: unknown,
  input: unknown,
  redact: (text: string) => string,
  options?: ActionToolResultOptions,
): { output: PluginToolTextBlock[]; structuredOutput?: unknown; details?: Record<string, unknown> } {
  const where = formatToolWhere(options)
  let output: PluginToolTextBlock[]
  if (options?.formatOutput) {
    const formatted = options.formatOutput(input, raw)
    if (formatted === undefined) failResult(`${where} formatOutput must return a string or an array of { type: 'text', text }`)
    output = normalizeTextBlocks(formatted, where, redact)
  } else {
    output = [{ type: 'text', text: safeResultText(raw, redact) }]
  }
  const result: { output: PluginToolTextBlock[]; structuredOutput?: unknown; details?: Record<string, unknown> } = { output }
  if (options?.structuredOutputSchema) {
    result.structuredOutput = validateStructured(raw, redact, { structuredOutputSchema: options.structuredOutputSchema, requireSchema: true, where })
  }
  if (options?.projectPresentationMeta) {
    const rawMeta = options.projectPresentationMeta(input, raw)
    if (rawMeta !== undefined) {
      result.details = validateMeta(rawMeta, redact, { presentationMetaSchema: options.presentationMetaSchema, requireSchema: true, where })
    }
  }
  return result
}

export function guardToolExecutionResult(
  result: ToolExecutionResult,
  redact: (text: string) => string,
  options?: GuardToolResultOptions,
): ToolExecutionResult {
  const where = formatToolWhere(options)
  const requireSchema = options?.enforceSchemas === true
  if (!isPlainObject(result)) failResult(`${where} result must be a plain JSON object`)

  const out: Record<string, unknown> = {}
  for (const rawKey of Reflect.ownKeys(result)) {
    if (typeof rawKey !== 'string') failResult(`${where} result contains a symbol key (${redact(String(rawKey))})`)
    const desc = Object.getOwnPropertyDescriptor(result, rawKey)
    if (!desc || !desc.enumerable) failResult(`${where} result contains a non-enumerable property "${redact(rawKey)}"`)
    if (desc.get !== undefined || desc.set !== undefined) failResult(`${where} result contains an accessor property "${redact(rawKey)}"`)
    if (FORBIDDEN_ENVELOPE_KEYS.has(rawKey)) failResult(`${where} result contains forbidden prototype key "${rawKey}"`)
    if (!ALLOWED_TOOL_RESULT_KEYS.has(rawKey)) failResult(`${where} result contains unsupported field "${redact(rawKey)}"`)
    const val = desc.value
    switch (rawKey) {
      case 'details':
        if (val !== undefined) out['details'] = validateMeta(val, redact, { presentationMetaSchema: options?.presentationMetaSchema, requireSchema, where })
        break
      case 'structuredOutput':
        out['structuredOutput'] = validateStructured(val, redact, { structuredOutputSchema: options?.structuredOutputSchema, requireSchema, where })
        break
      case 'output':
        out['output'] = validateSchemaField(val, TOOL_OUTPUT_VALIDATOR, redact, where, 'output')
        break
      case 'isError':
        if (typeof val !== 'boolean') failResult(`${where} isError must be a boolean`)
        out['isError'] = val
        break
      case 'diagnostics':
        out['diagnostics'] = validateSchemaField(val, TOOL_DIAGNOSTICS_VALIDATOR, redact, where, 'diagnostics')
        break
      case 'usage':
        out['usage'] = validateSchemaField(val, TOOL_USAGE_VALIDATOR, redact, where, 'usage')
        break
      case 'control':
        out['control'] = validateSchemaField(val, TOOL_CONTROL_VALIDATOR, redact, where, 'control')
        break
    }
  }
  return out as ToolExecutionResult
}
