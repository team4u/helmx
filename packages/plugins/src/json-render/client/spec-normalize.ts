/**
 * Dual-form (tree shorthand & flat elements) JSON spec normalization for builtin:json-render.
 *
 * 结构与契约校验单一真源在 `../spec-contract.ts`（纯 TS，服务端 validate_spec 同源）；
 * 本模块只负责：把诊断翻译为当前 locale、**局部降级**无效子树（保留有效兄弟）、保留 KeyValueList 助手。
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import { jrCopy, jrTr } from './copy.ts'
import {
  SPEC_COMPONENTS, SPEC_LIMITS, SPEC_ROOT_REFRESH_KEYS, SPEC_ROOT_SCOPE_KEYS,
  isFlatSpec as contractIsFlatSpec, validateSpec, type SpecIssue, type ValidateSpecOptions,
} from '../spec-contract.js'

/** 根级作用域源与刷新声明：由运行时直接从 spec 根读取，永不作为组件 props 下传（#119）。 */
const ROOT_ONLY_KEYS: ReadonlySet<string> = new Set([...SPEC_ROOT_SCOPE_KEYS, ...SPEC_ROOT_REFRESH_KEYS])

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

const isFlat = (spec: unknown): spec is { root: string; elements: Record<string, unknown> } =>
  contractIsFlatSpec(spec) && asRecord((spec as Record<string, unknown>)['elements']) !== null

const degradedNode = (reason: string, issues: SpecIssue[] = []): NormalizedSpec => ({
  root: { component: DEGRADED_COMPONENT, props: { reason, issues }, children: [] },
  degraded: true,
  reason,
  issues,
})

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

export interface NormalizeSpecOptions extends ValidateSpecOptions {}

/**
 * Normalize + validate a parsed Spec. Invalid subtrees degrade locally into `__degraded__` nodes
 * carrying `reason` / `issues` while valid siblings are kept; root-level failures degrade the whole card.
 */
export function normalizeSpec(spec: unknown, locale: HelmxLocale = DEFAULT_HELMX_LOCALE, options: NormalizeSpecOptions = {}): NormalizedSpec {
  const record = asRecord(spec)
  if (!record) return degradedNode(jrCopy('specNotObject', locale), [{ path: '', code: 'spec_not_object', message: 'Spec must be a JSON object', severity: 'error' }])

  const result = validateSpec(spec, options)
  const issues = result.issues
  // 根自身（根级结构 + 根组件直接属性，不含 children/* 与 tabs/*/children）的 error 整卡降级；
  // 子树错误由 buildTree/errorsUnder 局部降级。`type` 冲突与 `unsafe_input_type` 属安全/语义边界，
  // 必须降级——否则根级 TextInput 会剥掉 type 后按默认明文 text 渲染（#208/#229）。
  const rootErrors = issues.filter((i) => {
    if (i.severity !== 'error') return false
    if (i.path === '' || i.path === '/component' || i.path === '/root' || i.path === '/elements') return true
    if (i.code === 'spec_too_large' || i.code === 'depth_exceeded' || i.code === 'node_limit_exceeded') return true
    if (i.path === '/type') return true
    // 扁平形态根元素的 `props.type` 误用（#229）：与树状 `/type` 同属安全/语义边界，整卡降级。
    if (i.path === '/props/type' && result.ok === false && (spec as Record<string, unknown>)['elements'] !== undefined) return true
    // 根组件缺必填同样整卡降级（#268）：此前为了保留 SchemaForm 的友好文案而排除，但 Text/Badge/
    // MetricCard/Button 等多数组件没有原位诊断，会静默渲染成 "—" 或空按钮（AGENTS §3）。
    // 根节点没有兄弟可保留，整卡与局部降级视觉等价，文案统一且不依赖组件自觉。
    // 属性类型不符（invalid_prop_type）仍交组件自身：charts/table/SchemaForm 已有原位显式降级诊断
    // （「非法声明显式降级」），且有值可渲染（text:42 → "42"），契约层抢跑会让这些诊断变死代码。
    if (i.code === 'required_prop_missing') {
      const r = i.path.startsWith('/') ? i.path.slice(1) : i.path
      return r !== '' && !r.startsWith('children/') && !/^tabs\/\d+\/children\//.test(r) && !r.startsWith('expandable/')
    }
    if (SOFT_RENDER_CODES.has(i.code)) return false
    const rest = i.path.startsWith('/') ? i.path.slice(1) : i.path
    return rest !== '' && !rest.startsWith('children/') && !/^tabs\/\d+\/children\//.test(rest) && !rest.startsWith('expandable/')
  })
  if (rootErrors.length > 0) {
    return degradedNode(describeIssue(rootErrors[0]!, locale), issues)
  }

  if (isFlat(spec)) {
    const flat = buildFlat(spec, issues, locale)
    return { root: flat.root, degraded: flat.root === null, ...(flat.root === null ? { reason: jrCopy('rootNormalizeFailed', locale) } : {}), issues }
  }

  const root = buildTree(record, issues, locale, true)
  return { root, degraded: false, issues }
}

/** Build a tree node from raw children, replacing any child whose path carries an error with a `__degraded__` node. */
function buildTree(node: Record<string, unknown>, issues: SpecIssue[], locale: HelmxLocale, isRoot: boolean, basePath = ''): NormalizedSpecNode | null {
  const component = readComponentName(node)
  if (!component) return isRoot ? null : null
  const props: Record<string, unknown> = {}
  // 组件契约显式声明的同名属性（如图表 data）是组件 prop，不是根作用域源；仅未声明者才按根键剥离。
  const rootContract = isRoot && Object.hasOwn(SPEC_COMPONENTS, component) ? SPEC_COMPONENTS[component] : undefined
  // 树状 `type` 只作组件名别名（与 component 一致或单独出现）；任何与 component 冲突的 type 已由契约
  // 诊断为 error 并使该节点/整卡降级，绝不再迁移成 inputType（#229）。
  for (const [k, v] of Object.entries(node)) {
    if (k === 'component' || k === 'children' || k === 'type') continue
    if (isRoot && ROOT_ONLY_KEYS.has(k) && !(rootContract && Object.hasOwn(rootContract.props, k))) continue
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    props[k] = v
  }
  const children: NormalizedSpecNode[] = []
  if (Array.isArray(node['children'])) {
    node['children'].forEach((child, i) => {
      const childPath = `${basePath}/children/${i}`
      const childErrors = errorsUnder(issues, childPath)
      // 节点自身（含 /component、直接属性、Tabs 子树）出错 → 整个子树局部降级，兄弟保留。
      if (childErrors.own.length > 0) {
        children.push({ component: DEGRADED_COMPONENT, props: { reason: describeIssue(childErrors.own[0]!, locale), issues: childErrors.own }, children: [] })
        return
      }
      if (typeof child === 'string') {
        if (childErrors.deep.length === 0) children.push({ component: 'Text', props: { variant: 'body', text: child }, children: [] })
        return
      }
      const childRec = asRecord(child)
      if (!childRec) return
      const built = buildTree(childRec, issues, locale, false, childPath)
      if (built) children.push(built)
    })
  }
  return { component, props, children }
}

/**
 * 渲染期不降级、由运行时安全回退处理的问题码（validate_spec 对模型/工具仍视为 error）：
 * 未知组件 → 原位 `Unregistered component` Callout；枚举/类型不符 → 组件默认值；未知属性 → 忽略；
 * 行/点超限 → 组件截断并提示；作用域未声明 / 动作未注册 → 运行时空值与点击时报错。
 */
const SOFT_RENDER_CODES: ReadonlySet<string> = new Set([
  'unknown_component', 'unknown_prop', 'invalid_prop_type', 'invalid_prop_value', 'string_too_long',
  'table_rows_exceeded', 'table_columns_exceeded', 'chart_points_exceeded', 'heatmap_cells_exceeded', 'scope_not_declared', 'path_not_found',
])

/**
 * 把 `path` 子树下的 error 拆成 `own`（该节点自身：/component、直接属性、tabs 子树）与 `deep`（仅更深层的 children/*）。
 * `own` 非空即降级本节点；`deep` 由子节点递归处理。软性问题跳过（见 SOFT_RENDER_CODES）。
 */
function errorsUnder(issues: SpecIssue[], path: string): { own: SpecIssue[]; deep: SpecIssue[] } {
  const own: SpecIssue[] = []
  const deep: SpecIssue[] = []
  for (const it of issues) {
    if (it.severity !== 'error') continue
    // `type` 冲突与 `unsafe_input_type` 是安全/语义边界（可能变明文/静默文本化），不走软性回退。
    if (SOFT_RENDER_CODES.has(it.code) && it.path !== `${path}/type` && it.code !== 'unsafe_input_type') continue
    if (it.path === path || it.path === `${path}/component` || it.path === `${path}/type`) own.push(it)
    else if (it.path.startsWith(`${path}/`)) {
      const rest = it.path.slice(path.length + 1)
      if (rest.startsWith('children/') || /^tabs\/\d+\/children\//.test(rest)) deep.push(it)
      else own.push(it)
    } else if (it.code === 'depth_exceeded' || it.code === 'node_limit_exceeded') {
      // 全局预算错误：挂到首个触发路径，由其所在子树降级（validateSpec 已在触发点报告）。
      if (it.path.startsWith(`${path}/`) || it.path === path) own.push(it)
    }
  }
  return { own, deep }
}

function buildFlat(spec: { root: string; elements: Record<string, unknown> }, issues: SpecIssue[], locale: HelmxLocale): { root: NormalizedSpecNode | null } {
  const elements = spec.elements
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const build = (id: string, path: string): NormalizedSpecNode | null => {
    if (visited.has(id) || visiting.has(id)) {
      const code = visiting.has(id) ? 'flat_circular_reference' : 'flat_duplicate_reference'
      const issue = issues.find((it) => it.code === code && it.path === path)
      return { component: DEGRADED_COMPONENT, props: { reason: issue ? describeIssue(issue, locale) : jrTr(locale, `Element ${id} is ${code === 'flat_circular_reference' ? 'circular' : 'duplicated'}`, `元素 ${id} ${code === 'flat_circular_reference' ? '存在循环引用' : '被重复引用'}`), issues: issue ? [issue] : [] }, children: [] }
    }
    const elem = Object.prototype.hasOwnProperty.call(elements, id) ? asRecord(elements[id]) : null
    const component = elem ? readComponentName(elem) : ''
    if (!elem || !component) return null
    visiting.add(id)
    const ownErrors = errorsUnder(issues, path).own
    if (ownErrors.length > 0) {
      visiting.delete(id)
      return { component: DEGRADED_COMPONENT, props: { reason: describeIssue(ownErrors[0]!, locale), issues: ownErrors }, children: [] }
    }
    const children: NormalizedSpecNode[] = []
    const rawChildren = elem['children']
    const childIds = Array.isArray(rawChildren) ? rawChildren : rawChildren !== undefined ? [rawChildren] : []
    childIds.forEach((childId, i) => {
      if (typeof childId !== 'string') return
      const childPath = `${path}/children/${i}`
      const childErrors = errorsUnder(issues, childPath).own
      if (childErrors.length > 0) {
        children.push({ component: DEGRADED_COMPONENT, props: { reason: describeIssue(childErrors[0]!, locale), issues: childErrors }, children: [] })
        return
      }
      const built = build(childId, childPath)
      if (built) children.push(built)
    })
    visiting.delete(id)
    visited.add(id)
    return { component, props: { ...(asRecord(elem['props']) ?? {}) }, children }
  }
  return { root: build(spec.root, '') }
}

const hasBindingExpr = (v: unknown): v is string =>
  typeof v === 'string' && (v.trim().startsWith('/$') || v.includes('{$'))

const isComputedLikeObject = (v: unknown): boolean => {
  const rec = asRecord(v)
  return rec !== null && ('$ref' in rec || 'op' in rec || 'where' in rec || ('value' in rec && 'default' in rec))
}

export function resolveKeyValueItems(items: unknown, evaluate: (expr: unknown) => unknown): Array<{ label: string; value: string }> {
  if (!Array.isArray(items)) return []
  const out: Array<{ label: string; value: string }> = []
  for (const raw of items) {
    const item = asRecord(raw)
    if (!item) continue
    const labelRaw = item['label']
    const labelEval = hasBindingExpr(labelRaw) || isComputedLikeObject(labelRaw) ? evaluate(labelRaw) : labelRaw
    const labelStr = typeof labelEval === 'string' && labelEval !== '' ? labelEval : typeof labelEval === 'number' || typeof labelEval === 'boolean' ? String(labelEval) : undefined
    const keyRaw = item['key']
    const valueRaw = item['value']
    const keyStr = typeof keyRaw === 'string' ? keyRaw : ''
    if ('value' in item && valueRaw !== undefined) {
      const resolved = hasBindingExpr(valueRaw) || isComputedLikeObject(valueRaw) ? evaluate(valueRaw) : valueRaw
      out.push({ label: labelStr ?? keyStr, value: formatSpecText(resolved) })
    } else if (hasBindingExpr(keyRaw)) {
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
