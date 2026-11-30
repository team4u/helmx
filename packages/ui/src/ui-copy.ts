import type { LocalizedText } from '@helmx/protocol/browser'

/** Minimal default copy shared by standalone `@helmx/ui` primitives. */
export const uiCopy = {
  copy: { en: 'Copy', 'zh-CN': '复制' },
  copyOptions: { en: 'Copy options', 'zh-CN': '复制选项' },
  copied: { en: 'Copied', 'zh-CN': '已复制' },
  copyFailed: { en: 'Copy failed', 'zh-CN': '复制失败' },
  copyFailureHint: {
    en: 'Copy failed (environment restriction; select and copy manually)',
    'zh-CN': '复制失败（环境限制，请选中文字手动复制）',
  },
  loading: { en: 'Loading…', 'zh-CN': '加载中…' },
  noData: { en: 'No data', 'zh-CN': '暂无数据' },
  close: { en: 'Close', 'zh-CN': '关闭' },
  confirm: { en: 'Confirm', 'zh-CN': '确定' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  select: { en: 'Select…', 'zh-CN': '请选择…' },
  searchOptions: { en: 'Search options', 'zh-CN': '搜索选项' },
  searchPlaceholder: { en: 'Search options…', 'zh-CN': '搜索选项…' },
  noMatchingOptions: { en: 'No matching options', 'zh-CN': '无匹配选项' },
  selectAll: { en: 'Select all', 'zh-CN': '全选' },
  clear: { en: 'Clear', 'zh-CN': '清空' },
  view: { en: 'View', 'zh-CN': '视图' },
  renderAgain: { en: 'Render again', 'zh-CN': '重新渲染' },
  unknownRenderError: { en: 'Unexpected render error', 'zh-CN': '发生未知渲染错误' },
  zoomIn: { en: 'Zoom in', 'zh-CN': '放大' },
  zoomOut: { en: 'Zoom out', 'zh-CN': '缩小' },
  resetZoom: { en: 'Reset zoom', 'zh-CN': '重置缩放' },
} as const satisfies Record<string, LocalizedText>
