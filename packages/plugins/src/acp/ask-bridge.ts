/**
 * Single-track `AskDoc` bridge for ACP permission requests, `interaction_*` questions, and `elicitation` forms.
 */
import {
  isJsonObject,
  type AskAnswers,
  type AskCreateSpec,
  type JsonSchema,
  type HelmxHostApi,
} from '@helmx/protocol'
import { ACP_PLUGIN_ID, type AcpApprovalMode } from './contracts.js'

export interface AcpPermissionOption {
  optionId: string
  name: string
  kind?: string
  securityWarning?: string
}

export interface AcpPermissionRequestParams {
  toolCallId: string
  title: string
  toolKind?: string
  description?: string
  securityWarning?: string
  options: AcpPermissionOption[]
}

const STRICTLY_READ_ONLY_PERMISSION_KINDS = new Set(['read', 'search', 'think'])
const SECURITY_WARNING_MAX_CHARS = 512
const OTHER_COMPANION_SUFFIXES = ['__other', '_custom', '_other'] as const
const OTHER_CHOICE_VALUE = 'other'

const nonEmptyTrim = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

export const isStrictlyReadOnlyPermissionKind = (toolKind: string | undefined): boolean =>
  toolKind !== undefined && STRICTLY_READ_ONLY_PERMISSION_KINDS.has(toolKind.trim().toLowerCase())

function extractOptionSecurityWarning(optionObj: Record<string, unknown>): string | undefined {
  const meta = isJsonObject(optionObj['_meta']) ? optionObj['_meta'] : undefined
  const warning = meta && isJsonObject(meta['agy.security.warning']) ? meta['agy.security.warning'] : undefined
  const text = warning ? (nonEmptyTrim(warning['message']) ?? nonEmptyTrim(warning['title'])) : undefined
  return text?.slice(0, SECURITY_WARNING_MAX_CHARS)
}

export function parsePermissionRequest(params: unknown): AcpPermissionRequestParams {
  const obj = isJsonObject(params) ? params : {}
  const toolCall = isJsonObject(obj['toolCall']) ? obj['toolCall'] : undefined
  const toolCallId =
    (typeof toolCall?.['toolCallId'] === 'string' ? toolCall['toolCallId'] : undefined) ??
    (typeof obj['toolCallId'] === 'string' ? obj['toolCallId'] : '')
  const title = nonEmptyTrim(toolCall?.['title']) ?? nonEmptyTrim(obj['title']) ?? nonEmptyTrim(obj['message']) ?? 'ACP tool permission'
  const rawToolKind = nonEmptyTrim(toolCall?.['kind']) ?? nonEmptyTrim(obj['kind'])
  const rawDesc = (typeof obj['description'] === 'string' ? obj['description'] : undefined) ?? (rawToolKind ? `Tool kind: ${rawToolKind}` : undefined)

  const options: AcpPermissionOption[] = []
  let firstSecurityWarning: string | undefined
  for (const item of Array.isArray(obj['options']) ? obj['options'] : []) {
    if (!isJsonObject(item)) continue
    const optionId = typeof item['optionId'] === 'string' ? item['optionId'] : typeof item['id'] === 'string' ? item['id'] : ''
    if (!optionId) continue
    const name = nonEmptyTrim(item['name']) ?? nonEmptyTrim(item['label']) ?? optionId
    const kind = typeof item['kind'] === 'string' ? item['kind'] : undefined
    const securityWarning = extractOptionSecurityWarning(item)
    firstSecurityWarning ??= securityWarning
    options.push({ optionId, name, ...(kind ? { kind } : {}), ...(securityWarning ? { securityWarning } : {}) })
  }
  return {
    toolCallId,
    title,
    ...(rawToolKind ? { toolKind: rawToolKind } : {}),
    ...(rawDesc ? { description: rawDesc } : {}),
    ...(firstSecurityWarning ? { securityWarning: firstSecurityWarning } : {}),
    options,
  }
}

export const isDisguisedInteractionQuestion = (req: AcpPermissionRequestParams): boolean => req.toolCallId.startsWith('interaction_')

export function pickAutoApproveOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | undefined {
  return (
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_always') ??
    options.find((o) => o.optionId.toLowerCase().includes('allow')) ??
    options[0]
  )
}

export interface HandleAcpInboundRequestContext {
  host: HelmxHostApi
  agentId: string
  parentConversationId: number
  approvalMode: AcpApprovalMode
  isReadOnly?: () => boolean
  onEnterAsk: (permissionReq?: AcpPermissionRequestParams) => void
  onLeaveAsk: () => void
  onRecordAutoApproval?: (req: AcpPermissionRequestParams, optionId: string) => void
}

/** Route inbound ACP server-to-client requests (`session/request_permission`, `elicitation*`) through AskDoc. */
export async function handleAcpInboundRequest(method: string, params: unknown, ctx: HandleAcpInboundRequestContext): Promise<unknown> {
  if (method === 'elicitation' || method === 'elicitation/create' || method === 'session/elicitation') {
    return handleElicitationRequest(params, ctx)
  }
  if (method !== 'session/request_permission') return {}

  const req = parsePermissionRequest(params)
  const isQuestion = isDisguisedInteractionQuestion(req)
  const readOnlyBlocksAuto = !isQuestion && ctx.isReadOnly?.() === true && !isStrictlyReadOnlyPermissionKind(req.toolKind)

  if (!isQuestion && ctx.approvalMode === 'auto' && !readOnlyBlocksAuto) {
    const chosen = pickAutoApproveOption(req.options)
    if (!chosen) return { outcome: { outcome: 'cancelled' } }
    ctx.onRecordAutoApproval?.(req, chosen.optionId)
    return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
  }

  if (req.options.length === 0) return { outcome: { outcome: 'cancelled' } }
  const decisions = req.options.map((option) => ({
    label: ctx.host.redact(option.name), value: option.optionId,
    validateAnswers: isQuestion || option.kind === 'allow_once' || option.kind === 'allow_always',
  }))

  const combinedDescription = [
    readOnlyBlocksAuto
      ? 'Read-only mode is active for this conversation: automatic approval is disabled for non-read-only operations. Review carefully before approving, or reject to keep the workspace unchanged.'
      : undefined,
    req.securityWarning ? `Security warning: ${req.securityWarning}` : undefined,
    req.description,
  ]
    .filter((p): p is string => Boolean(p))
    .join('\n\n')

  const spec: AskCreateSpec = {
    conversationId: ctx.parentConversationId,
    ownerPluginId: ACP_PLUGIN_ID,
    kind: isQuestion ? 'question' : 'approval',
    cancelOnRestart: true,
    title: ctx.host.redact(`[acp:${ctx.agentId}] ${req.title}`),
    ...(combinedDescription ? { description: ctx.host.redact(combinedDescription) } : {}),
    inputSchema: { type: 'object', additionalProperties: false },
    decisions,
  }

  ctx.onEnterAsk(req)
  try {
    const result = await ctx.host.createAsk(spec)
    if (result.status !== 'answered') return { outcome: { outcome: 'cancelled' } }
    const matched = req.options.find((option) => option.optionId === result.decision)
    return matched ? { outcome: { outcome: 'selected', optionId: matched.optionId } } : { outcome: { outcome: 'cancelled' } }
  } finally {
    ctx.onLeaveAsk()
  }
}

interface ElicitationCompanionMeta {
  readonly companionKey: string
  readonly hadOtherOption: boolean
  readonly offeredValues: ReadonlySet<string>
}

const isPlainStringCompanion = (prop: unknown): boolean =>
  isJsonObject(prop) && prop['type'] === 'string' && !Array.isArray(prop['enum']) && !Array.isArray(prop['oneOf']) && prop['format'] === undefined

function extractChoicesFromArray(raw: unknown, redact: (s: string) => string): Array<{ value: string; label: string }> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: Array<{ value: string; label: string }> = []
  for (const item of raw) {
    if (!isJsonObject(item) || typeof item['const'] !== 'string' || item['const'] === '') continue
    const value = item['const']
    const title = nonEmptyTrim(item['title']) ?? value
    const desc = nonEmptyTrim(item['description'])
    out.push({ value, label: redact(desc ? `${title} — ${desc}` : title) })
  }
  return out.length > 0 ? out : undefined
}

function extractChoicesFromProp(
  prop: Record<string, unknown>,
  redact: (s: string) => string,
): { choices?: Array<{ value: string; label: string }>; multiple: boolean } {
  const multiple = prop['type'] === 'array'
  const src = multiple ? (isJsonObject(prop['items']) ? prop['items'] : undefined) : prop
  const fromConst = src ? extractChoicesFromArray(multiple ? (src['anyOf'] ?? src['oneOf']) : src['oneOf'], redact) : undefined
  if (fromConst) return { choices: fromConst, multiple }
  if (src && Array.isArray(src['enum']) && src['enum'].length > 0) {
    return { choices: src['enum'].map((v) => ({ value: String(v), label: redact(String(v)) })), multiple }
  }
  return { multiple }
}

function buildElicitationForm(schema: JsonSchema | undefined, redact: (text: string) => string): {
  inputSchema: JsonSchema; companions: ReadonlyMap<string, ElicitationCompanionMeta>
} {
  const companions = new Map<string, ElicitationCompanionMeta>()
  if (schema === undefined) return {
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['answer'],
      properties: { answer: { type: 'string', pattern: '\\S', 'x-helmx': { title: { en: 'Answer', 'zh-CN': '回复' }, widget: 'textarea' } } },
    },
    companions,
  }
  const properties = isJsonObject(schema['properties']) ? { ...schema['properties'] } : undefined
  // Some ACP providers expose an Other option plus a separate free-text field.
  if (properties !== undefined) for (const [name, raw] of Object.entries(properties)) {
    if (!isJsonObject(raw)) continue
    const { choices, multiple } = extractChoicesFromProp(raw, redact)
    if (!choices?.length) continue
    const companionKey = OTHER_COMPANION_SUFFIXES.map((suffix) => `${name}${suffix}`).find((key) => isPlainStringCompanion(properties[key]))
    if (companionKey === undefined) continue
    const hadOtherOption = choices.some(({ value }) => value === OTHER_CHOICE_VALUE)
    const visible = choices.filter(({ value }) => value !== OTHER_CHOICE_VALUE)
    companions.set(name, { companionKey, hadOtherOption, offeredValues: new Set(visible.map(({ value }) => value)) })
    const choice = { type: 'string', anyOf: [...visible.map(({ value, label }) => ({ const: value, title: label })), { type: 'string', pattern: '\\S' }] }
    const { enum: _enum, oneOf: _oneOf, anyOf: _anyOf, ...rest } = raw
    properties[name] = multiple ? { ...rest, items: choice } : { ...rest, ...choice }
    delete properties[companionKey]
  }
  const required = schema['required']
  const absorbed = new Set([...companions.values()].map(({ companionKey }) => companionKey))
  return {
    inputSchema: {
      type: 'object', additionalProperties: false, ...schema,
      ...(properties !== undefined ? { properties } : {}),
      ...(Array.isArray(required) ? { required: required.filter((key) => !absorbed.has(key)) } : {}),
    },
    companions,
  }
}

function expandElicitationCompanions(answers: AskAnswers, companions: ReadonlyMap<string, ElicitationCompanionMeta>): AskAnswers {
  const out = { ...answers }
  for (const [key, companion] of companions) {
    const value = answers[key]
    if (Array.isArray(value)) {
      const values = value.filter((item): item is string => typeof item === 'string')
      const offered = values.filter((item) => companion.offeredValues.has(item))
      const custom = values.filter((item) => !companion.offeredValues.has(item))
      if (custom.length > 0) {
        if (companion.hadOtherOption) offered.push(OTHER_CHOICE_VALUE)
        out[companion.companionKey] = custom.join(', ')
      }
      out[key] = offered
    } else if (typeof value === 'string' && !companion.offeredValues.has(value)) {
      if (companion.hadOtherOption) out[key] = OTHER_CHOICE_VALUE
      else delete out[key]
      out[companion.companionKey] = value
    }
  }
  return out
}

async function handleElicitationRequest(params: unknown, ctx: HandleAcpInboundRequestContext): Promise<unknown> {
  const obj = isJsonObject(params) ? params : {}
  if (obj['mode'] === 'url') return { action: 'decline' }
  const message = nonEmptyTrim(obj['message']) ?? 'Agent requests additional input'
  const requestedSchema = isJsonObject(obj['requestedSchema']) ? obj['requestedSchema'] : undefined
  const built = buildElicitationForm(requestedSchema, (t) => ctx.host.redact(t))

  ctx.onEnterAsk()
  try {
    const result = await ctx.host.createAsk({
      conversationId: ctx.parentConversationId,
      ownerPluginId: ACP_PLUGIN_ID,
      kind: 'question',
      cancelOnRestart: true,
      title: ctx.host.redact(`[acp:${ctx.agentId}] ${message}`),
      inputSchema: built.inputSchema,
    })
    if (result.status !== 'answered') return { action: 'cancel' }
    return { action: 'accept', content: expandElicitationCompanions(result.answers, built.companions) }
  } finally {
    ctx.onLeaveAsk()
  }
}
