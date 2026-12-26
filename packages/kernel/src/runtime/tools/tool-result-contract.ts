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
const PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES = 128 * 1024
const utf8Encoder = new TextEncoder()

const RESULT_VALIDATORS = {
  output: compileValidator(
    s.array(s.union([
      s.object({ type: s.literal('text'), text: s.string(), textSignature: s.optional(s.string()) }),
      s.object({ type: s.literal('image'), data: s.string(), mimeType: s.string() }),
    ])),
  ),
  diagnostics: compileValidator(
    s.array(s.object({ severity: s.enum(['info', 'warn', 'error'] as const), message: s.string(), code: s.optional(s.string()) })),
  ),
  usage: compileValidator(
    s.object({
      input: s.number(), output: s.number(), cacheRead: s.number(), cacheWrite: s.number(), totalTokens: s.number(),
      cacheWrite1h: s.optional(s.number()), reasoning: s.optional(s.number()),
      cost: s.object({ input: s.number(), output: s.number(), cacheRead: s.number(), cacheWrite: s.number(), total: s.number(), totalFromProvider: s.optional(s.boolean()) }),
    }),
  ),
  control: compileValidator(
    s.object({ addTools: s.optional(s.array(s.string())), terminate: s.optional(s.boolean()), handoff: s.optional(s.string()) }),
  ),
}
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

/** Structured payload and bounded UI metadata share the declaration requirement across
 * plugin tools, exposed actions and the final SDK guard. */
function resultFields(options: ToolResultSchemaOptions | undefined, redact: (text: string) => string, requireSchema = true) {
  const where = formatToolWhere(options)
  const { structuredOutputSchema, presentationMetaSchema } = options ?? {}
  return {
    where,
    structured(raw: unknown) {
      if (!structuredOutputSchema && requireSchema) {
        failResult(`${where} returned structuredOutput without declaring structuredOutputSchema (forbidden by SDK contract; declare a schema or return plain text in output)`)
      }
      const value = assertStrictJson(raw, redact, where, 'structuredOutput')
      if (structuredOutputSchema) validateOrThrow(structuredOutputSchema, value, `${where} structuredOutput does not conform to structuredOutputSchema`, 'invalid_tool_result', 500)
      return value
    },
    meta(raw: unknown) {
      if (!presentationMetaSchema && requireSchema) failResult(`${where} returned presentationMeta without declaring presentationMetaSchema`)
      return assertBoundedPresentationMeta(raw, { label: where, redact, schema: presentationMetaSchema, code: 'invalid_tool_result', status: 500 })
    },
  }
}

function normalizeTextBlocks(rawOutput: unknown, where: string, redact: (t: string) => string): PluginToolTextBlock[] {
  if (typeof rawOutput === 'string') return [{ type: 'text', text: redact(rawOutput) }]
  if (rawOutput === undefined) return []
  if (!Array.isArray(rawOutput)) failResult(`${where} result envelope output must be a string or an array of { type: 'text', text }`)
  return rawOutput.map((block) => {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      failResult(`${where} result envelope output array only accepts { type: 'text', text } blocks`)
    }
    return { type: 'text' as const, text: redact(block.text) }
  })
}

function inspectOwnDesc(raw: Record<string, unknown>, key: string) {
  const desc = Object.getOwnPropertyDescriptor(raw, key)
  const bad = desc !== undefined && (!desc.enumerable || desc.get !== undefined || desc.set !== undefined)
  return { present: bad || (desc !== undefined && desc.value !== undefined), bad, value: desc?.value }
}

interface ToolOutput {
  output: PluginToolTextBlock[]
  structuredOutput?: unknown
  details?: Record<string, unknown>
}

interface PluginOutput extends ToolOutput {
  isError?: boolean
  control?: PluginToolControl
}

export function pluginToolResult(
  raw: unknown,
  redact: (text: string) => string,
  options?: ToolResultSchemaOptions,
): PluginOutput {
  const plain = () => ({ output: [{ type: 'text' as const, text: safeResultText(raw, redact) }] })
  if (!isPlainObject(raw)) return plain()
  const { output, structuredOutput, presentationMeta, isError } = raw
  const control = inspectOwnDesc(raw, 'control')
  const details = inspectOwnDesc(raw, 'details')
  if (output === undefined && structuredOutput === undefined && presentationMeta === undefined && isError === undefined && !control.present && !details.present) return plain()

  const { where, structured, meta } = resultFields(options, redact)
  const invalid = (reason: string) => failResult(`${where} result envelope has invalid field type: ${reason}`)
  if (output !== undefined && typeof output !== 'string' && !Array.isArray(output)) invalid("output must be a string or an array of { type: 'text', text }")
  if (isError !== undefined && typeof isError !== 'boolean') invalid('isError must be a boolean')
  if (presentationMeta !== undefined && !isPlainObject(presentationMeta)) invalid('presentationMeta must be a plain JSON object')
  if (control.bad) invalid('control must be an enumerable plain data property')
  if (control.present && !isPlainObject(control.value)) invalid('control must be a plain JSON object')
  if (details.present) invalid('details is not supported in plugin tool result envelopes; use presentationMeta with presentationMetaSchema')

  const result: PluginOutput = { output: normalizeTextBlocks(output, where, redact) }
  if (structuredOutput !== undefined) result.structuredOutput = structured(structuredOutput)
  if (presentationMeta !== undefined) result.details = meta(presentationMeta)
  if (control.present) {
    if (isError === true) failResult(`${where} control cannot be combined with isError: true`)
    result.control = validatePluginToolControl(control.value, redact, where)
  }
  if (isError === true) result.isError = true
  return result
}

export function actionToolResult(
  raw: unknown,
  input: unknown,
  redact: (text: string) => string,
  options?: ActionToolResultOptions,
): ToolOutput {
  const { where, structured, meta } = resultFields(options, redact)
  let output: PluginToolTextBlock[]
  if (options?.formatOutput) {
    const formatted = options.formatOutput(input, raw)
    if (formatted === undefined) failResult(`${where} formatOutput must return a string or an array of { type: 'text', text }`)
    output = normalizeTextBlocks(formatted, where, redact)
  } else {
    output = [{ type: 'text', text: safeResultText(raw, redact) }]
  }
  const result: ToolOutput = { output }
  if (options?.structuredOutputSchema) result.structuredOutput = structured(raw)
  const rawMeta = options?.projectPresentationMeta?.(input, raw)
  if (rawMeta !== undefined) result.details = meta(rawMeta)
  return result
}

export function guardToolExecutionResult(
  result: ToolExecutionResult,
  redact: (text: string) => string,
  options?: GuardToolResultOptions,
): ToolExecutionResult {
  const { where, structured, meta } = resultFields(options, redact, options?.enforceSchemas === true)
  if (!isPlainObject(result)) failResult(`${where} result must be a plain JSON object`)

  const out: Record<string, unknown> = {}
  for (const rawKey of Reflect.ownKeys(result)) {
    if (typeof rawKey !== 'string') failResult(`${where} result contains a symbol key (${redact(String(rawKey))})`)
    const desc = Object.getOwnPropertyDescriptor(result, rawKey)
    if (!desc || !desc.enumerable) failResult(`${where} result contains a non-enumerable property "${redact(rawKey)}"`)
    if (desc.get !== undefined || desc.set !== undefined) failResult(`${where} result contains an accessor property "${redact(rawKey)}"`)
    if (FORBIDDEN_ENVELOPE_KEYS.has(rawKey)) failResult(`${where} result contains forbidden prototype key "${rawKey}"`)
    const val = desc.value
    switch (rawKey) {
      case 'details':
        if (val !== undefined) out['details'] = meta(val)
        break
      case 'structuredOutput':
        out['structuredOutput'] = structured(val)
        break
      case 'isError':
        if (typeof val !== 'boolean') failResult(`${where} isError must be a boolean`)
        out['isError'] = val
        break
      case 'output':
      case 'diagnostics':
      case 'usage':
      case 'control':
        out[rawKey] = validateSchemaField<unknown>(val, RESULT_VALIDATORS[rawKey], redact, where, rawKey)
        break
      default:
        failResult(`${where} result contains unsupported field "${redact(rawKey)}"`)
    }
  }
  return out as ToolExecutionResult
}
