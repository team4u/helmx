/** Declarative action directive resolution (pure logic): `helmx:action`, `helmx:open`, `helmx:send`, `state:set`, `state:reset`. */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { evaluateSpecValue, type EvalScope } from './evaluator.js'
import { isSafeStateKey } from './primitive-context.ts'
import { jrCopy, jrTr } from './copy.ts'

type WhenBusyMode = 'steer' | 'followUp' | 'reject'
const WHEN_BUSY_MODES = new Set<string>(['steer', 'followUp', 'reject'])

export type ResolvedSpecDirective =
  | { kind: 'action'; actionId: string; pluginId?: string; input: Record<string, unknown>; resultKey?: string; secret?: boolean }
  | { kind: 'open'; target: string; split: boolean }
  | { kind: 'send'; conversationId: number; text: string; whenBusy?: WhenBusyMode; secret?: boolean }
  | { kind: 'state:set'; key: string; value: unknown }
  | { kind: 'state:reset'; key?: string }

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

  if (type === 'state:set' || type === 'state:reset') return resolveStateDirective(action, scope, locale)

  if (type === 'helmx:action') {
    const actionId = action['actionId']
    if (typeof actionId !== 'string' || !actionId.trim()) return { kind: 'invalid', message: jrCopy('actionMissingId', locale) }
    const inputRaw = evaluateSpecValue(action['input'] ?? {}, scope)
    const input = inputRaw !== null && typeof inputRaw === 'object' && !Array.isArray(inputRaw) ? (inputRaw as Record<string, unknown>) : {}
    const pluginId = typeof action['pluginId'] === 'string' && action['pluginId'] !== '' ? action['pluginId'] : undefined
    let resultKey: string | undefined
    if (action['resultKey'] !== undefined) {
      // A resultKey must be a safe top-level name: it becomes `$result.<key>` and is read by every binding.
      if (!isSafeStateKey(action['resultKey'])) return { kind: 'invalid', message: jrTr(locale, `helmx:action resultKey is invalid (${String(action['resultKey'])}); expected a top-level identifier`, `helmx:action 的 resultKey 无效（${String(action['resultKey'])}）：应为顶层标识符`) }
      resultKey = action['resultKey']
    }
    return { kind: 'action', actionId, ...(pluginId ? { pluginId } : {}), input, ...(resultKey !== undefined ? { resultKey } : {}), ...(action['secret'] === true ? { secret: true } : {}) }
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
      ...(action['secret'] === true ? { secret: true } : {}),
    }
  }

  return { kind: 'invalid', message: jrTr(locale, `Unknown action type: ${String(type)}`, `未知的动作类型: ${String(type)}`) }
}

/** Local state directives: evaluated against the current scope, no host round trip. */
function resolveStateDirective(
  action: Record<string, unknown>,
  scope: EvalScope,
  locale: HelmxLocale,
): ResolvedSpecDirective | { kind: 'invalid'; message: string } {
  const key = action['key']
  if (action['type'] === 'state:reset' && (key === undefined || key === null)) return { kind: 'state:reset' }
  if (!isSafeStateKey(key)) {
    return { kind: 'invalid', message: jrTr(locale, `${String(action['type'])} key is invalid (${String(key)}); expected a top-level identifier`, `${String(action['type'])} 的 key 无效（${String(key)}）：应为顶层标识符`) }
  }
  if (action['type'] === 'state:reset') return { kind: 'state:reset', key }
  if (!Object.prototype.hasOwnProperty.call(action, 'value')) {
    return { kind: 'invalid', message: jrTr(locale, 'state:set requires a value', 'state:set 缺少 value') }
  }
  // A missing template path evaluates to undefined; writing `undefined` would silently erase the key, so reject it.
  const value = evaluateSpecValue(action['value'], scope)
  if (value === undefined) {
    return { kind: 'invalid', message: jrTr(locale, `state:set value for "${key}" evaluated to undefined (a template path is missing)`, `state:set 的 "${key}" 的 value 求值为 undefined（模板路径缺失）`) }
  }
  return { kind: 'state:set', key, value }
}

export interface RefreshDirective {
  kind: 'refresh'
  actionId: string
  pluginId?: string
  input: Record<string, unknown>
  resultKey: string
}

/**
 * Root `refresh: { type:'helmx:action', actionId, pluginId?, input?, resultKey }` (#38): only `helmx:action` with a
 * `resultKey` is accepted. `helmx:send`, arrays and missing `resultKey` are rejected so the toolbar never shows a
 * refresh button that cannot produce an in-place snapshot update.
 */
export function resolveRefreshDirective(
  raw: unknown,
  scope: EvalScope,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): RefreshDirective | { kind: 'invalid'; message: string } | null {
  if (raw === undefined || raw === null) return null
  const resolved = resolveSpecAction(raw, scope, undefined, locale)
  if (resolved.kind === 'invalid') return resolved
  if (resolved.kind !== 'action' || resolved.resultKey === undefined) {
    return { kind: 'invalid', message: jrTr(locale, 'refresh must be a helmx:action directive with resultKey', 'refresh 必须是带 resultKey 的 helmx:action 指令') }
  }
  return { kind: 'refresh', actionId: resolved.actionId, ...(resolved.pluginId !== undefined ? { pluginId: resolved.pluginId } : {}), input: resolved.input, resultKey: resolved.resultKey }
}
