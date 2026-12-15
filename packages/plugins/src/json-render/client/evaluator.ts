/** @json-render expression evaluator supporting brace paths, bracket keys, JSON Pointer `/$...`, and raw JS type preservation.
 * Scope roots are plain `$`-prefixed keys (`$data`, `$state`, `$result`, `$row`, `$value`, `$form`, `$docs`...): every read walks own
 * properties only, so `constructor`/`__proto__`/`prototype` can never escape into `Object.prototype`. */

/** Scope roots the runtime provisions; used for diagnostics (any `$` key is readable, unknown roots resolve to `undefined`). */
export const SCOPE_ROOTS = ['$data', '$state', '$result', '$row', '$item', '$value', '$form', '$category', '$series', '$docs', '$sessionDocs'] as const
export type ScopeRoot = (typeof SCOPE_ROOTS)[number]
export const isScopeRoot = (key: string): key is ScopeRoot => (SCOPE_ROOTS as readonly string[]).includes(key)

/** Top-level state key rule for `bind` / `state:set`: identifier-like, never a prototype hazard. */
export const STATE_KEY_RE = /^[A-Za-z_][\w-]{0,63}$/
export const STATE_KEY_FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
export function isSafeStateKey(key: unknown): key is string {
  return typeof key === 'string' && STATE_KEY_RE.test(key) && !STATE_KEY_FORBIDDEN.has(key)
}

export interface EvalScope {
  $docs?: Record<string, unknown>
  $data?: Record<string, unknown>
  $row?: Record<string, unknown>
  $value?: unknown
  $form?: Record<string, unknown>
  [key: string]: unknown
}

export function parseExpressionSegments(rawExpr: string): string[] {
  const expr = rawExpr.trim()
  if (!expr) return []
  if (expr.startsWith('/$')) {
    return expr.slice(1).split('/').filter(Boolean).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
  }
  const segments: string[] = []
  let i = 0
  while (i < expr.length) {
    if (expr[i] === '.') { i++; continue }
    if (expr[i] === '[') {
      i++
      while (i < expr.length && /\s/.test(expr[i]!)) i++
      const quote = expr[i]
      let key = ''
      if (quote === '"' || quote === "'") {
        for (i++; i < expr.length && expr[i] !== quote; i++) {
          if (expr[i] === '\\' && i + 1 < expr.length) i++
          key += expr[i]
        }
        if (expr[i] === quote) i++
        while (i < expr.length && expr[i] !== ']') i++
      } else {
        for (; i < expr.length && expr[i] !== ']'; i++) key += expr[i]
        key = key.trim()
      }
      if (expr[i] === ']') i++
      segments.push(key)
    } else {
      let token = ''
      for (; i < expr.length && expr[i] !== '.' && expr[i] !== '['; i++) token += expr[i]
      const trimmed = token.trim()
      if (trimmed) segments.push(trimmed)
    }
  }
  return segments
}

function resolvePathInScope(rawExpr: string, scope: EvalScope): unknown {
  const segments = parseExpressionSegments(rawExpr)
  if (segments.length === 0) return undefined
  // Scope lookup is also own-property: `{$constructor}` / `{$__proto__}` never reach Object.prototype.
  if (!Object.prototype.hasOwnProperty.call(scope, segments[0]!)) return undefined
  let current: unknown = scope
  for (const seg of segments) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      if (seg === 'length') return current.length
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined
      current = current[idx]
    } else if (typeof current === 'object') {
      // Read own properties only to block prototype-chain escapes (__proto__/constructor/prototype).
      current = Object.prototype.hasOwnProperty.call(current, seg) ? (current as Record<string, unknown>)[seg] : undefined
    } else {
      return undefined
    }
  }
  return current
}

const SINGLE_BRACE_EXPR_RE = /^\{([^{}]+)\}$/
const MULTI_BRACE_EXPR_RE = /\{([^{}]+)\}/g
const isBindableExpression = (expr: string): boolean => /^\$[\w$]*(\.|\[|$)/.test(expr)

function interpolate(template: string, scope: EvalScope): string {
  return template.replace(MULTI_BRACE_EXPR_RE, (full, expr: string) => {
    if (!isBindableExpression(expr)) return full
    const val = resolvePathInScope(expr, scope)
    if (val === undefined || val === null) return ''
    return typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' ? String(val) : JSON.stringify(val)
  })
}

export function evaluateSpecValue<T = unknown>(template: unknown, scope: EvalScope): T {
  if (typeof template === 'string') {
    const trimmed = template.trim()
    if (trimmed.startsWith('/$')) return resolvePathInScope(trimmed, scope) as T
    const single = SINGLE_BRACE_EXPR_RE.exec(trimmed)
    if (single?.[1] !== undefined && isBindableExpression(single[1])) return resolvePathInScope(single[1], scope) as T
    return (template.includes('{') && template.includes('}') ? interpolate(template, scope) : template) as unknown as T
  }
  if (Array.isArray(template)) return template.map((item) => evaluateSpecValue(item, scope)) as unknown as T
  if (template !== null && typeof template === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) out[k] = evaluateSpecValue(v, scope)
    return out as T
  }
  return template as T
}
