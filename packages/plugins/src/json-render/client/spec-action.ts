/**
 * Declarative action directive resolution (pure logic): `helmx:action`, `helmx:open`, `helmx:send`.
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { evaluateSpecValue, type EvalScope } from './evaluator.js'
import {
  jsonRenderActionMissingActionId,
  jsonRenderActionNotObject,
  jsonRenderOpenTargetEmpty,
  jsonRenderSendNoTargetNoDefault,
  jsonRenderSendTargetEvaluatedInvalid,
  jsonRenderSendTargetInvalid,
  jsonRenderSendTextEmpty,
  jsonRenderSendWhenBusyInvalid,
  jsonRenderUnknownActionType,
} from './copy.ts'

type WhenBusyMode = 'steer' | 'followUp' | 'reject'
const WHEN_BUSY_MODES = new Set<string>(['steer', 'followUp', 'reject'])

type ResolvedSpecDirective =
  | { kind: 'action'; actionId: string; pluginId?: string; input: Record<string, unknown> }
  | { kind: 'open'; target: string; split: boolean }
  | { kind: 'send'; conversationId: number; text: string; whenBusy?: WhenBusyMode }

const safeConversationId = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** Resolve `helmx:send` target (omitted / explicit `'current'` -> defaultConversationId; invalid -> null). */
export function parseSendTarget(target: unknown, defaultConversationId?: number): number | null {
  if (target === undefined) return safeConversationId(defaultConversationId)
  if (typeof target === 'number') return safeConversationId(target)
  if (typeof target !== 'string') return null
  const trimmed = target.trim()
  if (trimmed === '') return null
  if (trimmed === 'current' || trimmed === 'conversation:current') return safeConversationId(defaultConversationId)
  if (trimmed.startsWith('conversation:')) return safeConversationId(Number(trimmed.slice('conversation:'.length).trim()))
  if (/^\d+$/.test(trimmed)) return safeConversationId(Number(trimmed))
  return null
}

export function resolveSpecAction(
  raw: unknown,
  scope: EvalScope,
  defaultConversationId?: number,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): ResolvedSpecDirective | { kind: 'invalid'; message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'invalid', message: jsonRenderActionNotObject(locale) }
  }
  const action = raw as Record<string, unknown>
  const type = action['type']

  if (type === 'helmx:action') {
    const actionId = action['actionId']
    if (typeof actionId !== 'string' || actionId.trim() === '') {
      return { kind: 'invalid', message: jsonRenderActionMissingActionId(locale) }
    }
    const inputRaw = evaluateSpecValue(action['input'] ?? {}, scope)
    const input =
      inputRaw !== null && typeof inputRaw === 'object' && !Array.isArray(inputRaw)
        ? (inputRaw as Record<string, unknown>)
        : {}
    const pluginIdRaw = action['pluginId']
    return {
      kind: 'action',
      actionId,
      ...(typeof pluginIdRaw === 'string' && pluginIdRaw !== '' ? { pluginId: pluginIdRaw } : {}),
      input,
    }
  }

  if (type === 'helmx:open') {
    const target = evaluateSpecValue<string>(action['target'], scope)
    if (typeof target !== 'string' || target.trim() === '') {
      return { kind: 'invalid', message: jsonRenderOpenTargetEmpty(locale) }
    }
    return { kind: 'open', target, split: action['split'] === true }
  }

  if (type === 'helmx:send') {
    // Only an omitted field (undefined) or explicit 'current'/'conversation:current' falls back to defaultConversationId.
    const rawTarget = action['target']
    const explicitCurrent =
      typeof rawTarget === 'string' && (rawTarget.trim() === 'current' || rawTarget.trim() === 'conversation:current')
    const evaluatedTarget = evaluateSpecValue(rawTarget, scope)
    const targetOmitted = rawTarget === undefined || explicitCurrent
    const conversationId = targetOmitted
      ? parseSendTarget(explicitCurrent ? 'current' : undefined, defaultConversationId)
      : parseSendTarget(evaluatedTarget, undefined)
    if (conversationId === null) {
      const hasDefault = safeConversationId(defaultConversationId) !== null
      return {
        kind: 'invalid',
        message: targetOmitted
          ? jsonRenderSendNoTargetNoDefault(locale)
          : hasDefault
            ? jsonRenderSendTargetEvaluatedInvalid(JSON.stringify(evaluatedTarget) ?? String(evaluatedTarget), locale)
            : jsonRenderSendTargetInvalid(locale),
      }
    }
    const text = evaluateSpecValue<string>(action['text'], scope)
    if (typeof text !== 'string' || text.trim() === '') {
      return { kind: 'invalid', message: jsonRenderSendTextEmpty(locale) }
    }
    const whenBusyRaw = evaluateSpecValue(action['whenBusy'], scope)
    if (whenBusyRaw !== undefined && whenBusyRaw !== null && (typeof whenBusyRaw !== 'string' || !WHEN_BUSY_MODES.has(whenBusyRaw))) {
      return { kind: 'invalid', message: jsonRenderSendWhenBusyInvalid(String(whenBusyRaw), locale) }
    }
    return {
      kind: 'send',
      conversationId,
      text,
      ...(typeof whenBusyRaw === 'string' && WHEN_BUSY_MODES.has(whenBusyRaw) ? { whenBusy: whenBusyRaw as WhenBusyMode } : {}),
    }
  }

  return { kind: 'invalid', message: jsonRenderUnknownActionType(String(type), locale) }
}
