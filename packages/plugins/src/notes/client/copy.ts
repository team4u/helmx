/**
 * Bilingual (`en` + `zh-CN`) display copy for `builtin:notes` (`NotesLibraryScreen`).
 * Zero Emoji; pure `.ts` module (Fast Refresh friendly).
 */
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/ui'

export const NOTES_COPY = {
  screenTitle: { en: 'Notes Library', 'zh-CN': '笔记库' },
  refresh: { en: 'Refresh', 'zh-CN': '刷新' },
  openAssistant: { en: 'Open Notes Assistant', 'zh-CN': '唤出笔记助手' },
  tabCaptures: { en: 'Captures', 'zh-CN': '速记流' },
  tabDocs: { en: 'Documents', 'zh-CN': '文档库' },
  viewSwitchLabel: { en: 'Notes view', 'zh-CN': '笔记视图切换' },
  searchPlaceholder: { en: 'Filter notes, tags, or paths...', 'zh-CN': '搜索标题、标签或路径...' },
  loadingIndex: { en: 'Loading Notes Library...', 'zh-CN': '正在加载笔记库...' },
  loadingNote: { en: 'Loading note...', 'zh-CN': '正在读取笔记...' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  allTags: { en: 'All', 'zh-CN': '全部' },
  tagFilterLabel: { en: 'Filter captures by tag', 'zh-CN': '按标签筛选速记' },
  emptyCapturesTitle: { en: 'No quick captures yet', 'zh-CN': '还没有速记' },
  emptyCapturesHint: {
    en: 'Open Notes Assistant to jot down thoughts, clippings, or reminders into inbox/.',
    'zh-CN': '点击右上角「唤出笔记助手」随手记录想法或剪藏，内容会自动沉淀到 inbox/。',
  },
  emptyFilterTitle: { en: 'No matching notes', 'zh-CN': '没有匹配的笔记' },
  emptyFilterHint: {
    en: 'Try clearing the search query or tag filter.',
    'zh-CN': '尝试清空搜索词或切换标签筛选。',
  },
  resetFilters: { en: 'Reset filters', 'zh-CN': '重置筛选' },
  emptyDocsTitle: { en: 'No documents yet', 'zh-CN': '文档库为空' },
  emptyDocsHint: {
    en: 'Organize captures into topics/ or projects/ with Notes Assistant.',
    'zh-CN': '可让笔记助手将速记整理归档到 topics/ 或 projects/ 目录。',
  },
  selectNoteTitle: { en: 'Select a note to read', 'zh-CN': '选择一篇笔记阅读' },
  selectNoteHint: {
    en: 'Choose any document from the folder tree or recent list on the left.',
    'zh-CN': '从左侧目录树或最近修改列表中点击任意笔记即可阅读或编辑。',
  },
  sectionRecent: { en: 'Recent', 'zh-CN': '最近修改' },
  sectionFolders: { en: 'Folders', 'zh-CN': '目录' },
  backToList: { en: 'Notes', 'zh-CN': '返回列表' },
  edit: { en: 'Edit', 'zh-CN': '编辑' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  save: { en: 'Save', 'zh-CN': '保存' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  close: { en: 'Close', 'zh-CN': '关闭' },
  rawRecordHeading: { en: 'Original record', 'zh-CN': '原始记录' },
  unsavedChanges: { en: 'Unsaved changes', 'zh-CN': '有未保存修改' },
  saveConflictTitle: { en: 'Modified on disk', 'zh-CN': '文件已在磁盘上更新' },
  saveConflictBody: {
    en: 'This note changed since you opened it. Reload the latest version from disk before applying your edits.',
    'zh-CN': '打开后该笔记已在磁盘上发生变更。请先重新加载最新版本，再合并保存你的修改。',
  },
  reloadFromDisk: { en: 'Reload latest', 'zh-CN': '重新加载' },
  confirmDeleteTitle: { en: 'Delete note?', 'zh-CN': '确认删除笔记？' },
  shortcutSaveHint: { en: 'to save', 'zh-CN': '保存' },
  masterLabel: { en: 'Notes navigation', 'zh-CN': '笔记导航' },
  detailLabel: { en: 'Note reader and editor', 'zh-CN': '笔记阅读与编辑区' },
  editorLabel: { en: 'Markdown note editor', 'zh-CN': 'Markdown 笔记编辑器' },
  emptyBody: { en: 'This note has no body content yet.', 'zh-CN': '这篇笔记暂无正文内容。' },
} as const satisfies Record<string, LocalizedText>

export function notesConfirmDeleteBody(title: string, notePath: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Permanently delete "${title}" (${notePath}) from disk? This cannot be undone.`,
      'zh-CN': `确认永久删除「${title}」（${notePath}）？此操作不可撤销。`,
    },
    locale,
  )
}

export function notesSavedNotice(title: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Saved "${title}"`,
      'zh-CN': `已保存「${title}」`,
    },
    locale,
  )
}

export function notesDeletedNotice(title: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Deleted "${title}"`,
      'zh-CN': `已删除「${title}」`,
    },
    locale,
  )
}

export function notesActionFailed(err: unknown, locale: HelmxLocale): string {
  const detail = err instanceof Error ? err.message : String(err)
  return resolveLocalizedText(
    {
      en: `Notes action failed: ${detail}`,
      'zh-CN': `笔记操作失败：${detail}`,
    },
    locale,
  )
}
