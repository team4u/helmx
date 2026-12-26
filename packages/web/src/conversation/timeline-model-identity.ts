import { formatModelDisplay, formatModelShortName, isJsonObject, type ConversationEntry, type ConversationLive, type ModelDisplayResolver } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isAssistantMessage, nonEmptyString } from './timeline-entries.js'
import type { AssistantTurn, TimelineItem } from './timeline-model.js'

export interface AssistantModelIdentity { provider: string; model: string; thinkingLevel?: string }
export interface AssistantModelBoundaryInfo { readonly model: AssistantModelIdentity; readonly label: string }

export const sameAssistantModelIdentity = (a: AssistantModelIdentity, b: AssistantModelIdentity): boolean =>
  a.provider === b.provider && a.model === b.model

const normalizeThinkingLevel = (v: unknown): string | undefined => {
  const s = nonEmptyString(v)?.trim()
  return s && s.toLowerCase() !== 'off' ? s : undefined
}

function modelIdentity(raw: unknown, live: boolean): AssistantModelIdentity | undefined {
  if (!isJsonObject(raw)) return undefined
  const provider = nonEmptyString(raw.provider)
  const model = nonEmptyString(raw.model)
  if (!provider || !model) return undefined
  const thinkingLevel = normalizeThinkingLevel(raw.thinkingLevel) ?? (live ? undefined : normalizeThinkingLevel(raw.providerThinkingLevel))
  return { provider: live ? provider.trim() : provider, model: live ? model.trim() : model, ...(thinkingLevel ? { thinkingLevel } : {}) }
}

export function parseAssistantModelIdentity(entry: ConversationEntry): AssistantModelIdentity | undefined {
  if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) return undefined
  return modelIdentity(entry.model.find(isAssistantMessage), false)
}

export function parseLiveModelIdentity(live: ConversationLive | undefined): AssistantModelIdentity | undefined {
  return modelIdentity(live?.generation?.model, true)
}

const assistantModelRef = ({ provider, model }: AssistantModelIdentity): string => `${provider}/${model}`

export function assistantModelShortLabel(identity: AssistantModelIdentity, display: ModelDisplayResolver = formatModelDisplay): string {
  return display(assistantModelRef(identity)).label ?? formatModelShortName(identity.model)
}

export function assistantModelBoundaryLabel(next: AssistantModelIdentity, prev?: AssistantModelIdentity, display: ModelDisplayResolver = formatModelDisplay): string {
  const nextShort = assistantModelShortLabel(next, display)
  if (!prev) return nextShort
  const sameShort = assistantModelShortLabel(prev, display) === nextShort
  const { label, title } = display(assistantModelRef(next))
  if (label) return sameShort ? title : label
  if (sameShort && next.model === nextShort) return title
  if (prev.provider !== next.provider && (sameShort || next.model.includes('/'))) return title
  return sameShort ? next.model : nextShort
}

export function assistantModelFullLabel(identity: AssistantModelIdentity, t: WebMessageTranslator, display: ModelDisplayResolver = formatModelDisplay): string {
  const base = display(assistantModelRef(identity)).title
  return identity.thinkingLevel ? t('conv.model.thinkingSuffix', { base, level: identity.thinkingLevel }) : base
}

export function buildAssistantModelBoundaries(items: ReadonlyArray<TimelineItem>, display?: ModelDisplayResolver): Map<string, AssistantModelBoundaryInfo> {
  const out = new Map<string, AssistantModelBoundaryInfo>()
  let prev: AssistantTurn | undefined
  for (const item of items) {
    if (item.kind === 'divider') { prev = undefined; continue }
    if (item.kind !== 'assistant') continue
    if (prev?.model && item.model && !sameAssistantModelIdentity(prev.model, item.model)) {
      out.set(item.key, { model: item.model, label: assistantModelBoundaryLabel(item.model, prev.model, display) })
    }
    prev = item
  }
  return out
}
