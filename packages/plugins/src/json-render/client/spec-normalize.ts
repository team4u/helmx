/**
 * Dual-form (tree shorthand & flat elements) JSON spec normalization for builtin:json-render.
 *
 * 结构与契约校验单一真源在 `../spec-contract.ts`（纯 TS，服务端 validate_spec 同源）；
 * 本模块只负责：把诊断翻译为当前 locale、**局部降级**无效子树（保留有效兄弟）。
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { jrCopy, jrTr } from './copy.ts'
import {
  SPEC_LIMITS, isFlatSpec, isRootOnlyKey, validateSpec,
  type SpecIssue, type ValidateSpecOptions,
} from '../spec-contract.js'

export { isFlatSpec } from '../spec-contract.js'
export const MAX_SPEC_DEPTH: number = SPEC_LIMITS.maxDepth
export const MAX_SPEC_NODES: number = SPEC_LIMITS.maxNodes

const DEGRADED_COMPONENT = '__degraded__'

export interface NormalizedSpecNode {
  component: string
  props: Record<string, unknown>
  children: NormalizedSpecNode[]
}

export interface NormalizedSpec {
  root: NormalizedSpecNode | null
  /** 整卡降级（根非法 / 解析失败）；局部降级时为 false，由 `issues` 与子树 `__degraded__` 节点表达。 */
  degraded: boolean
  reason?: string
  /** 全部诊断（含 warning），按遍历顺序；局部 error 已体现为 `__degraded__` 子节点。 */
  issues: SpecIssue[]
}

export const isDegradedNode = (node: NormalizedSpecNode): boolean => node.component === DEGRADED_COMPONENT

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const readComponentName = (node: Record<string, unknown>): string => {
  const raw = node['component'] ?? node['type']
  return typeof raw === 'string' ? raw.trim() : ''
}

function degradedNode(reason: string, issues: SpecIssue[]): NormalizedSpecNode {
  return { component: DEGRADED_COMPONENT, props: { reason, issues }, children: [] }
}

/** 诊断码 → 本地化文案（契约 message 为英文机器可读；卡片内展示当前 locale）。 */
function describeIssue(issue: SpecIssue, locale: HelmxLocale): string {
  const where = issue.path === '' ? '' : issue.path
  const zh = locale === 'zh-CN'
  const detail = (() => {
    switch (issue.code) {
      case 'unknown_component': return zh ? `未注册的组件：${issue.message.replace(/^Unregistered component: /, '')}` : issue.message
      case 'missing_component': return jrCopy('missingComponent', locale)
      case 'invalid_prop_type': return zh ? `属性类型无效：${issue.message}` : `Invalid prop type: ${issue.message}`
      case 'invalid_prop_value': return zh ? `属性取值无效：${issue.message}` : `Invalid prop value: ${issue.message}`
      case 'required_prop_missing': return zh ? `缺少必填属性：${issue.message.replace(/^Component \S+ requires /, '')}` : issue.message
      case 'depth_exceeded': return jrTr(locale, `Spec exceeds the maximum nesting depth (${SPEC_LIMITS.maxDepth})`, `Spec 超过最大嵌套深度上限（${SPEC_LIMITS.maxDepth}）`)
      case 'node_limit_exceeded': return jrTr(locale, `Spec exceeds the maximum node count (${SPEC_LIMITS.maxNodes})`, `Spec 超过最大节点数上限（${SPEC_LIMITS.maxNodes}）`)
      case 'flat_circular_reference': return zh ? `元素${issue.message.replace(/^Element (\S+) has a circular reference$/, '$1')}存在循环引用` : issue.message
      case 'flat_duplicate_reference': return zh ? `元素${issue.message.replace(/^Element (\S+) is referenced more than once.*$/, '$1')}被重复引用` : issue.message
      case 'flat_missing_element': return zh ? issue.message.replace(/^Flat spec root element '(.*)' is missing or invalid$/, `扁平 Spec 的根元素 '$1' 缺失或非法`).replace(/^Element (\S+) is missing or invalid$/, `元素 $1 缺失或非法`) : issue.message
      case 'dangerous_input': return zh ? `危险输入已阻断：${issue.message}` : `Blocked dangerous input: ${issue.message}`
      case 'invalid_action': return zh ? `动作指令无效：${issue.message}` : `Invalid action: ${issue.message}`
      case 'invalid_action_type': return zh ? `未知动作类型：${issue.message}` : issue.message
      case 'invalid_bind_key': case 'invalid_state_key': return zh ? `绑定键无效：${issue.message}` : issue.message
      case 'table_columns_exceeded': case 'chart_series_exceeded': case 'heatmap_cells_exceeded': case 'list_limit_exceeded': case 'string_too_long':
        return zh ? `超出资源预算：${issue.message}` : `Resource budget exceeded: ${issue.message}`
      case 'invalid_root': return zh ? `节点结构无效：${issue.message}` : issue.message
      default: return issue.message
    }
  })()
  return where ? `${detail} @ ${where}` : detail
}

export type NormalizeSpecOptions = ValidateSpecOptions

const SOFT_RENDER_CODES = new Set<SpecIssue['code']>([
  'unknown_component', 'unknown_prop', 'invalid_prop_type', 'invalid_prop_value', 'string_too_long',
  'table_rows_exceeded', 'table_columns_exceeded', 'chart_points_exceeded', 'heatmap_cells_exceeded', 'scope_not_declared', 'path_not_found',
])
const GLOBAL_ERRORS = new Set<SpecIssue['code']>(['spec_too_large', 'depth_exceeded', 'node_limit_exceeded'])
const ROOT_ERROR_PATHS = new Set(['', '/component', '/root', '/elements'])

function belongsToChild(relativePath: string): boolean {
  return relativePath.startsWith('/children/') || /^\/tabs\/\d+\/children\//.test(relativePath)
}

function shouldDegrade(issue: SpecIssue, relativePath: string, flat: boolean): boolean {
  // Treat component alias conflicts as hard errors, including flat props.type on descendants.
  return !SOFT_RENDER_CODES.has(issue.code) || relativePath === '/type' || (flat && relativePath === '/props/type')
}

export function normalizeSpec(spec: unknown, locale: HelmxLocale = DEFAULT_HELMX_LOCALE, options: NormalizeSpecOptions = {}): NormalizedSpec {
  const { issues } = validateSpec(spec, options)
  const errors = issues.filter((issue) => issue.severity === 'error')
  const flat = isFlatSpec(spec) ? spec : undefined
  const rootError = errors.find((issue) => ROOT_ERROR_PATHS.has(issue.path) || GLOBAL_ERRORS.has(issue.code) ||
    (!belongsToChild(issue.path) && !issue.path.startsWith('/expandable/') && shouldDegrade(issue, issue.path, flat !== undefined)))
  if (rootError) {
    const reason = rootError.code === 'spec_not_object' ? jrCopy('specNotObject', locale) : describeIssue(rootError, locale)
    return { root: degradedNode(reason, issues), degraded: true, reason, issues }
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const build = (raw: unknown, path: string, candidates: SpecIssue[]): NormalizedSpecNode | null => {
    if (flat && typeof raw !== 'string') return null
    const nodeErrors = candidates.filter((issue) => {
      const relative = issue.path.slice(path.length)
      return !belongsToChild(relative) && shouldDegrade(issue, relative, flat !== undefined)
    })
    // The root already handled diagnostics above. Flat root expansion keeps its local diagnostic.
    if ((path !== '' || flat) && nodeErrors.length > 0) {
      return degradedNode(describeIssue(nodeErrors[0]!, locale), nodeErrors)
    }

    const id = flat && typeof raw === 'string' ? raw : undefined
    if (id !== undefined && (visiting.has(id) || visited.has(id))) {
      const reason = visiting.has(id)
        ? jrTr(locale, `Element ${id} is circular`, `元素 ${id} 存在循环引用`)
        : jrTr(locale, `Element ${id} is duplicated`, `元素 ${id} 被重复引用`)
      return degradedNode(reason, [])
    }
    if (!flat && typeof raw === 'string') {
      return candidates.some((issue) => shouldDegrade(issue, issue.path.slice(path.length), false))
        ? null : { component: 'Text', props: { variant: 'body', text: raw }, children: [] }
    }
    const node = flat && id !== undefined ? asRecord(Object.hasOwn(flat.elements, id) ? flat.elements[id] : undefined) : asRecord(raw)
    const component = node ? readComponentName(node) : ''
    if (!node || !component) return null

    if (id !== undefined) visiting.add(id)
    const childEntries = node['children']
    const entries = Array.isArray(childEntries) ? childEntries : flat && childEntries !== undefined ? [childEntries] : []
    const children: NormalizedSpecNode[] = []
    entries.forEach((entry, i) => {
      const childPath = `${path}/children/${i}`
      const child = build(entry, childPath, candidates.filter((issue) => issue.path === childPath || issue.path.startsWith(`${childPath}/`)))
      if (child) children.push(child)
    })
    if (id !== undefined) {
      visiting.delete(id)
      visited.add(id)
    }
    const props = flat ? { ...asRecord(node['props']) } : Object.fromEntries(Object.entries(node).filter(([key]) =>
      !['component', 'children', 'type', '__proto__', 'constructor', 'prototype'].includes(key) &&
      (path !== '' || !isRootOnlyKey(component, key))))
    return { component, props, children }
  }

  const root = build(flat?.root ?? spec, '', errors)
  return flat && root === null
    ? { root, degraded: true, reason: jrCopy('rootNormalizeFailed', locale), issues }
    : { root, degraded: false, issues }
}

export function formatSpecText(value: unknown): string {
  if (value === undefined) return '—'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try { return JSON.stringify(value) ?? '—' } catch { return String(value) }
}
