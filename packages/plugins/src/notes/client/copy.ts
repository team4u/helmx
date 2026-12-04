/**
 * Bilingual (`en` + `zh-CN`) display copy for `builtin:notes` (`NotesLibraryScreen`).
 * Zero Emoji; pure `.ts` module (Fast Refresh friendly).
 */
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/ui'
import { formatModEnterShortcut, formatModSaveShortcut } from './shortcuts.ts'

export const NOTES_COPY = {
  screenTitle: { en: 'Notes Library', 'zh-CN': '笔记库' },
  refresh: { en: 'Refresh', 'zh-CN': '刷新' },
  openAssistant: { en: 'Assistant', 'zh-CN': '笔记助手' },
  openAssistantTitle: { en: 'Open Notes Assistant', 'zh-CN': '唤出笔记助手' },
  askAi: { en: 'Ask AI', 'zh-CN': '问 AI' },
  askAiTitle: { en: 'Ask Notes Assistant about this note', 'zh-CN': '携带这篇笔记唤出笔记助手' },
  allNotes: { en: 'All Notes', 'zh-CN': '全部笔记' },
  sectionFolders: { en: 'Folders', 'zh-CN': '目录' },
  toggleSidebar: { en: 'Toggle folders', 'zh-CN': '切换目录导航' },
  scopeBreadcrumbLabel: { en: 'Current folder scope', 'zh-CN': '当前目录范围' },
  noteParentFolderLabel: { en: 'Note folder', 'zh-CN': '所属目录' },
  searchPlaceholder: { en: 'Filter this vault...', 'zh-CN': '筛选当前笔记库...' },
  loadingIndex: { en: 'Loading Notes Library...', 'zh-CN': '正在加载笔记库...' },
  loadingNote: { en: 'Loading note...', 'zh-CN': '正在读取笔记...' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  allTags: { en: 'All', 'zh-CN': '全部' },
  tagFilterLabel: { en: 'Filter notes by tag', 'zh-CN': '按标签筛选笔记' },
  tagFilterButton: { en: 'Tags', 'zh-CN': '标签' },
  tagSearchPlaceholder: { en: 'Filter tags...', 'zh-CN': '筛选标签...' },
  clearTagFilter: { en: 'Clear tag filter', 'zh-CN': '清除标签筛选' },
  noMatchingTags: { en: 'No matching tags', 'zh-CN': '没有匹配的标签' },
  emptyVaultTitle: { en: 'No notes yet', 'zh-CN': '还没有笔记' },
  emptyVaultHint: {
    en: 'Open Notes Assistant to jot down thoughts, clippings, or documents into your Vault.',
    'zh-CN': '点击右上角「笔记助手」随手记录想法、剪藏或整理文档，内容会自动保存在本地 Vault。',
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
  newNote: { en: 'New Note', 'zh-CN': '新建笔记' },
  done: { en: 'Done', 'zh-CN': '完成' },
  autoSaveSaving: { en: 'Saving...', 'zh-CN': '保存中…' },
  autoSaveSaved: { en: 'Saved', 'zh-CN': '已自动保存' },
  autoSavePending: { en: 'Unsaved', 'zh-CN': '待保存…' },
  autoSaveFailed: { en: 'Save failed', 'zh-CN': '保存失败' },
  autoSaveConflict: { en: 'Conflict', 'zh-CN': '磁盘已更新' },
  retrySave: { en: 'Retry save', 'zh-CN': '重试保存' },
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
  tabStripLabel: { en: 'Open note tabs', 'zh-CN': '已打开笔记标签页' },
  tabClose: { en: 'Close', 'zh-CN': '关闭' },
  tabCloseOthers: { en: 'Close Others', 'zh-CN': '关闭其他标签页' },
  tabCloseToRight: { en: 'Close Tabs to the Right', 'zh-CN': '关闭右侧标签页' },
  tabCloseAll: { en: 'Close All', 'zh-CN': '关闭全部标签页' },
  tabKeepOpen: { en: 'Keep Open', 'zh-CN': '固定标签页' },
  tabAllTabs: { en: 'All open tabs', 'zh-CN': '全部已打开标签页' },
  tabActions: { en: 'Tab actions', 'zh-CN': '标签页操作' },
  attachmentsHeading: { en: 'Attachments', 'zh-CN': '附件' },
  downloadAttachment: { en: 'Download', 'zh-CN': '下载' },
  removeAttachment: { en: 'Remove', 'zh-CN': '移除' },
  checkingAttachments: {
    en: 'Checking attachment references...',
    'zh-CN': '正在检查附件引用...',
  },
  checkingAttachmentsFailed: {
    en: 'Could not verify attachment references; attachments will stay on disk.',
    'zh-CN': '未能检查附件引用情况，本次将保留磁盘附件。',
  },
  deleteOrphanScanIncomplete: {
    en: 'Vault scan was incomplete; attachments will remain on disk to avoid accidental deletion.',
    'zh-CN': '笔记库引用扫描未完整完成，为避免误删，本次将保留磁盘附件。',
  },
  noteActions: { en: 'Note actions', 'zh-CN': '笔记操作' },
  copyPath: { en: 'Copy path', 'zh-CN': '复制路径' },
  pathCopied: { en: 'Copied path', 'zh-CN': '已复制路径' },
  copyPathFailed: { en: 'Failed to copy path', 'zh-CN': '复制路径失败' },
  reloadNote: { en: 'Reload from disk', 'zh-CN': '重新加载' },
  defaultVaultLabel: { en: 'Default Vault', 'zh-CN': '默认笔记库' },
  vaultSwitcherLabel: { en: 'Switch vault', 'zh-CN': '切换笔记库' },
  vaultSwitcherHeading: { en: 'Vaults', 'zh-CN': '笔记库' },
  linkLocalFolder: { en: 'Link folder...', 'zh-CN': '关联文件夹…' },
  manageVaults: { en: 'Manage vaults...', 'zh-CN': '管理笔记本…' },
  linkVaultDrawerTitle: { en: 'Link Folder', 'zh-CN': '关联文件夹' },
  linkVaultNodeLabel: { en: 'Compute Node', 'zh-CN': '所在节点' },
  linkVaultNodeLocal: { en: 'Local', 'zh-CN': '本机 (local)' },
  linkVaultNodeOfflineTag: { en: 'Offline', 'zh-CN': '离线' },
  linkVaultPathLabel: { en: 'Folder Path', 'zh-CN': '文件夹路径' },
  linkVaultPathPlaceholder: { en: '/path/to/your/notes', 'zh-CN': '/path/to/your/notes' },
  linkVaultPathHint: {
    en: 'Existing Markdown files on local or remote nodes are mounted in place with full read/write support. No subdirectories or git repositories are auto-created.',
    'zh-CN': '原位挂载本地或远端节点文件夹并支持完整读写编辑，不会自动创建子目录或初始化 Git 仓库。',
  },
  linkVaultNameLabel: { en: 'Display Name (optional)', 'zh-CN': '显示名称（可选）' },
  linkVaultNamePlaceholder: { en: 'Defaults to folder name', 'zh-CN': '留空默认使用文件夹名称' },
  linkVaultSubmit: { en: 'Link Folder', 'zh-CN': '关联文件夹' },
  manageVaultsDrawerTitle: { en: 'Manage Vaults', 'zh-CN': '管理笔记本' },
  manageVaultsAddButton: { en: 'Link Folder', 'zh-CN': '关联文件夹' },
  vaultBadgeDefault: { en: 'Default', 'zh-CN': '默认' },
  vaultBadgeMissing: { en: 'Folder missing', 'zh-CN': '目录不存在' },
  vaultBadgeOffline: { en: 'Offline', 'zh-CN': '离线' },
  remoteNodeOfflineTitle: { en: 'Remote node is offline', 'zh-CN': '远端节点已离线' },
  vaultRenameAction: { en: 'Rename', 'zh-CN': '重命名' },
  vaultUnlinkAction: { en: 'Unlink', 'zh-CN': '取消关联' },
  vaultUnlinkConfirmTitle: { en: 'Unlink vault?', 'zh-CN': '确认取消关联笔记本？' },
  vaultUnlinkConfirmButton: { en: 'Unlink', 'zh-CN': '取消关联' },
  vaultRenamePlaceholder: { en: 'Vault display name', 'zh-CN': '输入笔记本名称' },
  vaultOpenAction: { en: 'Open', 'zh-CN': '切换至此' },
  versionHistory: { en: 'Version History', 'zh-CN': '历史版本' },
  organizeInbox: { en: 'Organize Inbox', 'zh-CN': '整理收件箱' },
  organizeInboxTitle: { en: 'Review AI organizer proposals for inbox notes', 'zh-CN': '生成并审查收件箱整理建议' },
  quoteCopied: { en: 'Copied quote', 'zh-CN': '已复制引用' },
  copyQuoteFailed: { en: 'Failed to copy quote', 'zh-CN': '复制引用失败' },
  rewriteSelection: { en: 'AI Rewrite', 'zh-CN': 'AI 改写' },
  rewriteSelectionTitle: { en: 'Rewrite selected text with AI (Cmd/Ctrl+Shift+R)', 'zh-CN': 'AI 改写所选段落 (Cmd/Ctrl+Shift+R)' },
} as const satisfies Record<string, LocalizedText>

export function notesRemoteNodeOfflineHint(nodeId: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Node "${nodeId}" is currently offline. Notes in this vault will resume automatically as soon as the node reconnects.`,
      'zh-CN': `节点「${nodeId}」当前处于离线状态。节点重新上线后，该笔记库将自动恢复访问。`,
    },
    locale,
  )
}

export function notesSourceConversationLabel(conversationId: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `From conversation #${conversationId}`,
      'zh-CN': `来自对话 #${conversationId}`,
    },
    locale,
  )
}

export function notesHistoryRestoredNotice(shortRev: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Restored note to revision ${shortRev}`,
      'zh-CN': `已将笔记恢复至版本 ${shortRev}`,
    },
    locale,
  )
}

export function notesGitInitializedNotice(locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: 'Initialized local Git repository for this vault',
      'zh-CN': '已为当前笔记库初始化本地 Git 仓库',
    },
    locale,
  )
}

export function notesVaultLinkedNotice(label: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Linked vault "${label}"`,
      'zh-CN': `已关联笔记本「${label}」`,
    },
    locale,
  )
}

export function notesVaultRenamedNotice(label: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Renamed vault to "${label}"`,
      'zh-CN': `已将笔记本重命名为「${label}」`,
    },
    locale,
  )
}

export function notesVaultUnlinkedNotice(label: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Unlinked vault "${label}" (files on disk were kept intact)`,
      'zh-CN': `已取消关联「${label}」（磁盘文件已完整保留）`,
    },
    locale,
  )
}

export function notesVaultUnlinkConfirmBody(
  label: string,
  vaultPath: string,
  locale: HelmxLocale,
): string {
  return resolveLocalizedText(
    {
      en: `Remove "${label}" (${vaultPath}) from the Notes Library? Your files on disk will NOT be deleted.`,
      'zh-CN': `确认从笔记库移除「${label}」（${vaultPath}）的关联？磁盘上的所有文件都不会被删除。`,
    },
    locale,
  )
}

export function notesConfirmDeleteBody(title: string, notePath: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Permanently delete "${title}" (${notePath}) from disk? This cannot be undone.`,
      'zh-CN': `确认永久删除「${title}」（${notePath}）？此操作不可撤销。`,
    },
    locale,
  )
}

export function notesSavedNotice(title: string, locale: HelmxLocale, prunedAssetCount = 0): string {
  if (prunedAssetCount > 0) {
    return resolveLocalizedText(
      {
        en: `Saved "${title}" and removed ${prunedAssetCount} unused attachment(s)`,
        'zh-CN': `已保存「${title}」，并清理 ${prunedAssetCount} 个未再使用的附件`,
      },
      locale,
    )
  }
  return resolveLocalizedText(
    {
      en: `Saved "${title}"`,
      'zh-CN': `已保存「${title}」`,
    },
    locale,
  )
}

export function notesDeletedNotice(title: string, locale: HelmxLocale, deletedAssetCount = 0): string {
  if (deletedAssetCount > 0) {
    return resolveLocalizedText(
      {
        en: `Deleted "${title}" and ${deletedAssetCount} orphan attachment(s)`,
        'zh-CN': `已删除「${title}」，并清理 ${deletedAssetCount} 个关联附件`,
      },
      locale,
    )
  }
  return resolveLocalizedText(
    {
      en: `Deleted "${title}"`,
      'zh-CN': `已删除「${title}」`,
    },
    locale,
  )
}

export function notesRemoveAttachmentAria(name: string, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Remove attachment ${name}`,
      'zh-CN': `移除附件 ${name}`,
    },
    locale,
  )
}

export function notesDeleteOrphanCheckboxLabel(count: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Also delete ${count} orphan attachment(s) referenced only by this note`,
      'zh-CN': `同时删除仅由本篇引用的 ${count} 个附件`,
    },
    locale,
  )
}

export function notesDeleteSharedAssetsNotice(count: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `${count} other attachment(s) are still referenced elsewhere and will be kept on disk.`,
      'zh-CN': `另有 ${count} 个附件正被其他笔记或未保存草稿引用，将自动保留。`,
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

export function notesOpenTabsCountLabel(count: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: count === 1 ? '1 open tab' : `${count} open tabs`,
      'zh-CN': `已打开 ${count} 个标签页`,
    },
    locale,
  )
}

export function notesDiscardCloseTabsBody(dirtyCount: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en:
        dirtyCount > 1
          ? `${dirtyCount} tabs have unsaved edits. Closing them will discard those changes.`
          : 'This tab has unsaved edits. Closing it will discard those changes.',
      'zh-CN':
        dirtyCount > 1
          ? `有 ${dirtyCount} 个标签页包含未保存的编辑内容，关闭将放弃这些修改。`
          : '该标签页有未保存的编辑内容，关闭将放弃这些修改。',
    },
    locale,
  )
}

export function notesAssetUploadFailed(err: unknown, locale: HelmxLocale): string {
  const detail = err instanceof Error ? err.message : String(err)
  return resolveLocalizedText(
    {
      en: `Failed to upload attachment: ${detail}`,
      'zh-CN': `附件上传失败：${detail}`,
    },
    locale,
  )
}

export function notesAssetDownloadFailed(err: unknown, locale: HelmxLocale): string {
  const detail = err instanceof Error ? err.message : String(err)
  return resolveLocalizedText(
    {
      en: `Failed to download attachment: ${detail}`,
      'zh-CN': `附件下载失败：${detail}`,
    },
    locale,
  )
}

export function notesPropertiesToggleLabel(count: number, locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: `Properties (${count})`,
      'zh-CN': `属性 (${count})`,
    },
    locale,
  )
}

export function notesNewNoteShortcutTitle(locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: 'New Note (N)',
      'zh-CN': '新建笔记 (N)',
    },
    locale,
  )
}

export function notesEditShortcutTitle(locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: 'Edit (E)',
      'zh-CN': '编辑 (E)',
    },
    locale,
  )
}

export function notesAskAiShortcutTitle(locale: HelmxLocale): string {
  return resolveLocalizedText(
    {
      en: 'Ask Notes Assistant about this note (A)',
      'zh-CN': '携带这篇笔记唤出笔记助手 (A)',
    },
    locale,
  )
}

export function notesDoneShortcutTitle(locale: HelmxLocale): string {
  const shortcut = formatModEnterShortcut()
  return resolveLocalizedText(
    {
      en: `Save and return to reading (${shortcut})`,
      'zh-CN': `保存并返回阅读模式 (${shortcut})`,
    },
    locale,
  )
}

export function notesSaveShortcutTitle(locale: HelmxLocale): string {
  const shortcut = formatModSaveShortcut()
  return resolveLocalizedText(
    {
      en: `Save (${shortcut})`,
      'zh-CN': `保存 (${shortcut})`,
    },
    locale,
  )
}
