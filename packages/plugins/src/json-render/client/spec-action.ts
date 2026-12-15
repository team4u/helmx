/** Declarative action directive resolution (pure logic): `helmx:action`, `helmx:open`, `helmx:send`. */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { evaluateSpecValue, type EvalScope } from './evaluator.js'
import { jrCopy, jrTr } from './copy.ts'

type WhenBusyMode = 'steer' | 'followUp' | 'reject'
const WHEN_BUSY_MODES = new Set<string>(['steer', 'followUp', 'reject'])

type ResolvedSpecDirective =
  | { kind: 'action'; actionId: string; pluginId?: string; input: Record<string, unknown> }
  | { kind: 'open'; target: string; split: boolean }
  | { kind: 'send'; conversationId: number; text: string; whenBusy?: WhenBusyMode }

const safeConversationId = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null

/** Resolve `helmx:send` target (omitted / explicit `'current'` -> defaultConversationId; invalid -> null). */
export function parseSendTarget(target: unknown, defaultConversationId?: number): number | null {
  if (target === undefined) return safeConversationId(defaultConversationId)
  if (typeof target === 'number') return safeConversationId(target)
  if (typeof target !== 'string') return null
  const trimmed = target.trim()
  if (!trimmed) return null
  if (trimmed === 'current' || trimmed === 'conversation:current') return safeConversationId(defaultConversationId)
  if (trimmed.startsWith('conversation:')) return safeConversationId(Number(trimmed.slice(13).trim()))
  return /^\d+$/.test(trimmed) ? safeConversationId(Number(trimmed)) : null
}

export function resolveSpecAction(
  raw: unknown,
  scope: EvalScope,
  defaultConversationId?: number,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): ResolvedSpecDirective | { kind: 'invalid'; message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'invalid', message: jrCopy('actionNotObject', locale) }
  }
  const action = raw as Record<string, unknown>
  const type = action['type']

  if (type === 'helmx:action') {
    const actionId = action['actionId']
    if (typeof actionId !== 'string' || !actionId.trim()) return { kind: 'invalid', message: jrCopy('actionMissingId', locale) }
    const inputRaw = evaluateSpecValue(action['input'] ?? {}, scope)
    const input = inputRaw !== null && typeof inputRaw === 'object' && !Array.isArray(inputRaw) ? (inputRaw as Record<string, unknown>) : {}
    const pluginId = typeof action['pluginId'] === 'string' && action['pluginId'] !== '' ? action['pluginId'] : undefined
    return { kind: 'action', actionId, ...(pluginId ? { pluginId } : {}), input }
  }

  if (type === 'helmx:open') {
    const target = evaluateSpecValue<string>(action['target'], scope)
    if (typeof target !== 'string' || !target.trim()) return { kind: 'invalid', message: jrCopy('openTargetEmpty', locale) }
    return { kind: 'open', target, split: action['split'] === true }
  }

  if (type === 'helmx:send') {
    const rawTarget = action['target']
    const explicitCurrent = typeof rawTarget === 'string' && (rawTarget.trim() === 'current' || rawTarget.trim() === 'conversation:current')
    const evaluatedTarget = evaluateSpecValue(rawTarget, scope)
    const targetOmitted = rawTarget === undefined || explicitCurrent
    const conversationId = targetOmitted
      ? parseSendTarget(explicitCurrent ? 'current' : undefined, defaultConversationId)
      : parseSendTarget(evaluatedTarget, undefined)
    if (conversationId === null) {
      const valStr = JSON.stringify(evaluatedTarget) ?? String(evaluatedTarget)
      return {
        kind: 'invalid',
        message: targetOmitted
          ? jrCopy('sendNoTargetNoDefault', locale)
          : safeConversationId(defaultConversationId) !== null
            ? jrTr(locale, `helmx:send target is invalid after evaluation (${valStr}, usually a missing template path); expected conversation:<id> or a positive integer`, `helmx:send target 求值后无效（${valStr}，通常为模板路径缺失）：应为 conversation:<id> 或正整数`)
            : jrCopy('sendTargetInvalid', locale),
      }
    }
    const text = evaluateSpecValue<string>(action['text'], scope)
    if (typeof text !== 'string' || !text.trim()) return { kind: 'invalid', message: jrCopy('sendTextEmpty', locale) }
    const whenBusyRaw = evaluateSpecValue(action['whenBusy'], scope)
    if (whenBusyRaw !== undefined && whenBusyRaw !== null && (typeof whenBusyRaw !== 'string' || !WHEN_BUSY_MODES.has(whenBusyRaw))) {
      return { kind: 'invalid', message: jrTr(locale, `helmx:send whenBusy is invalid: ${String(whenBusyRaw)} (expected steer | followUp | reject)`, `helmx:send whenBusy 无效：${String(whenBusyRaw)}（应为 steer | followUp | reject）`) }
    }
    return {
      kind: 'send', conversationId, text,
      ...(typeof whenBusyRaw === 'string' && WHEN_BUSY_MODES.has(whenBusyRaw) ? { whenBusy: whenBusyRaw as WhenBusyMode } : {}),
    }
  }

  return { kind: 'invalid', message: jrTr(locale, `Unknown action type: ${String(type)}`, `未知的动作类型: ${String(type)}`) }
}
