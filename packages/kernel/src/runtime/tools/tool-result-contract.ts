/**
 * Tool execution result contract helpers: normalize plugin / action / hook results into
 * SDK `ToolExecutionResult` with strict plain-JSON validation, redaction, and schema checks.
 */
import type { JsonValue } from '@earendil-works/chord/json'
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
  /**
   * When true (`HookBridge.afterTool`), returning `details` or `structuredOutput` without the corresponding
   * declared schema fails explicitly with `invalid_tool_result`.
   */
  enforceSchemas?: boolean
}

const FORBIDDEN_ENVELOPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_TOOL_RESULT_KEYS = new Set([
  'output',
  'structuredOutput',
  'isError',
  'details',
  'diagnostics',
  'usage',
  'control',
])
const PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES = 128 * 1024
const utf8Encoder = new TextEncoder()

const CONTENT_BLOCK_SCHEMA = s.union([
  s.object({ type: s.literal('text'), text: s.string(), textSignature: s.optional(s.string()) }),
  s.object({ type: s.literal('image'), data: s.string(), mimeType: s.string() }),
])
const TOOL_OUTPUT_VALIDATOR = compileValidator(s.array(CONTENT_BLOCK_SCHEMA))
const TOOL_DIAGNOSTICS_VALIDATOR = compileValidator(
  s.array(
    s.object({
      severity: s.enum(['info', 'warn', 'error'] as const),
      message: s.string(),
      code: s.optional(s.string()),
    }),
  ),
)
const TOOL_USAGE_VALIDATOR = compileValidator(
  s.object({
    input: s.number(),
    output: s.number(),
    cacheRead: s.number(),
    cacheWrite: s.number(),
    totalTokens: s.number(),
    cacheWrite1h: s.optional(s.number()),
    reasoning: s.optional(s.number()),
    cost: s.object({
      input: s.number(),
      output: s.number(),
      cacheRead: s.number(),
      cacheWrite: s.number(),
      total: s.number(),
      totalFromProvider: s.optional(s.boolean()),
    }),
  }),
)
const TOOL_CONTROL_VALIDATOR = compileValidator(
  s.object({
    addTools: s.optional(s.array(s.string())),
    terminate: s.optional(s.boolean()),
    handoff: s.optional(s.string()),
  }),
)
const PLUGIN_TOOL_CONTROL_VALIDATOR = compileValidator(
  s.object({
    handoff: s.optional(s.string()),
    terminate: s.optional(s.boolean()),
  }),
)

function formatToolWhere(options?: { toolName?: string; callId?: string }): string {
  return options?.toolName !== undefined
    ? `tool ${options.toolName}${options?.callId !== undefined ? `(callId=${options.callId})` : ''}`
    : 'plugin tool'
}

/** Strict plain-JSON validation, redaction, and deep cloning via `@helmx/protocol`'s `assertJsonSafe`. */
function assertStrictToolResultJson(
  value: unknown,
  redact: (text: string) => string,
  where: string,
  rootPath: string,
): unknown {
  return assertJsonSafe(value, {
    label: where,
    path: rootPath,
    redact,
    code: 'invalid_tool_result',
    status: 500,
  })
}

function validateSchemaField<T>(
  raw: unknown,
  validator: ReturnType<typeof compileValidator<T>>,
  redact: (text: string) => string,
  where: string,
  field: string,
): T {
  const safe = assertStrictToolResultJson(raw, redact, where, field)
  if (!validator.check(safe)) {
    throw new HelmxError(
      'invalid_tool_result',
      `${where} ${field} is invalid: ${formatValidationIssues(validator.errors(safe))}`,
      500,
      { path: field },
    )
  }
  return safe
}

function validatePluginToolControl(
  raw: unknown,
  redact: (text: string) => string,
  where: string,
): PluginToolControl {
  const safe = assertJsonSafe(raw, {
    label: where,
    path: 'control',
    requirePlainObject: true,
    redact,
    code: 'invalid_tool_result',
    status: 500,
  })
  if (!PLUGIN_TOOL_CONTROL_VALIDATOR.check(safe)) {
    throw new HelmxError(
      'invalid_tool_result',
      `${where} control is invalid: ${formatValidationIssues(PLUGIN_TOOL_CONTROL_VALIDATOR.errors(safe))}`,
      500,
      { path: 'control' },
    )
  }
  if (safe.handoff !== undefined) {
    if (safe.handoff.trim() === '') {
      throw new HelmxError('invalid_tool_result', `${where} control.handoff must be a non-empty string`, 500)
    }
    const bytes = utf8Encoder.encode(safe.handoff).byteLength
    if (bytes > PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES) {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} control.handoff exceeds max byte size (${bytes} > ${PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES} bytes)`,
        500,
        { maxBytes: PLUGIN_TOOL_CONTROL_HANDOFF_MAX_BYTES, actualBytes: bytes },
      )
    }
  }
  return safe
}

function validateAndRedactStructuredOutput(
  raw: unknown,
  redact: (text: string) => string,
  options: {
    structuredOutputSchema?: JsonSchema
    requireSchema: boolean
    where: string
  },
): unknown {
  if (options.structuredOutputSchema === undefined) {
    if (options.requireSchema) {
      throw new HelmxError(
        'invalid_tool_result',
        `${options.where} returned structuredOutput without declaring structuredOutputSchema (forbidden by SDK contract; declare a schema or return plain text in output)`,
        500,
      )
    }
    return assertStrictToolResultJson(raw, redact, options.where, 'structuredOutput')
  }
  const redacted = assertStrictToolResultJson(raw, redact, options.where, 'structuredOutput')
  validateOrThrow(
    options.structuredOutputSchema,
    redacted,
    `${options.where} structuredOutput does not conform to structuredOutputSchema`,
    'invalid_tool_result',
    500,
  )
  return redacted
}

function validateAndRedactPresentationMeta(
  raw: unknown,
  redact: (text: string) => string,
  options: {
    presentationMetaSchema?: JsonSchema
    requireSchema: boolean
    where: string
  },
): Record<string, unknown> {
  if (options.presentationMetaSchema === undefined && options.requireSchema) {
    throw new HelmxError(
      'invalid_tool_result',
      `${options.where} returned presentationMeta without declaring presentationMetaSchema`,
      500,
    )
  }
  return assertBoundedPresentationMeta(raw, {
    label: options.where,
    redact,
    ...(options.presentationMetaSchema !== undefined ? { schema: options.presentationMetaSchema } : {}),
    code: 'invalid_tool_result',
    status: 500,
  })
}

function normalizeTextBlocks(
  rawOutput: unknown,
  where: string,
  redact?: (text: string) => string,
): Array<PluginToolTextBlock> {
  if (typeof rawOutput === 'string') {
    return [{ type: 'text', text: redact ? redact(rawOutput) : rawOutput }]
  }
  if (Array.isArray(rawOutput)) {
    return rawOutput.map((block) => {
      if (
        block === null ||
        typeof block !== 'object' ||
        (block as { type?: unknown }).type !== 'text' ||
        typeof (block as { text?: unknown }).text !== 'string'
      ) {
        throw new HelmxError(
          'invalid_tool_result',
          `${where} result envelope output array only accepts { type: 'text', text } blocks`,
          500,
        )
      }
      const text = (block as { text: string }).text
      return { type: 'text' as const, text: redact ? redact(text) : text }
    })
  }
  if (rawOutput === undefined) return []
  throw new HelmxError(
    'invalid_tool_result',
    `${where} result envelope output must be a string or an array of { type: 'text', text }`,
    500,
  )
}

/**
 * Envelope predicate for structured plugin tool results: must contain at least one of `output`,
 * `structuredOutput`, `presentationMeta`, `isError`, or `control`, and every present envelope field must have a
 * valid type; malformed envelope fields (or legacy `details` inside an envelope) fail explicitly rather than
 * falling back silently.
 */
function envelopeProblem(raw: Record<string, unknown>): { isEnvelope: boolean; problem?: string } {
  const hasOutput = raw['output'] !== undefined
  const hasStructured = raw['structuredOutput'] !== undefined
  const hasPresentationMeta = raw['presentationMeta'] !== undefined
  const hasError = raw['isError'] !== undefined
  const controlDesc = Object.getOwnPropertyDescriptor(raw, 'control')
  const controlAccessorOrHidden =
    controlDesc !== undefined &&
    (!controlDesc.enumerable || controlDesc.get !== undefined || controlDesc.set !== undefined)
  const hasControl = controlAccessorOrHidden || (controlDesc !== undefined && controlDesc.value !== undefined)
  const detailsDesc = Object.getOwnPropertyDescriptor(raw, 'details')
  const detailsAccessorOrHidden =
    detailsDesc !== undefined &&
    (!detailsDesc.enumerable || detailsDesc.get !== undefined || detailsDesc.set !== undefined)
  const hasDetails =
    detailsAccessorOrHidden || (detailsDesc !== undefined && detailsDesc.value !== undefined)
  if (!hasOutput && !hasStructured && !hasPresentationMeta && !hasError && !hasControl && !hasDetails) {
    return { isEnvelope: false }
  }
  if (hasOutput && typeof raw['output'] !== 'string' && !Array.isArray(raw['output'])) {
    return { isEnvelope: true, problem: "output must be a string or an array of { type: 'text', text }" }
  }
  if (hasError && typeof raw['isError'] !== 'boolean') {
    return { isEnvelope: true, problem: 'isError must be a boolean' }
  }
  if (hasPresentationMeta && !isPlainObject(raw['presentationMeta'])) {
    return { isEnvelope: true, problem: 'presentationMeta must be a plain JSON object' }
  }
  if (controlAccessorOrHidden) {
    return { isEnvelope: true, problem: 'control must be an enumerable plain data property' }
  }
  if (hasControl && !isPlainObject(controlDesc?.value)) {
    return { isEnvelope: true, problem: 'control must be a plain JSON object' }
  }
  if (hasDetails) {
    return {
      isEnvelope: true,
      problem: 'details is not supported in plugin tool result envelopes; use presentationMeta with presentationMetaSchema',
    }
  }
  return { isEnvelope: true }
}

/**
 * Normalize raw plugin `ctx.tool` return value -> SDK `ToolExecutionResult`:
 * - Explicitly separates the outbound channels: `output` (model text), `structuredOutput` (programmatic
 *   result validated synchronously against `structuredOutputSchema`; never auto-mirrored into `details`),
 *   `presentationMeta` (redacted, bounded, schema-validated plain object written to `details` for UI replay),
 *   and `control` (bounded, redacted round control directives `{ handoff, terminate }`, disallowed with `isError: true`);
 * - Returning `structuredOutput` without `structuredOutputSchema`, or `presentationMeta` without
 *   `presentationMetaSchema`, or violating schema/bounds fails explicitly (`invalid_tool_result`, never truncates);
 * - Non-envelope plain values serialize via `safeResultText` into a single text block.
 */
export function pluginToolResult(
  raw: unknown,
  redact: (text: string) => string,
  options?: ToolResultSchemaOptions,
): {
  output: Array<PluginToolTextBlock>
  structuredOutput?: unknown
  details?: Record<string, unknown>
  isError?: boolean
  control?: PluginToolControl
} {
  const where = formatToolWhere(options)
  if (isPlainObject(raw)) {
    const env = raw as {
      output?: unknown
      structuredOutput?: unknown
      presentationMeta?: unknown
      isError?: unknown
      control?: unknown
    }
    const verdict = envelopeProblem(raw)
    if (verdict.isEnvelope) {
      if (verdict.problem !== undefined) {
        throw new HelmxError(
          'invalid_tool_result',
          `${where} result envelope has invalid field type: ${verdict.problem}`,
          500,
        )
      }
      const output = normalizeTextBlocks(env.output, where, redact)
      const result: {
        output: Array<PluginToolTextBlock>
        structuredOutput?: unknown
        details?: Record<string, unknown>
        isError?: boolean
        control?: PluginToolControl
      } = { output }

      if (env.structuredOutput !== undefined) {
        result.structuredOutput = validateAndRedactStructuredOutput(env.structuredOutput, redact, {
          structuredOutputSchema: options?.structuredOutputSchema,
          requireSchema: true,
          where,
        })
      }
      if (env.presentationMeta !== undefined) {
        result.details = validateAndRedactPresentationMeta(env.presentationMeta, redact, {
          presentationMetaSchema: options?.presentationMetaSchema,
          requireSchema: true,
          where,
        })
      }
      if (env.control !== undefined) {
        if (env.isError === true) {
          throw new HelmxError(
            'invalid_tool_result',
            `${where} control cannot be combined with isError: true`,
            500,
          )
        }
        result.control = validatePluginToolControl(env.control, redact, where)
      }
      if (env.isError === true) result.isError = true
      return result
    }
  }
  // Not an envelope: serialize as plain text (without structuredOutput or details).
  return { output: [{ type: 'text', text: safeResultText(raw, redact) }] }
}

/**
 * Normalize raw business return value of an `exposeAsTool: true` derived action -> SDK `ToolExecutionResult`.
 *
 * Bypasses `envelopeProblem` so business objects carrying `output` / `structuredOutput` / `presentationMeta` /
 * `details` / `isError` keys are never misidentified as tool envelopes. Redacts JSON values before serializing
 * model text, validates `structuredOutput` against the action's `outputSchema` (never mirroring into `details`),
 * and writes `details` only from `projectPresentationMeta` after redaction + boundedness + schema validation.
 */
export function actionToolResult(
  raw: unknown,
  input: unknown,
  redact: (text: string) => string,
  options?: ActionToolResultOptions,
): {
  output: Array<PluginToolTextBlock>
  structuredOutput?: unknown
  details?: Record<string, unknown>
} {
  const where = formatToolWhere(options)
  let output: Array<PluginToolTextBlock>
  if (options?.formatOutput !== undefined) {
    const formatted = options.formatOutput(input, raw)
    if (formatted === undefined) {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} formatOutput must return a string or an array of { type: 'text', text }`,
        500,
      )
    }
    output = normalizeTextBlocks(formatted, where, redact)
  } else {
    output = [{ type: 'text', text: safeResultText(raw, redact) }]
  }
  const result: {
    output: Array<PluginToolTextBlock>
    structuredOutput?: unknown
    details?: Record<string, unknown>
  } = { output }

  if (options?.structuredOutputSchema !== undefined) {
    result.structuredOutput = validateAndRedactStructuredOutput(raw, redact, {
      structuredOutputSchema: options.structuredOutputSchema,
      requireSchema: true,
      where,
    })
  }
  if (options?.projectPresentationMeta !== undefined) {
    const rawMeta = options.projectPresentationMeta(input, raw)
    if (rawMeta !== undefined) {
      result.details = validateAndRedactPresentationMeta(rawMeta, redact, {
        presentationMetaSchema: options.presentationMetaSchema,
        requireSchema: true,
        where,
      })
    }
  }
  return result
}

/**
 * Single outbound guard before tool result persistence (`HookBridge.afterTool` and `prepareToolResultWith`).
 *
 * Strictly validates and redacts EVERY field of the SDK `ToolExecutionResult` envelope (`output`, `isError`,
 * `diagnostics`, `usage`, `control`, `structuredOutput`, `details`) directly from the raw JS object WITHOUT any
 * `JSON.stringify` / `JSON.parse` pre-normalization: `undefined`, symbols, functions, `bigint`, non-finite
 * numbers, cycles, sparse arrays, non-plain objects, non-enumerable/accessor properties, `toJSON` disguises,
 * forbidden prototype keys, and unsupported fields all fail explicitly with `invalid_tool_result` (never
 * silently stripped or coerced). Enforces bounded `presentationMeta` (64 KiB / depth 12 / 2000 nodes) on every
 * result, and enforces declared `presentationMetaSchema` / `structuredOutputSchema` when `enforceSchemas: true`.
 */
export function guardToolExecutionResult(
  result: ToolExecutionResult,
  redact: (text: string) => string,
  options?: GuardToolResultOptions,
): ToolExecutionResult {
  const where = formatToolWhere(options)
  const requireSchema = options?.enforceSchemas === true

  if (!isPlainObject(result)) {
    throw new HelmxError('invalid_tool_result', `${where} result must be a plain JSON object`, 500)
  }

  let safeOutput: ToolExecutionResult['output']
  let safeIsError: boolean | undefined
  let safeDiagnostics: ToolExecutionResult['diagnostics']
  let safeUsage: ToolExecutionResult['usage']
  let safeControl: ToolExecutionResult['control']
  let safeDetails: Record<string, unknown> | undefined
  let safeStructured: unknown
  let hasStructured = false

  for (const rawKey of Reflect.ownKeys(result)) {
    if (typeof rawKey !== 'string') {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} result contains a symbol key (${redact(String(rawKey))})`,
        500,
      )
    }
    const desc = Object.getOwnPropertyDescriptor(result, rawKey)
    if (desc === undefined || !desc.enumerable) {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} result contains a non-enumerable property "${redact(rawKey)}"`,
        500,
      )
    }
    if (desc.get !== undefined || desc.set !== undefined) {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} result contains an accessor property "${redact(rawKey)}"`,
        500,
      )
    }
    if (FORBIDDEN_ENVELOPE_KEYS.has(rawKey)) {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} result contains forbidden prototype key "${rawKey}"`,
        500,
      )
    }
    if (!ALLOWED_TOOL_RESULT_KEYS.has(rawKey)) {
      throw new HelmxError(
        'invalid_tool_result',
        `${where} result contains unsupported field "${redact(rawKey)}"`,
        500,
      )
    }

    const rawValue = desc.value
    switch (rawKey) {
      case 'details':
        // `pi-durable` `finalResult` always spreads `details: result.details === undefined ? reported.details : result.details`,
        // producing own key `details: undefined` when no presentationMeta was emitted.
        if (rawValue !== undefined) {
          safeDetails = validateAndRedactPresentationMeta(rawValue, redact, {
            presentationMetaSchema: options?.presentationMetaSchema,
            requireSchema,
            where,
          })
        }
        break
      case 'structuredOutput':
        safeStructured = validateAndRedactStructuredOutput(rawValue, redact, {
          structuredOutputSchema: options?.structuredOutputSchema,
          requireSchema,
          where,
        })
        hasStructured = true
        break
      case 'output':
        safeOutput = validateSchemaField(rawValue, TOOL_OUTPUT_VALIDATOR, redact, where, 'output')
        break
      case 'isError':
        if (typeof rawValue !== 'boolean') {
          throw new HelmxError('invalid_tool_result', `${where} isError must be a boolean`, 500)
        }
        safeIsError = rawValue
        break
      case 'diagnostics':
        safeDiagnostics = validateSchemaField(rawValue, TOOL_DIAGNOSTICS_VALIDATOR, redact, where, 'diagnostics')
        break
      case 'usage':
        safeUsage = validateSchemaField(
          rawValue,
          TOOL_USAGE_VALIDATOR,
          redact,
          where,
          'usage',
        ) as unknown as NonNullable<ToolExecutionResult['usage']>
        break
      case 'control':
        safeControl = validateSchemaField(rawValue, TOOL_CONTROL_VALIDATOR, redact, where, 'control')
        break
    }
  }

  return {
    ...(safeOutput !== undefined ? { output: safeOutput } : {}),
    ...(safeIsError !== undefined ? { isError: safeIsError } : {}),
    ...(safeDiagnostics !== undefined ? { diagnostics: safeDiagnostics } : {}),
    ...(safeUsage !== undefined ? { usage: safeUsage } : {}),
    ...(safeControl !== undefined ? { control: safeControl } : {}),
    ...(hasStructured ? { structuredOutput: safeStructured as JsonValue } : {}),
    ...(safeDetails !== undefined ? { details: safeDetails as JsonValue } : {}),
  }
}

export type { ToolExecutionResult }
