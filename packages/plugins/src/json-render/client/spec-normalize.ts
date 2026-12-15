/** Dual-form (tree shorthand & flat elements) JSON spec normalization and KeyValueList resolution. */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { jrCopy, jrTr } from './copy.ts'

export const MAX_SPEC_DEPTH = 32
export const MAX_SPEC_NODES = 1000
const DEGRADED_COMPONENT = '__degraded__'

export interface NormalizedSpecNode {
  component: string
  props: Record<string, unknown>
  children: NormalizedSpecNode[]
}

interface NormalizedSpec {
  root: NormalizedSpecNode | null
  degraded: boolean
  reason?: string
}

const degradedNode = (reason: string): NormalizedSpec => ({
  root: { component: DEGRADED_COMPONENT, props: { reason }, children: [] },
  degraded: true,
  reason,
})

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const readComponentName = (node: Record<string, unknown>): string => {
  const raw = node['component'] ?? node['type']
  return typeof raw === 'string' ? raw.trim() : ''
}

class SpecLimitError extends Error {
  constructor(readonly reason: string) { super(reason) }
}

function claimNode(budget: { count: number; locale: HelmxLocale }, depth: number): void {
  if (depth > MAX_SPEC_DEPTH) {
    throw new SpecLimitError(jrTr(budget.locale, `Spec exceeds the maximum nesting depth (${MAX_SPEC_DEPTH})`, `Spec 超过最大嵌套深度上限（${MAX_SPEC_DEPTH}）`))
  }
  if (++budget.count > MAX_SPEC_NODES) {
    throw new SpecLimitError(jrTr(budget.locale, `Spec exceeds the maximum node count (${MAX_SPEC_NODES})`, `Spec 超过最大节点数上限（${MAX_SPEC_NODES}）`))
  }
}

function normalizeTreeNode(raw: unknown, budget: { count: number; locale: HelmxLocale }, depth: number): NormalizedSpecNode | null {
  const node = asRecord(raw)
  const component = node ? readComponentName(node) : ''
  if (!node || !component) return null
  claimNode(budget, depth)

  const props: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node)) {
    if (k !== 'component' && k !== 'type' && k !== 'children') props[k] = v
  }
  const children: NormalizedSpecNode[] = []
  if (Array.isArray(node['children'])) {
    for (const child of node['children']) {
      if (typeof child === 'string') {
        claimNode(budget, depth + 1)
        children.push({ component: 'Text', props: { variant: 'body', text: child }, children: [] })
      } else {
        const normalized = normalizeTreeNode(child, budget, depth + 1)
        if (normalized) children.push(normalized)
      }
    }
  }
  return { component, props, children }
}

export function isFlatSpec(spec: unknown): boolean {
  const rec = asRecord(spec)
  return rec !== null && typeof rec['root'] === 'string' && rec['root'] !== '' && asRecord(rec['elements']) !== null
}

export function normalizeSpec(spec: unknown, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): NormalizedSpec {
  const record = asRecord(spec)
  if (!record) return degradedNode(jrCopy('specNotObject', locale))
  const budget = { count: 0, locale }

  try {
    if (isFlatSpec(record)) {
      const rootId = record['root'] as string
      const elements = record['elements'] as Record<string, unknown>
      const visiting = new Set<string>()
      const visited = new Set<string>()

      const build = (id: string, depth: number): NormalizedSpecNode | null => {
        if (visited.has(id)) {
          claimNode(budget, depth)
          return { component: DEGRADED_COMPONENT, props: { reason: jrTr(locale, `Element ${id} is referenced more than once (not allowed outside a DAG)`, `元素 ${id} 被重复引用（DAG 之外不允许）`) }, children: [] }
        }
        if (visiting.has(id)) {
          claimNode(budget, depth)
          return { component: DEGRADED_COMPONENT, props: { reason: jrTr(locale, `Element ${id} has a circular reference`, `元素 ${id} 存在循环引用`) }, children: [] }
        }
        const elem = Object.prototype.hasOwnProperty.call(elements, id) ? asRecord(elements[id]) : null
        const component = elem ? readComponentName(elem) : ''
        if (!elem || !component) return null
        claimNode(budget, depth)

        visiting.add(id)
        const rawChildren = elem['children']
        const childIds = Array.isArray(rawChildren) ? rawChildren : rawChildren !== undefined ? [rawChildren] : []
        const children: NormalizedSpecNode[] = []
        for (const childId of childIds) {
          if (typeof childId === 'string') {
            const built = build(childId, depth + 1)
            if (built) children.push(built)
          }
        }
        visiting.delete(id)
        visited.add(id)
        return { component, props: { ...(asRecord(elem['props']) ?? {}) }, children }
      }

      const root = build(rootId, 1)
      return root
        ? { root, degraded: false }
        : degradedNode(jrTr(locale, `Flat spec root element '${rootId}' is missing or invalid`, `扁平 Spec 的根元素 '${rootId}' 缺失或非法`))
    }

    if (!readComponentName(record)) return degradedNode(jrCopy('missingComponent', locale))
    const root = normalizeTreeNode(record, budget, 1)
    return root ? { root, degraded: false } : degradedNode(jrCopy('rootNormalizeFailed', locale))
  } catch (err) {
    if (err instanceof SpecLimitError) return degradedNode(err.reason)
    throw err
  }
}

const isBindingExpr = (v: unknown): v is string =>
  typeof v === 'string' && (v.trim().startsWith('/$') || v.trim().startsWith('{$'))

export function resolveKeyValueItems(items: unknown, evaluate: (expr: string) => unknown): Array<{ label: string; value: string }> {
  if (!Array.isArray(items)) return []
  const out: Array<{ label: string; value: string }> = []
  for (const raw of items) {
    const item = asRecord(raw)
    if (!item) continue
    const labelStr = typeof item['label'] === 'string' && item['label'] !== '' ? item['label'] : undefined
    const keyRaw = item['key']
    const valueRaw = item['value']
    const keyStr = typeof keyRaw === 'string' ? keyRaw : ''
    if ('value' in item && valueRaw !== undefined) {
      out.push({ label: labelStr ?? keyStr, value: formatSpecText(isBindingExpr(valueRaw) ? evaluate(valueRaw) : valueRaw) })
    } else if (isBindingExpr(keyRaw)) {
      out.push({ label: labelStr ?? keyRaw.trim(), value: formatSpecText(evaluate(keyRaw.trim())) })
    } else {
      out.push({ label: labelStr ?? keyStr, value: formatSpecText(keyRaw === undefined ? valueRaw : keyRaw) })
    }
  }
  return out
}

export function formatSpecText(value: unknown): string {
  if (value === undefined) return '—'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try { return JSON.stringify(value) ?? '—' } catch { return String(value) }
}

export const isDegradedNode = (node: NormalizedSpecNode): boolean => node.component === DEGRADED_COMPONENT
