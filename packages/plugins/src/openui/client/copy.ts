/** Display copy for builtin:openui client (plugin chrome only; spec strings pass through verbatim). */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const cardTr = (locale: HelmxLocale, en: string, zhCN: string): string =>
  resolveLocalizedText({ en, 'zh-CN': zhCN }, locale)

export const CARD_COPY = {
  viewLabel: { en: 'Interactive card', 'zh-CN': '交互卡片' },
  previewReadonly: { en: 'Preview only: interactive actions are disabled while editing.', 'zh-CN': '仅预览模式：编辑文档期间已禁用真实动作提交。' },
  tableEmpty: { en: 'No data', 'zh-CN': '暂无数据' },
  actionFallback: { en: 'Action', 'zh-CN': '操作' },
  buttonFallback: { en: 'Button', 'zh-CN': '按钮' },
  inputSubmit: { en: 'Submit', 'zh-CN': '提交' },
  inputSubmitting: { en: 'Submitting', 'zh-CN': '提交中' },
  inputSubmitted: { en: 'Submitted', 'zh-CN': '已提交' },
  secretTag: { en: ' (secret)', 'zh-CN': '（机密）' },
  submittingHint: { en: 'Submitting…', 'zh-CN': '正在提交...' },
  schemaFormErrorTitle: { en: 'Invalid SchemaForm declaration', 'zh-CN': 'SchemaForm 声明无效' },
  schemaFormInvalid: { en: 'SchemaForm requires a valid JSON Schema object with type: "object".', 'zh-CN': 'SchemaForm 需要合法的 JSON Schema 对象（type 必须为 "object"）。' },
  schemaFormInvalidSeed: { en: 'The initial values do not match the form fields or exceed the row limit.', 'zh-CN': '初始值与表单字段不匹配，或超出行数限制。' },
  schemaFormUnsupported: { en: 'SchemaForm exceeds the supported nesting or field count, or declares a secret field.', 'zh-CN': 'SchemaForm 超出嵌套或字段数量限制，或声明了机密字段。' },
  schemaFormNoFields: { en: 'SchemaForm schema declares no supported fields in properties.', 'zh-CN': 'SchemaForm 的 schema 未在 properties 中声明任何受支持字段。' },
  // Interactive controls: bind / numeric / confirm / diagnostics
  bindInvalid: { en: 'Invalid bind key', 'zh-CN': 'bind 键无效' },
  unsupportedInputType: { en: 'Unsupported input type', 'zh-CN': '输入类型不受支持' },
  numberRequired: { en: 'Enter a number', 'zh-CN': '请输入数字' },
  numberNaN: { en: 'Not a valid number', 'zh-CN': '不是有效数字' },
  numberInteger: { en: 'Must be an integer', 'zh-CN': '必须为整数' },
  numberMin: { en: 'Must be at least {min}{unit}', 'zh-CN': '不能小于 {min}{unit}' },
  numberMax: { en: 'Must be at most {max}{unit}', 'zh-CN': '不能大于 {max}{unit}' },
  numberStep: { en: 'Must be a multiple of {step}{unit}', 'zh-CN': '必须是 {step}{unit} 的整数倍' },
  confirmTitle: { en: 'Confirm this action', 'zh-CN': '确认执行此操作' },
  confirmOk: { en: 'Confirm', 'zh-CN': '确认' },
  confirmCancel: { en: 'Cancel', 'zh-CN': '取消' },
  actionFailedRetry: { en: 'Failed. Retry', 'zh-CN': '失败，重试' },
  checkboxApply: { en: 'Apply', 'zh-CN': '应用' },
  checkboxApplied: { en: 'Applied', 'zh-CN': '已应用' },
  secretValuePlaceholder: { en: 'Hidden', 'zh-CN': '已隐藏' },
} as const satisfies Record<string, LocalizedText>

export const cardCopy = (key: keyof typeof CARD_COPY, locale: HelmxLocale): string => resolveLocalizedText(CARD_COPY[key], locale)
/** Fill `{name}` placeholders in a localized template with the given values. */
export const cardFormat = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (full, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : full))
export const stepFallbackTitle = (index: number, locale: HelmxLocale): string => cardTr(locale, `Step ${index}`, `步骤 ${index}`)
