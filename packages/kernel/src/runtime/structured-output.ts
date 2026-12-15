import { defineExtension, defineTool, type Extension, type ToolRegistration } from '@earendil-works/pi-durable'
import { HelmxError } from '@helmx/protocol'
import { validateOrThrow } from '../plugins/schema.js'

export const STRUCTURED_OUTPUT_EXTENSION_NAME = 'helmx-structured-output'
export interface StructuredOutputSession { schema: Record<string, unknown>; accepted: unknown | undefined }

function validateAgainstSchema(value: unknown, schema: Record<string, unknown>): { ok: true; value: unknown } | { ok: false; errors: string } {
  try {
    validateOrThrow(schema, value, 'structured output validation failed', 'schema_validation_failed', 502)
    return { ok: true, value }
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'schema_validation_failed') return { ok: false, errors: err.message }
    throw err
  }
}

function validatePayload(payload: unknown, schema: Record<string, unknown>): { ok: true; value: unknown } | { ok: false; errors: string } {
  const direct = validateAgainstSchema(payload, schema)
  if (direct.ok || typeof payload !== 'string') return direct
  try {
    const retried = validateAgainstSchema(JSON.parse(payload), schema)
    if (retried.ok) return retried
  } catch { /* keep initial errors */ }
  return direct
}

export function buildStructuredOutputExtension(sessions: Map<number, StructuredOutputSession>): Extension {
  const tool: ToolRegistration = defineTool({
    name: 'register_structured_output',
    description: 'Submit the final structured result. output must satisfy the task JSON Schema; validation errors are returned so you can fix and retry.',
    parameters: {
      type: 'object',
      properties: { output: { description: 'Structured result satisfying the task JSON Schema (any JSON value, including null)' } },
      required: ['output'],
      additionalProperties: false,
    },
    structuredOutputSchema: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'] },
    async execute(args, api) {
      const session = sessions.get(api.conversationId as number)
      if (!session) return { output: [{ type: 'text', text: 'No active structured output task in the current conversation.' }], isError: true }
      const result = validatePayload((args as { output?: unknown }).output, session.schema)
      if (!result.ok) {
        return {
          output: [{ type: 'text', text: `Structured output validation failed; fix the errors and call register_structured_output again:\n${result.errors}\n\nSchema: ${JSON.stringify(session.schema)}` }],
          isError: true,
        }
      }
      session.accepted = result.value
      return { output: [{ type: 'text', text: 'Structured output accepted.' }], structuredOutput: { accepted: true } }
    },
  }) as ToolRegistration
  return defineExtension({ name: STRUCTURED_OUTPUT_EXTENSION_NAME, tools: [tool] }) as Extension
}

function safeParse(text: string): unknown | undefined {
  const t = text.trim()
  if (!t) return undefined
  try { return JSON.parse(t) as unknown } catch { return undefined }
}

function scanBalanced(text: string): unknown[] {
  const results: unknown[] = [], stack: Array<{ start: number; ch: string }> = []
  let inString = false, escape = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) { if (escape) escape = false; else if (ch === '\\') escape = true; else if (ch === '"') inString = false; continue }
    if (ch === '"') { inString = true; continue }
    if (ch === '{' || ch === '[') { stack.push({ start: i, ch }); continue }
    if ((ch === '}' || ch === ']') && stack.length > 0) {
      const open = stack[stack.length - 1]!
      if ((ch === '}' && open.ch === '{') || (ch === ']' && open.ch === '[')) {
        stack.pop()
        if (stack.length === 0) { const parsed = safeParse(text.slice(open.start, i + 1)); if (parsed !== undefined) results.push(parsed) }
      } else stack.length = 0
    }
  }
  return results
}

export function parseSchemaCandidate(text: string, schema: Record<string, unknown>): { ok: true; value: unknown } | { ok: false; raw: string } {
  const seen = new Set<string>(), candidates: unknown[] = []
  const push = (v: unknown) => { const k = JSON.stringify(v); if (!seen.has(k)) { seen.add(k); candidates.push(v) } }
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) { const p = safeParse(m[1] ?? ''); if (p !== undefined) push(p) }
  for (const c of scanBalanced(text)) push(c)
  const whole = safeParse(text)
  if (whole !== undefined) push(whole)
  for (const cand of candidates) {
    const res = validateAgainstSchema(cand, schema)
    if (res.ok) return { ok: true, value: res.value }
  }
  return { ok: false, raw: text }
}

export function extractAcceptedStructuredOutputFromEntries(
  entries: ReadonlyArray<{ readonly kind: string; readonly model?: ReadonlyArray<unknown> }>,
  schema: Record<string, unknown>,
): { found: true; value: unknown } | { found: false } {
  const callsById = new Map<string, Record<string, unknown>>()
  let accepted: { found: true; value: unknown } | undefined
  for (const entry of entries) {
    if (!Array.isArray(entry.model)) continue
    if (entry.kind === 'pi.assistant') {
      for (const msg of entry.model) {
        const m = msg && typeof msg === 'object' ? (msg as { role?: unknown; content?: unknown }) : undefined
        if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue
        for (const block of m.content) {
          const b = block && typeof block === 'object' ? (block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown; argumentsError?: unknown }) : undefined
          if (b?.type === 'toolCall' && b.name === 'register_structured_output' && typeof b.id === 'string' && b.argumentsError === undefined && b.arguments && typeof b.arguments === 'object' && !Array.isArray(b.arguments)) {
            callsById.set(b.id, b.arguments as Record<string, unknown>)
          }
        }
      }
    } else if (entry.kind === 'pi.tool-result') {
      for (const msg of entry.model) {
        const m = msg && typeof msg === 'object' ? (msg as { role?: unknown; toolName?: unknown; toolCallId?: unknown; isError?: unknown }) : undefined
        if (m?.role !== 'toolResult' || m.toolName !== 'register_structured_output' || typeof m.toolCallId !== 'string' || m.isError !== false) continue
        const args = callsById.get(m.toolCallId)
        if (!args || !Object.hasOwn(args, 'output')) continue
        const verdict = validatePayload(args['output'], schema)
        if (verdict.ok) accepted = { found: true, value: verdict.value }
      }
    }
  }
  return accepted ?? { found: false }
}

export function validateJsonSchema(value: unknown, schema: Record<string, unknown>): { ok: boolean; errors: string[] } {
  const res = validateAgainstSchema(value, schema)
  return res.ok ? { ok: true, errors: [] } : { ok: false, errors: [res.errors] }
}
