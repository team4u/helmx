/**
 * Shared Web UI component copy (split controls, dialogs, generic UI slots)
 * plus lib-level display fallbacks. Owner: the lib-ui partition.
 *
 * Note: `@helmx/ui` primitive defaults (CopyButton / Select / DataTable / ViewBoundary)
 * are localized inside `@helmx/ui` via `UiLocaleProvider` — never
 * duplicate those default strings here; only web-owned overrides belong.
 */
import type { MessageTable } from '../messages.js'

export const uiMessages = {
  // Right stage width expansion controls (`SplitControls`).
  'ui.split.maximizeRight': { en: 'Expand right panel', 'zh-CN': '最大化右侧面板' },
  'ui.split.restoreRight': { en: 'Restore split view', 'zh-CN': '还原分栏宽度' },
  'ui.split.restoreRightTitle': { en: 'Restore split view (Esc)', 'zh-CN': '还原分栏宽度 (Esc)' },

  // PluginUiView load/render states (thrown loader errors stay English execution copy).
  'ui.pluginUi.loading': { en: 'Loading plugin component {pluginId}...', 'zh-CN': '正在加载插件组件 {pluginId}...' },
  'ui.pluginUi.loadFailedTitle': { en: 'Failed to load plugin component ({pluginId})', 'zh-CN': '插件组件加载失败（{pluginId}）' },
  'ui.pluginUi.retry': { en: 'Retry loading', 'zh-CN': '重试加载' },
  'ui.pluginUi.boundaryLabel': { en: 'Plugin component', 'zh-CN': '插件组件' },
  'ui.pluginUi.missingClient': {
    en: 'This extension point of plugin {pluginId} declares no client component reference.',
    'zh-CN': '插件 {pluginId} 的该扩展点未声明 client 组件引用。',
  },

  // Resource edit drawer chrome (`ResourceEditorFooter` / `ResourceEditorDialogs`); entity-specific
  // delete / save labels and delete confirmation bodies stay with each center's domain table.
  'ui.editor.saving': { en: 'Saving…', 'zh-CN': '保存中…' },
  'ui.editor.deleting': { en: 'Deleting…', 'zh-CN': '删除中…' },
  'ui.editor.deleteConfirm.confirm': { en: 'Confirm deletion', 'zh-CN': '确认删除' },
  'ui.editor.discardConfirm.title': { en: 'Discard unsaved changes', 'zh-CN': '放弃未保存的修改' },
  'ui.editor.discardConfirm.body': {
    en: 'The form has unsaved changes that will be lost on close. Discard them and close?',
    'zh-CN': '当前表单有尚未保存的修改，关闭后将丢失这些改动。确定要放弃修改并关闭吗？',
  },
  'ui.editor.discardConfirm.confirm': { en: 'Discard changes', 'zh-CN': '放弃修改' },
  'ui.editor.discardConfirm.cancel': { en: 'Keep editing', 'zh-CN': '继续编辑' },

  // Appearance & preferences (`AppearanceMenuButton` / `AppearancePreferencesPanel`).
  'ui.appearance.label': { en: 'Preferences', 'zh-CN': '偏好设置' },
  'ui.appearance.title': { en: 'Preferences', 'zh-CN': '偏好设置' },
  'ui.appearance.reset': { en: 'Reset appearance', 'zh-CN': '重置外观' },
  'ui.appearance.themeLabel': { en: 'Theme', 'zh-CN': '主题配色' },
  'ui.appearance.theme.system': { en: 'Auto', 'zh-CN': '跟随系统' },
  'ui.appearance.theme.light': { en: 'Light', 'zh-CN': '浅色' },
  'ui.appearance.theme.dark': { en: 'Dark', 'zh-CN': '深色' },
  'ui.appearance.densityLabel': { en: 'Density', 'zh-CN': '界面密度' },
  'ui.appearance.density.comfortable': { en: 'Comfortable', 'zh-CN': '舒适' },
  'ui.appearance.density.standard': { en: 'Standard', 'zh-CN': '标准' },
  'ui.appearance.density.compact': { en: 'Compact', 'zh-CN': '紧凑' },
  'ui.appearance.fontSizeLabel': { en: 'Reading text size', 'zh-CN': '正文字号' },
  'ui.appearance.fontSize.sm': { en: 'Small', 'zh-CN': '小' },
  'ui.appearance.fontSize.md': { en: 'Default', 'zh-CN': '标准' },
  'ui.appearance.fontSize.lg': { en: 'Large', 'zh-CN': '大' },
  'ui.appearance.notificationsLabel': { en: 'Background notifications', 'zh-CN': '后台通知' },
  'ui.appearance.notificationsHintOn': {
    en: 'Alerts when a task finishes or needs attention while this page is in the background.',
    'zh-CN': '页面在后台时，任务完成或等待处理将发送系统通知。',
  },
  'ui.appearance.notificationsHintOff': {
    en: 'Get browser alerts when tasks finish or need attention in the background.',
    'zh-CN': '开启后，任务在后台完成或需要确认时发送浏览器通知。',
  },
  'ui.appearance.notificationsHintDenied': {
    en: 'Browser permission not granted. Allow notifications in site settings and re-enable.',
    'zh-CN': '浏览器通知权限未授予，请在站点设置中允许通知后重新开启。',
  },
  'ui.appearance.notificationsHintUnsupported': {
    en: 'Browser notifications are not supported in this environment.',
    'zh-CN': '当前浏览器环境不支持系统通知。',
  },
  'ui.appearance.summary': {
    en: '{density} · {fontSize} text',
    'zh-CN': '{density} · {fontSize}字号',
  },
} satisfies MessageTable
