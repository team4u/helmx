/**
 * Single-track `AskDoc` bridge for ACP permission requests, `interaction_*` questions, and `elicitation` forms.
 */
import {
  isJsonObject,
  type AskAnswers,
  type AskCreateSpec,
  type AskFieldOption,
  type AskFieldSpec,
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

  const fieldOptions: AskFieldOption[] = req.options.map((o) => ({ label: ctx.host.redact(o.name), value: o.optionId }))
  const fields: AskFieldSpec[] = fieldOptions.length
    ? [
        {
          name: 'decision',
          label: isQuestion ? { en: 'Response', 'zh-CN': '选择回复' } : { en: 'Permission Decision', 'zh-CN': '权限审批' },
          type: 'choice',
          options: fieldOptions,
          required: true,
        },
      ]
    : [{ name: 'decision', label: { en: 'Response', 'zh-CN': '回复内容' }, type: 'text', required: true, multiline: true }]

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
    title: ctx.host.redact(`[acp:${ctx.agentId}] ${req.title}`),
    ...(combinedDescription ? { description: ctx.host.redact(combinedDescription) } : {}),
    fields,
  }

  ctx.onEnterAsk(req)
  try {
    const result = await ctx.host.createAsk(spec)
    if (result.status !== 'answered') return { outcome: { outcome: 'cancelled' } }
    const raw = result.answers['decision']
    const chosenValue = Array.isArray(raw) ? raw[0] : raw
    const matched = typeof chosenValue === 'string' && chosenValue.trim() !== '' ? req.options.find((o) => o.optionId === chosenValue) : undefined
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

function buildElicitationForm(
  schema: Record<string, unknown> | undefined,
  redact: (s: string) => string,
): { fields: AskFieldSpec[]; companions: ReadonlyMap<string, ElicitationCompanionMeta> } {
  const props = schema && isJsonObject(schema['properties']) ? schema['properties'] : undefined
  const requiredSet = new Set<string>(Array.isArray(schema?.['required']) ? schema['required'].filter((k): k is string => typeof k === 'string') : [])
  const companions = new Map<string, ElicitationCompanionMeta>()

  if (!props || Object.keys(props).length === 0) {
    return {
      fields: [{ name: 'answer', label: { en: 'Answer', 'zh-CN': '回复' }, type: 'text', required: true, multiline: true }],
      companions,
    }
  }

  const absorbedCompanionKeys = new Set<string>()
  const companionKeyByParent = new Map<string, string>()
  for (const [name, rawProp] of Object.entries(props)) {
    if (!isJsonObject(rawProp) || !extractChoicesFromProp(rawProp, redact).choices?.length) continue
    for (const suffix of OTHER_COMPANION_SUFFIXES) {
      const candidate = `${name}${suffix}`
      if (Object.hasOwn(props, candidate) && isPlainStringCompanion(props[candidate])) {
        absorbedCompanionKeys.add(candidate)
        companionKeyByParent.set(name, candidate)
        break
      }
    }
  }

  const fields: AskFieldSpec[] = []
  for (const [name, rawProp] of Object.entries(props)) {
    if (absorbedCompanionKeys.has(name)) continue
    const prop = isJsonObject(rawProp) ? rawProp : {}
    const label = redact(nonEmptyTrim(prop['title']) ?? nonEmptyTrim(prop['description']) ?? name)
    const required = requiredSet.has(name)
    const { choices, multiple } = extractChoicesFromProp(prop, redact)

    if (choices?.length) {
      const companionKey = companionKeyByParent.get(name)
      const hadOtherOption = companionKey !== undefined && choices.some((c) => c.value === OTHER_CHOICE_VALUE)
      const visible = hadOtherOption ? choices.filter((c) => c.value !== OTHER_CHOICE_VALUE) : choices
      const options: AskFieldOption[] = (visible.length > 0 ? visible : choices).map((c) => ({ label: c.label, value: c.value }))
      if (companionKey !== undefined) {
        companions.set(name, { companionKey, hadOtherOption, offeredValues: new Set(options.map((o) => o.value)) })
      }
      const rawDefault = prop['default']
      let defaultValue: string | string[] | undefined
      if (multiple && Array.isArray(rawDefault)) {
        const vals = rawDefault.filter((v): v is string => typeof v === 'string' && options.some((o) => o.value === v))
        if (vals.length > 0) defaultValue = vals
      } else if (!multiple && typeof rawDefault === 'string' && options.some((o) => o.value === rawDefault)) {
        defaultValue = rawDefault
      }
      fields.push({
        name,
        label,
        type: 'choice',
        options,
        required,
        ...(multiple ? { multiple: true } : {}),
        ...(companionKey !== undefined ? { allowCustom: true } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      })
    } else if (prop['type'] === 'boolean') {
      fields.push({
        name,
        label,
        type: 'confirm',
        required,
        ...(typeof prop['default'] === 'boolean' ? { defaultValue: String(prop['default']) } : {}),
      })
    } else {
      const defaultValue = typeof prop['default'] === 'string' || typeof prop['default'] === 'number' ? String(prop['default']) : undefined
      fields.push({ name, label, type: 'text', required, ...(defaultValue !== undefined ? { defaultValue } : {}) })
    }
  }
  return { fields, companions }
}

function coerceElicitationAnswers(
  answers: AskAnswers,
  schema: Record<string, unknown> | undefined,
  companions: ReadonlyMap<string, ElicitationCompanionMeta>,
): Record<string, unknown> {
  const props = schema && isJsonObject(schema['properties']) ? schema['properties'] : undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(answers)) {
    const prop = props && isJsonObject(props[k]) ? props[k] : undefined
    const companion = companions.get(k)

    if (prop?.['type'] === 'array') {
      const rawArr = Array.isArray(v) ? v : typeof v === 'string' && v !== '' ? [v] : []
      if (!companion) {
        out[k] = rawArr
        continue
      }
      const offered: string[] = []
      const custom: string[] = []
      for (const item of rawArr) {
        if (companion.offeredValues.has(item)) offered.push(item)
        else if (item.trim() !== '') custom.push(item.trim())
      }
      if (custom.length > 0) {
        if (companion.hadOtherOption) offered.push(OTHER_CHOICE_VALUE)
        out[companion.companionKey] = custom.join(', ')
      }
      out[k] = offered
      continue
    }

    const strVal = Array.isArray(v) ? (v[0] ?? '') : v
    if (companion && strVal !== '' && !companion.offeredValues.has(strVal)) {
      if (companion.hadOtherOption) out[k] = OTHER_CHOICE_VALUE
      out[companion.companionKey] = strVal
      continue
    }
    if (prop?.['type'] === 'boolean') out[k] = strVal === 'true'
    else if (prop?.['type'] === 'integer' || prop?.['type'] === 'number') {
      const parsed = Number(strVal)
      out[k] = Number.isFinite(parsed) ? parsed : strVal
    } else {
      out[k] = strVal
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
      title: ctx.host.redact(`[acp:${ctx.agentId}] ${message}`),
      fields: built.fields,
    })
    if (result.status !== 'answered') return { action: 'cancel' }
    return { action: 'accept', content: coerceElicitationAnswers(result.answers, requestedSchema, built.companions) }
  } finally {
    ctx.onLeaveAsk()
  }
}
