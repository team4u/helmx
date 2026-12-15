/** Display copy for builtin:json-render client (plugin chrome only; spec strings pass through verbatim). */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const jrTr = (locale: HelmxLocale, en: string, zhCN: string): string =>
  resolveLocalizedText({ en, 'zh-CN': zhCN }, locale)

export const JR_COPY = {
  viewLabel: { en: 'JSON card', 'zh-CN': 'JSON 卡片' },
  invalidSpecTitle: { en: 'Invalid UI declaration', 'zh-CN': '界面声明无效' },
  unknownReason: { en: 'unknown reason', 'zh-CN': '未知原因' },
  previewReadonly: { en: 'Preview only: interactive actions are disabled while editing.', 'zh-CN': '仅预览模式：编辑文档期间已禁用真实动作提交。' },
  specNotObject: { en: 'Spec is empty or not an object; cannot render', 'zh-CN': 'Spec 为空或不是对象，无法渲染' },
  missingComponent: { en: 'Spec is missing the component/type field (neither the tree shorthand nor the flat form)', 'zh-CN': 'Spec 缺少 component/type 字段（既非树状简写也非扁平形态）' },
  rootNormalizeFailed: { en: 'Failed to normalize the spec root node', 'zh-CN': 'Spec 根节点归一化失败' },
  actionNotObject: { en: 'action is not an object', 'zh-CN': 'action 不是对象' },
  actionMissingId: { en: 'helmx:action is missing actionId', 'zh-CN': 'helmx:action 缺少 actionId' },
  openTargetEmpty: { en: 'helmx:open target evaluated to an empty value', 'zh-CN': 'helmx:open 求值后 target 为空' },
  sendNoTargetNoDefault: { en: 'helmx:send has no target and the current view has no default conversation; specify conversation:<id> explicitly', 'zh-CN': 'helmx:send 缺少 target 且当前视图无默认会话：请显式指定 conversation:<id>' },
  sendTargetInvalid: { en: 'helmx:send target is invalid; expected conversation:<id>, a positive integer, or an explicit current', 'zh-CN': 'helmx:send target 无效：应为 conversation:<id>、正整数或显式 current' },
  sendTextEmpty: { en: 'helmx:send text evaluated to an empty value', 'zh-CN': 'helmx:send 求值后 text 为空' },
  tableActions: { en: 'Actions', 'zh-CN': '操作' },
  tableEmpty: { en: 'No data', 'zh-CN': '暂无数据' },
  actionFallback: { en: 'Action', 'zh-CN': '操作' },
  buttonFallback: { en: 'Button', 'zh-CN': '按钮' },
  inputSubmit: { en: 'Submit', 'zh-CN': '提交' },
  inputSubmitting: { en: 'Submitting', 'zh-CN': '提交中' },
  inputSubmitted: { en: 'Submitted', 'zh-CN': '已提交' },
  secretTag: { en: ' (secret)', 'zh-CN': '（机密）' },
  submittingHint: { en: 'Submitting…', 'zh-CN': '正在提交...' },
  slotMissingName: { en: 'Slot primitive is missing the name prop', 'zh-CN': 'Slot 原语缺少 name 属性' },
  slotNoHost: { en: 'Slot primitive is only available inside plugin views (chat code blocks have no plugin host)', 'zh-CN': 'Slot 原语仅在插件视图内可用（聊天代码块无插件宿主）' },
  schemaFormErrorTitle: { en: 'Invalid SchemaForm declaration', 'zh-CN': 'SchemaForm 声明无效' },
  schemaFormInvalid: { en: 'SchemaForm requires a valid JSON Schema object with type: "object".', 'zh-CN': 'SchemaForm 需要合法的 JSON Schema 对象（type 必须为 "object"）。' },
  schemaFormNoFields: { en: 'SchemaForm schema declares no supported fields in properties.', 'zh-CN': 'SchemaForm 的 schema 未在 properties 中声明任何受支持字段。' },
} as const satisfies Record<string, LocalizedText>

export const jrCopy = (key: keyof typeof JR_COPY, locale: HelmxLocale): string => resolveLocalizedText(JR_COPY[key], locale)
export const jsonRenderTabFallbackTitle = (index: number, locale: HelmxLocale): string => jrTr(locale, `Tab ${index}`, `标签页 ${index}`)
export const jsonRenderStepFallbackTitle = (index: number, locale: HelmxLocale): string => jrTr(locale, `Step ${index}`, `步骤 ${index}`)
export const jsonRenderUnknownComponent = (component: string, locale: HelmxLocale): string => jrTr(locale, `Unregistered component: ${component}`, `未注册的组件: ${component}`)
