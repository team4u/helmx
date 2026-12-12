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
}

export interface AcpPermissionRequestParams {
  toolCallId: string
  title: string
  toolKind?: string
  description?: string
  options: AcpPermissionOption[]
}

const STRICTLY_READ_ONLY_PERMISSION_KINDS = new Set(['read', 'search', 'think'])

export function isStrictlyReadOnlyPermissionKind(toolKind: string | undefined): boolean {
  if (toolKind === undefined) return false
  return STRICTLY_READ_ONLY_PERMISSION_KINDS.has(toolKind.trim().toLowerCase())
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
    options.push({ optionId, name, ...(kind ? { kind } : {}) })
  }
  return {
    toolCallId,
    title,
    ...(rawToolKind !== undefined ? { toolKind: rawToolKind } : {}),
    ...(rawDesc ? { description: rawDesc } : {}),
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
              ...(isQuestion ? { allowCustom: true } : {}),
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
    const combinedDescription = [readOnlyWarning, req.description]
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
      // Custom answer for `interaction_*` question when user provided free text.
      return {
        outcome: {
          outcome: 'selected',
          optionId: chosenValue,
          ...(isQuestion ? { text: chosenValue } : {}),
        },
      }
    } finally {
      ctx.onLeaveAsk()
    }
  }

  return {}
}

async function handleElicitationRequest(
  params: unknown,
  ctx: HandleAcpInboundRequestContext,
): Promise<unknown> {
  const obj = isJsonObject(params) ? params : {}
  const message =
    typeof obj['message'] === 'string' && obj['message'].trim() !== ''
      ? obj['message'].trim()
      : 'Agent requests additional input'
  const requestedSchema = isJsonObject(obj['requestedSchema']) ? obj['requestedSchema'] : undefined
  const fields = buildAskFieldsFromElicitationSchema(requestedSchema, (t) => ctx.host.redact(t))

  const spec: AskCreateSpec = {
    conversationId: ctx.parentConversationId,
    ownerPluginId: ACP_PLUGIN_ID,
    kind: 'question',
    title: ctx.host.redact(`[acp:${ctx.agentId}] ${message}`),
    fields,
  }

  ctx.onEnterAsk()
  try {
    const result = await ctx.host.createAsk(spec)
    if (result.status !== 'answered') {
      return { action: 'cancel' }
    }
    const content = coerceElicitationAnswers(result.answers, requestedSchema)
    return { action: 'accept', content }
  } finally {
    ctx.onLeaveAsk()
  }
}

function buildAskFieldsFromElicitationSchema(
  schema: Record<string, unknown> | undefined,
  redact: (s: string) => string,
): AskFieldSpec[] {
  const props = schema && isJsonObject(schema['properties']) ? schema['properties'] : undefined
  const requiredSet = new Set<string>(
    schema && Array.isArray(schema['required'])
      ? schema['required'].filter((k): k is string => typeof k === 'string')
      : [],
  )
  if (!props || Object.keys(props).length === 0) {
    return [
      {
        name: 'answer',
        label: { en: 'Answer', 'zh-CN': '回复' },
        type: 'text',
        required: true,
        multiline: true,
      },
    ]
  }

  const fields: AskFieldSpec[] = []
  for (const [name, rawProp] of Object.entries(props)) {
    const prop = isJsonObject(rawProp) ? rawProp : {}
    const label = redact(
      typeof prop['title'] === 'string' && prop['title'].trim() !== ''
        ? prop['title'].trim()
        : typeof prop['description'] === 'string' && prop['description'].trim() !== ''
          ? prop['description'].trim()
          : name,
    )
    const required = requiredSet.has(name)
    if (Array.isArray(prop['enum']) && prop['enum'].length > 0) {
      const options: AskFieldOption[] = prop['enum'].map((v) => ({
        label: redact(String(v)),
        value: String(v),
      }))
      fields.push({ name, label, type: 'select', options, required })
    } else if (prop['type'] === 'boolean') {
      fields.push({ name, label, type: 'confirm', required })
    } else {
      fields.push({ name, label, type: 'text', required })
    }
  }
  return fields
}

function coerceElicitationAnswers(
  answers: AskAnswers,
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const props = schema && isJsonObject(schema['properties']) ? schema['properties'] : undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(answers)) {
    const prop = props && isJsonObject(props[k]) ? props[k] : undefined
    const strVal = Array.isArray(v) ? v[0] ?? '' : v
    if (prop?.['type'] === 'boolean') {
      out[k] = strVal === 'true'
    } else if (prop?.['type'] === 'integer' || prop?.['type'] === 'number') {
      const parsed = Number(strVal)
      out[k] = Number.isFinite(parsed) ? parsed : strVal
    } else {
      out[k] = v
    }
  }
  return out
}
