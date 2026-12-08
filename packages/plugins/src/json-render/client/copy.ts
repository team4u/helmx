/**
 * Display copy for the builtin:json-render client (pure copy table + parameterized builders, Fast Refresh friendly).
 * Only plugin chrome lives here; model-declared spec strings pass through verbatim.
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

const tr = (locale: HelmxLocale, en: string, zhCN: string): string => resolveLocalizedText({ en, 'zh-CN': zhCN }, locale)

// Card chrome (index.tsx)
export const JSON_RENDER_VIEW_LABEL: LocalizedText = { en: 'JSON card', 'zh-CN': 'JSON 卡片' }
export const JSON_RENDER_INVALID_SPEC_TITLE: LocalizedText = { en: 'Invalid UI declaration', 'zh-CN': '界面声明无效' }
export const JSON_RENDER_UNKNOWN_REASON: LocalizedText = { en: 'unknown reason', 'zh-CN': '未知原因' }
export const JSON_RENDER_PREVIEW_READONLY_NOTIFY: LocalizedText = {
  en: 'Preview only: interactive actions are disabled while editing.',
  'zh-CN': '仅预览模式：编辑文档期间已禁用真实动作提交。',
}

export const jsonRenderInvalidActionNotify = (message: string, locale: HelmxLocale): string =>
  tr(locale, `Invalid declarative action: ${message}`, `声明式动作无效：${message}`)
export const jsonRenderActionSubmittedNotify = (actionId: string, locale: HelmxLocale): string =>
  tr(locale, `Action request submitted: ${actionId}`, `动作请求已提交：${actionId}`)
export const jsonRenderSentCommandNotify = (text: string, locale: HelmxLocale): string =>
  tr(locale, `Card command sent: ${text}`, `已发送卡片指令：${text}`)
export const jsonRenderSentToNotify = (conversationId: number, locale: HelmxLocale): string =>
  tr(locale, `Sent to conversation #${conversationId}`, `已发送到会话 #${conversationId}`)
export const jsonRenderActionFailedNotify = (actionId: string, error: string, locale: HelmxLocale): string =>
  tr(locale, `Action ${actionId} failed: ${error}`, `动作 ${actionId} 执行失败：${error}`)
export const jsonRenderSendFailedNotify = (conversationId: number, error: string, locale: HelmxLocale): string =>
  tr(locale, `Failed to send to conversation #${conversationId}: ${error}`, `发送到会话 #${conversationId} 失败：${error}`)
export const jsonRenderOpenFailedNotify = (error: string, locale: HelmxLocale): string =>
  tr(locale, `Failed to open target: ${error}`, `打开目标失败：${error}`)

// Degraded-spec reasons (spec-normalize.ts)
export const jsonRenderSpecNotObject = (locale: HelmxLocale): string =>
  tr(locale, 'Spec is empty or not an object; cannot render', 'Spec 为空或不是对象，无法渲染')
export const jsonRenderElementReused = (id: string, locale: HelmxLocale): string =>
  tr(locale, `Element ${id} is referenced more than once (not allowed outside a DAG)`, `元素 ${id} 被重复引用（DAG 之外不允许）`)
export const jsonRenderElementCycle = (id: string, locale: HelmxLocale): string =>
  tr(locale, `Element ${id} has a circular reference`, `元素 ${id} 存在循环引用`)
export const jsonRenderFlatRootMissing = (rootId: string, locale: HelmxLocale): string =>
  tr(locale, `Flat spec root element '${rootId}' is missing or invalid`, `扁平 Spec 的根元素 '${rootId}' 缺失或非法`)
export const jsonRenderMissingComponentField = (locale: HelmxLocale): string =>
  tr(
    locale,
    'Spec is missing the component/type field (neither the tree shorthand nor the flat form)',
    'Spec 缺少 component/type 字段（既非树状简写也非扁平形态）',
  )
export const jsonRenderRootNormalizeFailed = (locale: HelmxLocale): string =>
  tr(locale, 'Failed to normalize the spec root node', 'Spec 根节点归一化失败')
export const jsonRenderMaxDepthExceeded = (maxDepth: number, locale: HelmxLocale): string =>
  tr(locale, `Spec exceeds the maximum nesting depth (${maxDepth})`, `Spec 超过最大嵌套深度上限（${maxDepth}）`)
export const jsonRenderMaxNodesExceeded = (maxNodes: number, locale: HelmxLocale): string =>
  tr(locale, `Spec exceeds the maximum node count (${maxNodes})`, `Spec 超过最大节点数上限（${maxNodes}）`)

// Declarative-action validation messages (spec-action.ts)
export const jsonRenderActionNotObject = (locale: HelmxLocale): string =>
  tr(locale, 'action is not an object', 'action 不是对象')
export const jsonRenderActionMissingActionId = (locale: HelmxLocale): string =>
  tr(locale, 'helmx:action is missing actionId', 'helmx:action 缺少 actionId')
export const jsonRenderOpenTargetEmpty = (locale: HelmxLocale): string =>
  tr(locale, 'helmx:open target evaluated to an empty value', 'helmx:open 求值后 target 为空')
export const jsonRenderSendNoTargetNoDefault = (locale: HelmxLocale): string =>
  tr(
    locale,
    'helmx:send has no target and the current view has no default conversation; specify conversation:<id> explicitly',
    'helmx:send 缺少 target 且当前视图无默认会话：请显式指定 conversation:<id>',
  )
export const jsonRenderSendTargetEvaluatedInvalid = (value: string, locale: HelmxLocale): string =>
  tr(
    locale,
    `helmx:send target is invalid after evaluation (${value}, usually a missing template path); expected conversation:<id> or a positive integer`,
    `helmx:send target 求值后无效（${value}，通常为模板路径缺失）：应为 conversation:<id> 或正整数`,
  )
export const jsonRenderSendTargetInvalid = (locale: HelmxLocale): string =>
  tr(
    locale,
    'helmx:send target is invalid; expected conversation:<id>, a positive integer, or an explicit current',
    'helmx:send target 无效：应为 conversation:<id>、正整数或显式 current',
  )
export const jsonRenderSendTextEmpty = (locale: HelmxLocale): string =>
  tr(locale, 'helmx:send text evaluated to an empty value', 'helmx:send 求值后 text 为空')
export const jsonRenderSendWhenBusyInvalid = (raw: string, locale: HelmxLocale): string =>
  tr(
    locale,
    `helmx:send whenBusy is invalid: ${raw} (expected steer | followUp | reject)`,
    `helmx:send whenBusy 无效：${raw}（应为 steer | followUp | reject）`,
  )
export const jsonRenderUnknownActionType = (type: string, locale: HelmxLocale): string =>
  tr(locale, `Unknown action type: ${type}`, `未知的动作类型: ${type}`)

// Primitive chrome (fallback labels only)
export const JSON_RENDER_TABLE_ACTIONS_HEADER: LocalizedText = { en: 'Actions', 'zh-CN': '操作' }
export const JSON_RENDER_TABLE_EMPTY: LocalizedText = { en: 'No data', 'zh-CN': '暂无数据' }
export const JSON_RENDER_ACTION_LABEL_FALLBACK: LocalizedText = { en: 'Action', 'zh-CN': '操作' }
export const JSON_RENDER_BUTTON_LABEL_FALLBACK: LocalizedText = { en: 'Button', 'zh-CN': '按钮' }
export const JSON_RENDER_INPUT_SUBMIT: LocalizedText = { en: 'Submit', 'zh-CN': '提交' }
export const JSON_RENDER_INPUT_SUBMITTING: LocalizedText = { en: 'Submitting', 'zh-CN': '提交中' }
export const JSON_RENDER_INPUT_SUBMITTED: LocalizedText = { en: 'Submitted', 'zh-CN': '已提交' }
export const JSON_RENDER_SECRET_TAG: LocalizedText = { en: ' (secret)', 'zh-CN': '（机密）' }
export const JSON_RENDER_SUBMITTING_HINT: LocalizedText = { en: 'Submitting…', 'zh-CN': '正在提交...' }
export const JSON_RENDER_SLOT_MISSING_NAME: LocalizedText = {
  en: 'Slot primitive is missing the name prop',
  'zh-CN': 'Slot 原语缺少 name 属性',
}
export const JSON_RENDER_SLOT_NO_HOST: LocalizedText = {
  en: 'Slot primitive is only available inside plugin views (chat code blocks have no plugin host)',
  'zh-CN': 'Slot 原语仅在插件视图内可用（聊天代码块无插件宿主）',
}
export const JSON_RENDER_SCHEMA_FORM_ERROR_TITLE: LocalizedText = {
  en: 'Invalid SchemaForm declaration',
  'zh-CN': 'SchemaForm 声明无效',
}
export const JSON_RENDER_SCHEMA_FORM_INVALID_SCHEMA: LocalizedText = {
  en: 'SchemaForm requires a valid JSON Schema object with type: "object".',
  'zh-CN': 'SchemaForm 需要合法的 JSON Schema 对象（type 必须为 "object"）。',
}
export const JSON_RENDER_SCHEMA_FORM_NO_FIELDS: LocalizedText = {
  en: 'SchemaForm schema declares no supported fields in properties.',
  'zh-CN': 'SchemaForm 的 schema 未在 properties 中声明任何受支持字段。',
}

export const jsonRenderStepFallbackTitle = (index: number, locale: HelmxLocale): string =>
  tr(locale, `Step ${index}`, `步骤 ${index}`)
export const jsonRenderTabFallbackTitle = (index: number, locale: HelmxLocale): string =>
  tr(locale, `Tab ${index}`, `标签页 ${index}`)
export const jsonRenderUnknownComponent = (component: string, locale: HelmxLocale): string =>
  tr(locale, `Unregistered component: ${component}`, `未注册的组件: ${component}`)
