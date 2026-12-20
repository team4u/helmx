/**
 * Boundary field validation shared by every transport (`core:*` actions here, HTTP routes in `@helmx/hub-http`):
 * compiles `@helmx/protocol`'s `REQUEST_SCHEMAS` and enforces cross-field / UTF-16 length / path absoluteness rules.
 */
import type { Static, TSchema } from 'typebox'
import {
  assertJsonSafe,
  compileValidator,
  formatValidationIssues,
  HelmxError,
  isAbsoluteTargetPath,
  REQUEST_SCHEMAS,
  REQUEST_SCHEMA_PATTERNS,
  validateProfileStarters,
  type ConversationInit,
  type ConversationPatch,
  type JsonSchema,
  type Profile,
  type ValidationIssue,
} from '@helmx/protocol'
import { pickDefined } from './json.js'

export class ValidationError extends HelmxError {
  constructor(message: string, details?: unknown) {
    super('validation_error', message, 400, details)
  }
}


export function assertBodySchema(schema: JsonSchema | TSchema, value: unknown, what: string): void {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) throw new ValidationError(`${what} must be a plain JSON object`)
  }
  const validator = compileValidator(schema)
  if (validator.check(value)) return
  const issues = validator.errors(value)
  const extras = issues.flatMap((issue: ValidationIssue) => {
    const keys = issue.keyword === 'additionalProperties' ? issue.params?.['additionalProperties'] : undefined
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []
  })
  const suffix = extras.length > 0 ? ` (unsupported field(s): ${[...new Set(extras)].join(', ')})` : ''
  throw new ValidationError(`${what}: ${formatValidationIssues(issues)}${suffix}`, { errors: issues })
}

export function requireUtf16LengthAtMost(field: string, value: string, maxLength: number): void {
  if (value.length > maxLength) throw new ValidationError(`${field} length must be <= ${maxLength}`)
}

export function parseIdParam(raw: string, field = 'id'): number {
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(n) || n <= 0) throw new ValidationError(`${field} must be a positive integer`)
  return n
}

export function requireIdParam(raw: string, field: string): string {
  if (!REQUEST_SCHEMA_PATTERNS.id.test(raw)) {
    throw new ValidationError(`${field} must be a valid identifier (must start with an alphanumeric character and may contain . _ : -)`)
  }
  return raw
}

export function requireHttpUrl(raw: unknown, field: string): string {
  if (typeof raw !== 'string') throw new ValidationError(`${field} must be an http(s) URL string`)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new ValidationError(`${field} must be a valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ValidationError(`${field} must be an http(s) URL`)
  if (parsed.hostname === '' || /^\s+$/.test(parsed.hostname)) throw new ValidationError(`${field} must contain a hostname`)
  return raw
}

export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 512 || path.startsWith('/') || path.includes('\\')) return false
  return path.split('/').every((p) => p.length > 0 && p !== '.' && p !== '..')
}

export function extractOptionalExpectedStateSeq(body: Record<string, unknown>): {
  rest: Record<string, unknown>
  expectedStateSeq?: number
} {
  if (!Object.hasOwn(body, 'expectedStateSeq')) return { rest: body }
  const raw = body['expectedStateSeq']
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new ValidationError('expectedStateSeq must be a non-negative safe integer')
  }
  const rest = { ...body }
  delete rest['expectedStateSeq']
  return { rest, expectedStateSeq: raw }
}

function extractConversationCommon(
  parsed: Static<typeof REQUEST_SCHEMAS.conversationInit> | Static<typeof REQUEST_SCHEMAS.conversationPatch>,
): ConversationInit {
  if (parsed.title !== undefined) requireUtf16LengthAtMost('title', parsed.title, 200)
  if (parsed.tags?.some((t) => t.length > 64)) throw new ValidationError('each tags item must be 1-64 characters')
  if (parsed.cwd !== undefined && !isAbsoluteTargetPath(parsed.cwd)) {
    throw new ValidationError('cwd must be an absolute path (POSIX /..., Windows drive C:\\..., or UNC \\\\server\\share)')
  }
  return pickDefined({
    title: parsed.title,
    profileId: parsed.profileId,
    tags: parsed.tags ? [...parsed.tags] : undefined,
    nodeId: parsed.nodeId,
    cwd: parsed.cwd,
  })
}

export function normalizeConversationInit(
  parsed: Static<typeof REQUEST_SCHEMAS.conversationInit>,
): ConversationInit {
  return pickDefined({
    ...extractConversationCommon(parsed),
    parentConversationId: parsed.parentConversationId,
    ownedBy: parsed.ownedBy,
    model: parsed.model,
  })
}

export function normalizeConversationPatch(
  parsed: Static<typeof REQUEST_SCHEMAS.conversationPatch>,
): ConversationPatch {
  const patch: ConversationPatch = pickDefined({
    ...extractConversationCommon(parsed),
    model: parsed.model,
    thinkingLevel: parsed.thinkingLevel,
    unread: parsed.unread,
    pinned: parsed.pinned,
    clearError: parsed.clearError,
  })
  if (Object.keys(patch).length === 0) throw new ValidationError('PATCH body must contain at least one updatable field')
  return patch
}

export type ConversationRuntimeModelTarget = { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null

export function normalizeConversationRuntimeModelBody(
  parsed: Static<typeof REQUEST_SCHEMAS.conversationRuntimeModel>,
): ConversationRuntimeModelTarget {
  return parsed.model === null
    ? null
    : pickDefined({ model: parsed.model, thinkingLevel: parsed.thinkingLevel, resetOnRunEnd: parsed.resetOnRunEnd })
}

export function normalizeSkillSaveBody(
  parsed: Static<typeof REQUEST_SCHEMAS.skillSave>,
): { skillMd: string; references?: Record<string, string> } {
  return pickDefined({
    skillMd: parsed.skillMd,
    references: parsed.references !== undefined ? { ...(parsed.references as Record<string, string>) } : undefined,
  })
}

export function normalizeRewriteBody(parsed: Static<typeof REQUEST_SCHEMAS.conversationRewrite>) {
  const { entryId, ...input } = parsed
  return { ...normalizeInputBody(input), replaceFromEntryId: entryId }
}

export function normalizeInputBody(parsed: Static<typeof REQUEST_SCHEMAS.conversationInput>) {
  if (parsed.modelScope !== undefined && parsed.model === undefined && parsed.thinkingLevel === undefined) {
    throw new ValidationError('modelScope requires model or thinkingLevel')
  }
  requireUtf16LengthAtMost('text', parsed.text, 512 * 1024)
  const meta = parsed.meta === undefined ? undefined : assertJsonSafe(parsed.meta, { path: 'meta', requirePlainObject: true, code: 'validation_error', status: 400 })
  const seenRefs = new Set<string>()
  const references = parsed.references?.filter((r) => {
    const key = `${r.provider}\u0000${r.id}`
    if (seenRefs.has(key)) return false
    seenRefs.add(key)
    return true
  })
  return pickDefined({
    ...parsed,
    meta,
    attachments: parsed.attachments?.length ? [...new Set(parsed.attachments)] : undefined,
    references: references?.length ? references : undefined,
  })
}

export function normalizeAskAnswerBody(parsed: Static<typeof REQUEST_SCHEMAS.askAnswer>): {
  answers: Record<string, string | string[]>
  expectedStateSeq?: number
} {
  const answers: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(parsed.answers as Record<string, string | string[]>)) {
    answers[k] = Array.isArray(v) ? [...v] : v
  }
  return pickDefined({ answers, expectedStateSeq: parsed.expectedStateSeq })
}

function normalizeOptionalTextActionBody<K extends 'handoff' | 'instructions'>(
  parsed: { [P in K]?: string },
  key: K,
): { [P in K]?: string } {
  const text = parsed[key]
  if (text !== undefined) requireUtf16LengthAtMost(key, text, 512 * 1024)
  return pickDefined({ [key]: text }) as { [P in K]?: string }
}

export const normalizeConversationResetBody = (parsed: Static<typeof REQUEST_SCHEMAS.conversationReset>) =>
  normalizeOptionalTextActionBody(parsed, 'handoff')

export const normalizeConversationCompactBody = (parsed: Static<typeof REQUEST_SCHEMAS.conversationCompact>) =>
  normalizeOptionalTextActionBody(parsed, 'instructions')

export function normalizeConversationForkBody(parsed: Static<typeof REQUEST_SCHEMAS.conversationFork>) {
  if (parsed.title !== undefined) requireUtf16LengthAtMost('title', parsed.title, 200)
  return pickDefined({ entryId: parsed.entryId, title: parsed.title, ownedBy: parsed.ownedBy })
}

const throwValidationError = (message: string): never => {
  throw new ValidationError(message)
}

export function normalizeProfileBody(
  parsed: Static<typeof REQUEST_SCHEMAS.profileCreate> | Static<typeof REQUEST_SCHEMAS.profileUpdate>,
): Profile {
  if (parsed.managedByPlugin !== undefined && parsed.managedByPlugin.trim() === '') {
    throw new ValidationError('managedByPlugin must be a non-empty plugin ID')
  }
  if (parsed.system !== undefined) requireUtf16LengthAtMost('system', parsed.system, 512 * 1024)
  if (parsed.model !== undefined && parsed.model !== '' && !REQUEST_SCHEMA_PATTERNS.modelRef.test(parsed.model)) {
    throw new ValidationError('model must be in provider/model format or an empty string')
  }
  if (parsed.tags?.some((t) => t.length > 64)) throw new ValidationError('each tags item must be 1-64 characters')

  return pickDefined({
    id: parsed.id,
    name: parsed.name,
    model: parsed.model !== undefined && parsed.model !== '' ? parsed.model : undefined,
    thinkingLevel: parsed.thinkingLevel !== undefined && parsed.thinkingLevel !== '' ? parsed.thinkingLevel : undefined,
    nodeId: parsed.nodeId,
    cwd: parsed.cwd,
    tags: parsed.tags ? [...parsed.tags] : undefined,
    skills: parsed.skills ? [...new Set(parsed.skills)] : undefined,
    managedByPlugin: parsed.managedByPlugin,
    restrictToCwd: parsed.restrictToCwd,
    starters: parsed.starters !== undefined ? validateProfileStarters(parsed.starters, { fail: throwValidationError }) : undefined,
    system: parsed.system,
  }) as Profile
}

export function parseActionInvokeBody(body: Record<string, unknown>): { input: unknown; conversationId?: number } {
  assertBodySchema(REQUEST_SCHEMAS.actionInvoke, body, 'action invoke body')
  const parsed = body as Static<typeof REQUEST_SCHEMAS.actionInvoke>
  return pickDefined({ input: parsed.input, conversationId: parsed.conversationId })
}

/**
 * Parses the `?intent=` transport control parameter of `POST /api/actions/:pluginId/:actionId`.
 * Disambiguates "absent" from "explicitly empty" (AGENTS §3: no silent downgrade): only a single exact `query`
 * is an intent; an empty value, a repeated parameter, or any other value is rejected 400 before dispatch, so a
 * malformed call can never relax into an unrestricted action invocation.
 */
export function parseActionInvokeIntent(params: URLSearchParams): 'query' | undefined {
  const values = params.getAll('intent')
  if (values.length === 0) return undefined
  if (values.length > 1) throw new ValidationError('action intent must not be specified more than once')
  const raw = values[0]
  if (raw === undefined || raw === '') throw new ValidationError('action intent must not be empty (expected "query")')
  if (raw === 'query') return 'query'
  throw new ValidationError('action intent must be "query" (got an unsupported value)')
}

export function parseDocNameParam(raw: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw)) {
    throw new ValidationError('doc name must be a valid identifier (starts with an alphanumeric character, may contain . _ -)')
  }
  return raw
}
