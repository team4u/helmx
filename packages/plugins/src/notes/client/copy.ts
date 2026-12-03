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
  allNotes: { en: 'All Notes', 'zh-CN': '全部笔记' },
  sectionFolders: { en: 'Folders', 'zh-CN': '目录' },
  toggleSidebar: { en: 'Toggle folders', 'zh-CN': '切换目录导航' },
  scopeBreadcrumbLabel: { en: 'Current folder scope', 'zh-CN': '当前目录范围' },
  noteParentFolderLabel: { en: 'Note folder', 'zh-CN': '所属目录' },
  searchPlaceholder: { en: 'Filter notes, tags, or paths...', 'zh-CN': '搜索标题、标签或路径...' },
  loadingIndex: { en: 'Loading Notes Library...', 'zh-CN': '正在加载笔记库...' },
  loadingNote: { en: 'Loading note...', 'zh-CN': '正在读取笔记...' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  allTags: { en: 'All', 'zh-CN': '全部' },
  tagFilterLabel: { en: 'Filter notes by tag', 'zh-CN': '按标签筛选笔记' },
  emptyVaultTitle: { en: 'No notes yet', 'zh-CN': '还没有笔记' },
  emptyVaultHint: {
    en: 'Open Notes Assistant to jot down thoughts, clippings, or documents into your Vault.',
    'zh-CN': '点击右上角「唤出笔记助手」随手记录想法、剪藏或整理文档，内容会自动保存在本地 Vault。',
  },
  emptyFilterTitle: { en: 'No matching notes', 'zh-CN': '没有匹配的笔记' },
  emptyFilterHint: {
    en: 'Try clearing the search query or switching filters.',
    'zh-CN': '尝试清空搜索词或切换筛选条件。',
  },
  emptyFolderSearchTitle: { en: 'No matches in this folder', 'zh-CN': '当前目录没有匹配结果' },
  emptyFolderSearchHint: {
    en: 'Other folders in your Vault have matching notes.',
    'zh-CN': '其他目录中存在符合当前搜索条件的笔记。',
  },
  emptyFolderTitle: { en: 'No notes in this folder', 'zh-CN': '当前目录暂无笔记' },
  emptyFolderHint: {
    en: 'Return to All Notes to browse the rest of your Vault.',
    'zh-CN': '返回「全部笔记」可继续浏览 Vault 中的其他内容。',
  },
  resetFilters: { en: 'Reset filters', 'zh-CN': '重置筛选' },
  edit: { en: 'Edit', 'zh-CN': '编辑' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  save: { en: 'Save', 'zh-CN': '保存' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  rawRecordHeading: { en: 'Original record', 'zh-CN': '原始记录' },
  unsavedChanges: { en: 'Unsaved changes', 'zh-CN': '有未保存修改' },
  updatedAtLabel: { en: 'Updated', 'zh-CN': '更新于' },
  capturedAtLabel: { en: 'Captured', 'zh-CN': '记录于' },
  saveConflictTitle: { en: 'Modified on disk', 'zh-CN': '文件已在磁盘上更新' },
  saveConflictBody: {
    en: 'This note changed since you opened it. Reload the latest version from disk before applying your edits.',
    'zh-CN': '打开后该笔记已在磁盘上发生变更。请先重新加载最新版本，再合并保存你的修改。',
  },
  reloadFromDisk: { en: 'Reload latest', 'zh-CN': '重新加载' },
  confirmDeleteTitle: { en: 'Delete note?', 'zh-CN': '确认删除笔记？' },
  discardChangesTitle: { en: 'Discard unsaved changes?', 'zh-CN': '放弃未保存修改？' },
  discardChangesBody: {
    en: 'You have unsaved edits in this note. Leaving now will discard them.',
    'zh-CN': '当前笔记有未保存的编辑内容，继续离开将放弃这些修改。',
  },
  discardChangesConfirm: { en: 'Discard changes', 'zh-CN': '放弃修改' },
  keepEditing: { en: 'Keep editing', 'zh-CN': '继续编辑' },
  shortcutSaveHint: { en: 'to save', 'zh-CN': '保存' },
  masterLabel: { en: 'Notes navigation', 'zh-CN': '笔记导航' },
  detailLabel: { en: 'Notes workspace', 'zh-CN': '笔记主舞台' },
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

export function notesLoadMoreLabel(remaining: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Show more (${remaining} remaining)`,
      'zh-CN': `显示更多 (剩余 ${remaining} 条)`,
    },
    locale,
  )
}

export function notesSearchAllMatchesLabel(count: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `View ${count} ${count === 1 ? 'match' : 'matches'} in All Notes`,
      'zh-CN': `在全部笔记中查看 ${count} 条匹配`,
    },
    locale,
  )
}

export function notesToggleFolderLabel(name: string, expanded: boolean, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `${expanded ? 'Collapse' : 'Expand'} folder ${name}`,
      'zh-CN': `${expanded ? '收起' : '展开'}目录 ${name}`,
    },
    locale,
  )
}
