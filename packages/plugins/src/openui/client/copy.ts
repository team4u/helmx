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
  // Charts
  truncatedRows: { en: 'Showing the first {shown} of {total} rows (limit {max})', 'zh-CN': '仅显示前 {shown} 行，共 {total} 行（上限 {max}）' },
  truncatedSeries: { en: 'Showing the first {shown} of {total} series (limit {max})', 'zh-CN': '仅显示前 {shown} 个系列，共 {total} 个（上限 {max}）' },
  truncatedCells: { en: 'Showing the first {shown} of {total} cells (limit {max})', 'zh-CN': '仅显示前 {shown} 个单元，共 {total} 个（上限 {max}）' },
  emptyValues: { en: '{count} empty value(s) not drawn', 'zh-CN': '{count} 个空值未绘制' },
  duplicateCells: { en: '{count} duplicate cell(s) collapsed to the last value', 'zh-CN': '{count} 个重复单元已按最后一个值合并' },
  invalidData: { en: 'Chart data must be an array of objects', 'zh-CN': '图表 data 必须是对象数组' },
  invalidField: { en: 'Chart field "{field}" is required', 'zh-CN': '图表字段 "{field}" 必填' },
  invalidSeries: { en: 'Chart requires at least one series with a field', 'zh-CN': '图表至少需要一个带 field 的系列' },
  invalidTone: { en: 'tone must be one of auto|accent|ok|warn|err (got "{tone}")', 'zh-CN': 'tone 必须是 auto|accent|ok|warn|err 之一（当前为 "{tone}"）' },
  negativeIgnored: { en: '{count} negative value(s) are not representable in this chart and were skipped', 'zh-CN': '{count} 个负值无法在此图表中表达，已跳过' },
  clamped: { en: 'Value clamped to the 0..{max} range', 'zh-CN': '数值已钳制到 0..{max} 范围' },
  legendToggle: { en: 'Toggle series visibility', 'zh-CN': '切换系列显隐' },
  seriesHidden: { en: '{label} hidden', 'zh-CN': '{label} 已隐藏' },
  selectHint: { en: 'Press Enter to select', 'zh-CN': '按 Enter 选择' },
  selected: { en: 'Selected', 'zh-CN': '已选择' },
  dataTable: { en: 'Chart data table', 'zh-CN': '图表数据表' },
  compareLine: { en: 'Baseline', 'zh-CN': '基线' },
  baselineLabel: { en: 'baseline {value}', 'zh-CN': '基线 {value}' },
  trendUp: { en: 'up', 'zh-CN': '上升' },
  trendDown: { en: 'down', 'zh-CN': '下降' },
  trendFlat: { en: 'flat', 'zh-CN': '持平' },
  vsBaseline: { en: 'vs baseline {value}', 'zh-CN': '相对基线 {value}' },
} as const satisfies Record<string, LocalizedText>

export function cardCopy(key: keyof typeof CARD_COPY, locale: HelmxLocale, values?: Record<string, string | number>): string {
  const text = resolveLocalizedText(CARD_COPY[key], locale)
  return values ? cardFormat(text, values) : text
}
/** Fill `{name}` placeholders in a localized template with the given values. */
export const cardFormat = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (full, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : full))
export const stepFallbackTitle = (index: number, locale: HelmxLocale): string => cardTr(locale, `Step ${index}`, `步骤 ${index}`)
