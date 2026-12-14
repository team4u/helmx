/**
 * Single-track `AskDoc` bridge for ACP permission requests, `interaction_*` questions, and
 * `elicitation` forms.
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

export function isStrictlyReadOnlyPermissionKind(toolKind: string | undefined): boolean {
  if (toolKind === undefined) return false
  return STRICTLY_READ_ONLY_PERMISSION_KINDS.has(toolKind.trim().toLowerCase())
}

function extractOptionSecurityWarning(optionObj: Record<string, unknown>): string | undefined {
  const meta = isJsonObject(optionObj['_meta']) ? optionObj['_meta'] : undefined
  const warning = meta && isJsonObject(meta['agy.security.warning']) ? meta['agy.security.warning'] : undefined
  if (!warning) return undefined
  const message = typeof warning['message'] === 'string' && warning['message'].trim() !== ''
    ? warning['message'].trim()
    : undefined
  const title = typeof warning['title'] === 'string' && warning['title'].trim() !== ''
    ? warning['title'].trim()
    : undefined
  const text = message ?? title
  return text !== undefined ? text.slice(0, SECURITY_WARNING_MAX_CHARS) : undefined
}

export function parsePermissionRequest(params: unknown): AcpPermissionRequestParams {
  const obj = isJsonObject(params) ? params : {}
  const toolCall = isJsonObject(obj['toolCall']) ? obj['toolCall'] : undefined
  const toolCallId =
    (toolCall && typeof toolCall['toolCallId'] === 'string' ? toolCall['toolCallId'] : undefined) ??
    (typeof obj['toolCallId'] === 'string' ? obj['toolCallId'] : '')
  const title =
    (toolCall && typeof toolCall['title'] === 'string' && toolCall['title'].trim() !== ''
      ? toolCall['title'].trim()
      : undefined) ??
    (typeof obj['title'] === 'string' && obj['title'].trim() !== '' ? obj['title'].trim() : undefined) ??
    (typeof obj['message'] === 'string' && obj['message'].trim() !== '' ? obj['message'].trim() : undefined) ??
    'ACP tool permission'
  const rawToolKind =
    (toolCall && typeof toolCall['kind'] === 'string' && toolCall['kind'].trim() !== ''
      ? toolCall['kind'].trim()
      : undefined) ??
    (typeof obj['kind'] === 'string' && obj['kind'].trim() !== '' ? obj['kind'].trim() : undefined)
  const rawDesc =
    (typeof obj['description'] === 'string' ? obj['description'] : undefined) ??
    (rawToolKind !== undefined ? `Tool kind: ${rawToolKind}` : undefined)
  const rawOptions = Array.isArray(obj['options']) ? obj['options'] : []
  const options: AcpPermissionOption[] = []
  let firstSecurityWarning: string | undefined
  for (const item of rawOptions) {
    if (!isJsonObject(item)) continue
    const optionId =
      typeof item['optionId'] === 'string'
        ? item['optionId']
        : typeof item['id'] === 'string'
          ? item['id']
          : ''
    if (optionId === '') continue
    const name =
      typeof item['name'] === 'string' && item['name'].trim() !== ''
        ? item['name'].trim()
        : typeof item['label'] === 'string' && item['label'].trim() !== ''
          ? item['label'].trim()
          : optionId
    const kind = typeof item['kind'] === 'string' ? item['kind'] : undefined
    const securityWarning = extractOptionSecurityWarning(item)
    if (securityWarning !== undefined && firstSecurityWarning === undefined) {
      firstSecurityWarning = securityWarning
    }
    options.push({
      optionId,
      name,
      ...(kind ? { kind } : {}),
      ...(securityWarning !== undefined ? { securityWarning } : {}),
    })
  }
  return {
    toolCallId,
    title,
    ...(rawToolKind !== undefined ? { toolKind: rawToolKind } : {}),
    ...(rawDesc ? { description: rawDesc } : {}),
    ...(firstSecurityWarning !== undefined ? { securityWarning: firstSecurityWarning } : {}),
    options,
  }
}

export function isDisguisedInteractionQuestion(req: AcpPermissionRequestParams): boolean {
  return req.toolCallId.startsWith('interaction_')
}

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
  /** Optional live check for conversation read-only guards (disables `auto` approval for non-read-only tools). */
  isReadOnly?: () => boolean
  onEnterAsk: (permissionReq?: AcpPermissionRequestParams) => void
  onLeaveAsk: () => void
  onRecordAutoApproval?: (req: AcpPermissionRequestParams, optionId: string) => void
}

/**
 * Route inbound ACP server-to-client requests (`session/request_permission`, `elicitation*`)
 * through Helmx's single-track `AskDoc` mechanism.
 *
 * Security / honesty invariants:
 * - `elicitation` / `elicitation/create` / `session/elicitation` are NEVER auto-approved.
 * - `session/request_permission` with `toolCallId.startsWith('interaction_')` is NEVER auto-approved.
 * - When `isReadOnly?.()` is true, `approvalMode === 'auto'` is disabled for any tool whose `kind`
 *   is NOT strictly read-only (`read`, `search`, `think`) and escalated to human `AskDoc` with an
 *   explicit read-only warning note.
 * - Regular tool permissions auto-approve ONLY when `approvalMode === 'auto'` and not blocked by read-only mode.
 */
export async function handleAcpInboundRequest(
  method: string,
  params: unknown,
  ctx: HandleAcpInboundRequestContext,
): Promise<unknown> {
  if (method === 'elicitation' || method === 'elicitation/create' || method === 'session/elicitation') {
    return handleElicitationRequest(params, ctx)
  }

  if (method === 'session/request_permission') {
    const req = parsePermissionRequest(params)
    const isQuestion = isDisguisedInteractionQuestion(req)
    const readOnlyActive = !isQuestion && ctx.isReadOnly?.() === true
    const readOnlyBlocksAuto = readOnlyActive && !isStrictlyReadOnlyPermissionKind(req.toolKind)

    if (!isQuestion && ctx.approvalMode === 'auto' && !readOnlyBlocksAuto) {
      const chosen = pickAutoApproveOption(req.options)
      if (chosen) {
        ctx.onRecordAutoApproval?.(req, chosen.optionId)
        return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    }

    const fieldOptions: AskFieldOption[] = req.options.map((o) => ({
      label: ctx.host.redact(o.name),
      value: o.optionId,
    }))
    // Upstream `interaction_*` permission-wrapped questions (e.g. `agy`) only accept offered `optionId`
    // values and reject arbitrary free text, so keep choices strictly selectable.
    const fields: AskFieldSpec[] =
      fieldOptions.length > 0
        ? [
            {
              name: 'decision',
              label: isQuestion
                ? { en: 'Response', 'zh-CN': '选择回复' }
                : { en: 'Permission Decision', 'zh-CN': '权限审批' },
              type: 'choice',
              options: fieldOptions,
              required: true,
            },
          ]
        : [
            {
              name: 'decision',
              label: { en: 'Response', 'zh-CN': '回复内容' },
              type: 'text',
              required: true,
              multiline: true,
            },
          ]

    const readOnlyWarning = readOnlyBlocksAuto
      ? 'Read-only mode is active for this conversation: automatic approval is disabled for non-read-only operations. Review carefully before approving, or reject to keep the workspace unchanged.'
      : undefined
    const securityNote =
      req.securityWarning !== undefined ? `Security warning: ${req.securityWarning}` : undefined
    const combinedDescription = [readOnlyWarning, securityNote, req.description]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join('\n\n')

    const spec: AskCreateSpec = {
      conversationId: ctx.parentConversationId,
      ownerPluginId: ACP_PLUGIN_ID,
      kind: isQuestion ? 'question' : 'approval',
      title: ctx.host.redact(`[acp:${ctx.agentId}] ${req.title}`),
      ...(combinedDescription !== '' ? { description: ctx.host.redact(combinedDescription) } : {}),
      fields,
    }

    ctx.onEnterAsk(req)
    try {
      const result = await ctx.host.createAsk(spec)
      if (result.status !== 'answered') {
        return { outcome: { outcome: 'cancelled' } }
      }
      const raw = result.answers['decision']
      const chosenValue = Array.isArray(raw) ? raw[0] : raw
      if (typeof chosenValue !== 'string' || chosenValue.trim() === '') {
        return { outcome: { outcome: 'cancelled' } }
      }
      const matchedOption = req.options.find((o) => o.optionId === chosenValue)
      if (matchedOption) {
        return { outcome: { outcome: 'selected', optionId: matchedOption.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    } finally {
      ctx.onLeaveAsk()
    }
  }

  return {}
}

interface ElicitationCompanionMeta {
  readonly companionKey: string
  readonly hadOtherOption: boolean
  readonly offeredValues: ReadonlySet<string>
}

interface BuiltElicitationForm {
  readonly fields: AskFieldSpec[]
  readonly companions: ReadonlyMap<string, ElicitationCompanionMeta>
}

function isPlainStringCompanion(prop: unknown): boolean {
  if (!isJsonObject(prop)) return false
  return (
    prop['type'] === 'string' &&
    !Array.isArray(prop['enum']) &&
    !Array.isArray(prop['oneOf']) &&
    prop['format'] === undefined
  )
}

interface ExtractedSchemaChoice {
  readonly value: string
  readonly label: string
}

function extractChoicesFromArray(raw: unknown, redact: (s: string) => string): ExtractedSchemaChoice[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ExtractedSchemaChoice[] = []
  for (const item of raw) {
    if (!isJsonObject(item)) continue
    if (typeof item['const'] !== 'string' || item['const'] === '') continue
    const value = item['const']
    const title = typeof item['title'] === 'string' && item['title'].trim() !== '' ? item['title'].trim() : value
    const desc =
      typeof item['description'] === 'string' && item['description'].trim() !== ''
        ? item['description'].trim()
        : undefined
    const label = desc !== undefined ? `${title} — ${desc}` : title
    out.push({ value, label: redact(label) })
  }
  return out.length > 0 ? out : undefined
}

function extractChoicesFromProp(
  prop: Record<string, unknown>,
  redact: (s: string) => string,
): { choices?: ExtractedSchemaChoice[]; multiple: boolean } {
  if (prop['type'] === 'array') {
    const items = isJsonObject(prop['items']) ? prop['items'] : undefined
    const anyOfChoices = items ? extractChoicesFromArray(items['anyOf'] ?? items['oneOf'], redact) : undefined
    if (anyOfChoices) return { choices: anyOfChoices, multiple: true }
    if (items && Array.isArray(items['enum']) && items['enum'].length > 0) {
      return {
        choices: items['enum'].map((v) => ({ value: String(v), label: redact(String(v)) })),
        multiple: true,
      }
    }
    return { multiple: true }
  }

  const oneOfChoices = extractChoicesFromArray(prop['oneOf'], redact)
  if (oneOfChoices) return { choices: oneOfChoices, multiple: false }

  if (Array.isArray(prop['enum']) && prop['enum'].length > 0) {
    return {
      choices: prop['enum'].map((v) => ({ value: String(v), label: redact(String(v)) })),
      multiple: false,
    }
  }

  return { multiple: false }
}

function buildElicitationForm(
  schema: Record<string, unknown> | undefined,
  redact: (s: string) => string,
): BuiltElicitationForm {
  const props = schema && isJsonObject(schema['properties']) ? schema['properties'] : undefined
  const requiredSet = new Set<string>(
    schema && Array.isArray(schema['required'])
      ? schema['required'].filter((k): k is string => typeof k === 'string')
      : [],
  )
  const companions = new Map<string, ElicitationCompanionMeta>()

  if (!props || Object.keys(props).length === 0) {
    return {
      fields: [
        {
          name: 'answer',
          label: { en: 'Answer', 'zh-CN': '回复' },
          type: 'text',
          required: true,
          multiline: true,
        },
      ],
      companions,
    }
  }

  // First pass: identify `<key>_other` / `<key>__other` / `<key>_custom` companion free-text fields.
  const absorbedCompanionKeys = new Set<string>()
  const companionKeyByParent = new Map<string, string>()
  for (const [name, rawProp] of Object.entries(props)) {
    if (!isJsonObject(rawProp)) continue
    const { choices } = extractChoicesFromProp(rawProp, redact)
    if (!choices || choices.length === 0) continue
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
    const label = redact(
      typeof prop['title'] === 'string' && prop['title'].trim() !== ''
        ? prop['title'].trim()
        : typeof prop['description'] === 'string' && prop['description'].trim() !== ''
          ? prop['description'].trim()
          : name,
    )
    const required = requiredSet.has(name)
    const { choices, multiple } = extractChoicesFromProp(prop, redact)

    if (choices && choices.length > 0) {
      const companionKey = companionKeyByParent.get(name)
      const hadOtherOption = companionKey !== undefined && choices.some((c) => c.value === OTHER_CHOICE_VALUE)
      const visibleChoices = hadOtherOption ? choices.filter((c) => c.value !== OTHER_CHOICE_VALUE) : choices
      const options: AskFieldOption[] = (visibleChoices.length > 0 ? visibleChoices : choices).map((c) => ({
        label: c.label,
        value: c.value,
      }))
      if (companionKey !== undefined) {
        companions.set(name, {
          companionKey,
          hadOtherOption,
          offeredValues: new Set(options.map((o) => o.value)),
        })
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
      const defaultValue = typeof prop['default'] === 'boolean' ? String(prop['default']) : undefined
      fields.push({
        name,
        label,
        type: 'confirm',
        required,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      })
    } else {
      const defaultValue =
        typeof prop['default'] === 'string' || typeof prop['default'] === 'number'
          ? String(prop['default'])
          : undefined
      fields.push({
        name,
        label,
        type: 'text',
        required,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      })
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
      if (companion) {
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
      } else {
        out[k] = rawArr
      }
      continue
    }

    const strVal = Array.isArray(v) ? v[0] ?? '' : v
    if (companion && strVal !== '' && !companion.offeredValues.has(strVal)) {
      if (companion.hadOtherOption) {
        out[k] = OTHER_CHOICE_VALUE
      }
      out[companion.companionKey] = strVal
      continue
    }

    if (prop?.['type'] === 'boolean') {
      out[k] = strVal === 'true'
    } else if (prop?.['type'] === 'integer' || prop?.['type'] === 'number') {
      const parsed = Number(strVal)
      out[k] = Number.isFinite(parsed) ? parsed : strVal
    } else {
      out[k] = strVal
    }
  }
  return out
}

async function handleElicitationRequest(
  params: unknown,
  ctx: HandleAcpInboundRequestContext,
): Promise<unknown> {
  const obj = isJsonObject(params) ? params : {}
  // Helmx runs headless/remote nodes and does not advertise URL elicitation; decline honestly if sent anyway.
  if (obj['mode'] === 'url') {
    return { action: 'decline' }
  }
  const message =
    typeof obj['message'] === 'string' && obj['message'].trim() !== ''
      ? obj['message'].trim()
      : 'Agent requests additional input'
  const requestedSchema = isJsonObject(obj['requestedSchema']) ? obj['requestedSchema'] : undefined
  const built = buildElicitationForm(requestedSchema, (t) => ctx.host.redact(t))

  const spec: AskCreateSpec = {
    conversationId: ctx.parentConversationId,
    ownerPluginId: ACP_PLUGIN_ID,
    kind: 'question',
    title: ctx.host.redact(`[acp:${ctx.agentId}] ${message}`),
    fields: built.fields,
  }

  ctx.onEnterAsk()
  try {
    const result = await ctx.host.createAsk(spec)
    if (result.status !== 'answered') {
      return { action: 'cancel' }
    }
    const content = coerceElicitationAnswers(result.answers, requestedSchema, built.companions)
    return { action: 'accept', content }
  } finally {
    ctx.onLeaveAsk()
  }
}
