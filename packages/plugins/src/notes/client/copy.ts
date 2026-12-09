/**
 * Bilingual (`en` + `zh-CN`) display copy for `builtin:notes` (`NotesLibraryScreen` & editor).
 * Zero Emoji; pure `.ts` module (Fast Refresh friendly).
 */
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { formatShortcutDisplay, resolveLocalizedText } from '@helmx/ui'

export const NOTES_COPY = {
  screenTitle: { en: 'Notes Library', 'zh-CN': '笔记库' },
  refresh: { en: 'Refresh', 'zh-CN': '刷新' },
  openAssistant: { en: 'Assistant', 'zh-CN': '笔记助手' },
  openAssistantTitle: { en: 'Open Notes Assistant', 'zh-CN': '唤出笔记助手' },
  askAi: { en: 'Ask AI', 'zh-CN': '问 AI' },
  askAiTitle: { en: 'Ask Notes Assistant about this note (A)', 'zh-CN': '携带这篇笔记唤出笔记助手 (A)' },
  allNotes: { en: 'All Notes', 'zh-CN': '全部笔记' },
  showNotesList: { en: 'Notes list', 'zh-CN': '返回笔记列表' },
  sectionFolders: { en: 'Folders', 'zh-CN': '目录' },
  toggleSidebar: { en: 'Toggle folders', 'zh-CN': '切换目录导航' },
  scopeBreadcrumbLabel: { en: 'Current folder scope', 'zh-CN': '当前目录范围' },
  noteParentFolderLabel: { en: 'Note folder', 'zh-CN': '所属目录' },
  searchPlaceholder: { en: 'Filter this vault...', 'zh-CN': '筛选当前笔记库...' },
  loadingIndex: { en: 'Loading Notes Library...', 'zh-CN': '正在加载笔记库...' },
  loadingNote: { en: 'Loading note...', 'zh-CN': '正在读取笔记...' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  closeTab: { en: 'Close tab', 'zh-CN': '关闭标签' },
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
  defaultNewNoteTitle: { en: 'Untitled', 'zh-CN': '未命名' },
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
  checkingAttachments: { en: 'Checking attachment references...', 'zh-CN': '正在检查附件引用...' },
  checkingAttachmentsFailed: {
    en: 'Could not verify attachment references; attachments will stay on disk.',
    'zh-CN': '未能检查附件引用情况，本次将保留磁盘附件。',
  },
  deleteOrphanScanIncomplete: {
    en: 'Vault scan was incomplete; attachments will remain on disk to avoid accidental deletion.',
    'zh-CN': '笔记库引用扫描未完整完成，为避免误删，本次将保留磁盘附件。',
  },
  noteActions: { en: 'Note actions', 'zh-CN': '笔记操作' },
  copyContent: { en: 'Copy full note', 'zh-CN': '复制全文' },
  contentCopied: { en: 'Copied note content', 'zh-CN': '已复制全文' },
  copyContentFailed: { en: 'Failed to copy note content', 'zh-CN': '复制全文失败' },
  copyRawMarkdown: { en: 'Copy raw source', 'zh-CN': '复制原始源码' },
  rawMarkdownCopied: { en: 'Copied raw Markdown source', 'zh-CN': '已复制原始源码' },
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
  vaultAutoCommitLabel: { en: 'Auto-commit', 'zh-CN': '自动提交' },
  vaultAutoCommitHint: {
    en: 'Requires this folder to be its own Git repository',
    'zh-CN': '需要该文件夹是独立 Git 仓库',
  },
  versionHistory: { en: 'Version History', 'zh-CN': '历史版本' },
  rewriteSelection: { en: 'AI Rewrite', 'zh-CN': 'AI 改写' },
  rewriteSelectionTitle: {
    en: 'Rewrite selected text with AI (Cmd/Ctrl+Shift+R)',
    'zh-CN': 'AI 改写所选段落 (Cmd/Ctrl+Shift+R)',
  },
  newFolder: { en: 'New folder', 'zh-CN': '新建目录' },
  newSubfolder: { en: 'New subfolder', 'zh-CN': '新建子目录' },
  newNoteInFolder: { en: 'New note here', 'zh-CN': '在此新建笔记' },
  renameFolder: { en: 'Rename / Move', 'zh-CN': '重命名 / 移动' },
  deleteFolder: { en: 'Delete folder', 'zh-CN': '删除目录' },
  renameNote: { en: 'Rename', 'zh-CN': '重命名' },
  moveNote: { en: 'Move to...', 'zh-CN': '移动到…' },
  createFolderTitle: { en: 'New Folder', 'zh-CN': '新建目录' },
  renameFolderTitle: { en: 'Rename or Move Folder', 'zh-CN': '重命名或移动目录' },
  renameNoteTitle: { en: 'Rename Note', 'zh-CN': '重命名笔记' },
  moveNoteTitle: { en: 'Move Note to Folder', 'zh-CN': '移动笔记到目录' },
  folderPathLabel: { en: 'Folder path', 'zh-CN': '目录路径' },
  folderNameLabel: { en: 'Folder name', 'zh-CN': '目录名称' },
  folderPathPlaceholder: { en: 'e.g. projects/alpha', 'zh-CN': '例如 projects/alpha' },
  folderNamePlaceholder: { en: 'Folder name', 'zh-CN': '输入目录名' },
  vaultRootFolder: { en: 'Vault root (/)', 'zh-CN': '笔记库根目录 (/)' },
  searchFoldersPlaceholder: { en: 'Search folders...', 'zh-CN': '搜索目录…' },
  noMatchingFolders: { en: 'No matching folders', 'zh-CN': '没有匹配的目录' },
  currentFolderBadge: { en: 'Current', 'zh-CN': '当前' },
  create: { en: 'Create', 'zh-CN': '创建' },
  move: { en: 'Move', 'zh-CN': '移动' },
  confirmRename: { en: 'Save', 'zh-CN': '保存' },
  folderIllegalCharsError: {
    en: 'Folder name cannot contain \\ : * ? " < > |',
    'zh-CN': '目录名不能包含 \\ : * ? " < > | 等非法字符',
  },
  folderReservedDotError: {
    en: 'Folder segments cannot be empty or start with a dot (.)',
    'zh-CN': '目录段不能为空，且不能以点号（.）开头',
  },
  folderReservedNameError: {
    en: 'This folder name is reserved (e.g. assets, node_modules)',
    'zh-CN': '该目录名为系统保留目录（如 assets、node_modules）',
  },
  folderTooLongError: {
    en: 'Folder path is too long',
    'zh-CN': '目录路径过长',
  },
  folderDescendantCycleError: {
    en: 'Cannot move a folder into its own subfolder',
    'zh-CN': '不能将目录移动到其自身的子目录中',
  },
  folderAlreadyExistsError: {
    en: 'A folder or file already exists at that path',
    'zh-CN': '目标路径已存在同名目录或文件',
  },
  confirmDeleteFolderTitle: { en: 'Delete folder?', 'zh-CN': '确认删除目录？' },
  deleteFolderOrphanAssetsLabel: {
    en: 'Also delete orphan attachments referenced only by notes in this folder',
    'zh-CN': '同时清理仅被此目录内笔记引用的关联附件',
  },
} as const satisfies Record<string, LocalizedText>

export const NOTES_EDITOR_COPY = {
  titleLabel: { en: 'Title', 'zh-CN': '标题' },
  titlePlaceholder: { en: 'Note title...', 'zh-CN': '输入笔记标题...' },
  titleIllegalCharsError: {
    en: 'Title cannot contain \\ / : * ? " < > |',
    'zh-CN': '标题不能包含 \\ / : * ? " < > | 等文件名非法字符',
  },
  titleReservedDotError: {
    en: 'Title cannot start with a dot (.)',
    'zh-CN': '标题不能以点号（.）开头',
  },
  titleTooLongError: {
    en: 'Title is too long for a filename (max 180 characters)',
    'zh-CN': '标题过长（文件名最多 180 个字符）',
  },
  titleAlreadyExistsError: {
    en: 'A note with this title already exists in this folder',
    'zh-CN': '当前目录已存在同名笔记',
  },
  tagsGroupLabel: { en: 'Note tags', 'zh-CN': '笔记标签' },
  addTag: { en: 'Add tag', 'zh-CN': '添加标签' },
  addTagPlaceholder: { en: 'Add tag...', 'zh-CN': '输入标签后回车...' },
  uploadingAttachment: { en: 'Uploading attachment...', 'zh-CN': '正在上传附件...' },
  rawRecordHeading: { en: 'Original record', 'zh-CN': '原始记录' },
  rawRecordReadOnly: { en: 'Read-only · preserved on save', 'zh-CN': '只读 · 保存时原样保留' },
} as const satisfies Record<string, LocalizedText>

const loc = (locale: HelmxLocale, en: string, zh: string): string =>
  resolveLocalizedText({ en, 'zh-CN': zh }, locale)
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const notesRemoteNodeOfflineHint = (nodeId: string, locale: HelmxLocale): string =>
  loc(
    locale,
    `Node "${nodeId}" is currently offline. Notes in this vault will resume automatically as soon as the node reconnects.`,
    `节点「${nodeId}」当前处于离线状态。节点重新上线后，该笔记库将自动恢复访问。`,
  )

export const notesSourceConversationLabel = (conversationId: number, locale: HelmxLocale): string =>
  loc(locale, `From conversation #${conversationId}`, `来自对话 #${conversationId}`)

export const notesHistoryRestoredNotice = (shortRev: string, locale: HelmxLocale): string =>
  loc(locale, `Restored note to revision ${shortRev}`, `已将笔记恢复至版本 ${shortRev}`)

export const notesGitInitializedNotice = (locale: HelmxLocale): string =>
  loc(locale, 'Initialized local Git repository for this vault', '已为当前笔记库初始化本地 Git 仓库')

export const notesVaultLinkedNotice = (label: string, locale: HelmxLocale): string =>
  loc(locale, `Linked vault "${label}"`, `已关联笔记本「${label}」`)

export const notesVaultRenamedNotice = (label: string, locale: HelmxLocale): string =>
  loc(locale, `Renamed vault to "${label}"`, `已将笔记本重命名为「${label}」`)

export const notesVaultAutoCommitNotice = (label: string, enabled: boolean, locale: HelmxLocale): string =>
  enabled
    ? loc(locale, `Enabled auto-commit for "${label}"`, `已为「${label}」开启自动提交`)
    : loc(locale, `Disabled auto-commit for "${label}"`, `已为「${label}」关闭自动提交`)

export const notesVaultUnlinkedNotice = (label: string, locale: HelmxLocale): string =>
  loc(
    locale,
    `Unlinked vault "${label}" (files on disk were kept intact)`,
    `已取消关联「${label}」（磁盘文件已完整保留）`,
  )

export const notesVaultUnlinkConfirmBody = (label: string, vaultPath: string, locale: HelmxLocale): string =>
  loc(
    locale,
    `Remove "${label}" (${vaultPath}) from the Notes Library? Your files on disk will NOT be deleted.`,
    `确认从笔记库移除「${label}」（${vaultPath}）的关联？磁盘上的所有文件都不会被删除。`,
  )

export const notesConfirmDeleteBody = (title: string, notePath: string, locale: HelmxLocale): string =>
  loc(
    locale,
    `Permanently delete "${title}" (${notePath}) from disk? This cannot be undone.`,
    `确认永久删除「${title}」（${notePath}）？此操作不可撤销。`,
  )

export const notesSavedNotice = (title: string, locale: HelmxLocale, prunedAssetCount = 0): string =>
  prunedAssetCount > 0
    ? loc(
        locale,
        `Saved "${title}" and removed ${prunedAssetCount} unused attachment(s)`,
        `已保存「${title}」，并清理 ${prunedAssetCount} 个未再使用的附件`,
      )
    : loc(locale, `Saved "${title}"`, `已保存「${title}」`)

export const notesDeletedNotice = (title: string, locale: HelmxLocale, deletedAssetCount = 0): string =>
  deletedAssetCount > 0
    ? loc(
        locale,
        `Deleted "${title}" and ${deletedAssetCount} orphan attachment(s)`,
        `已删除「${title}」，并清理 ${deletedAssetCount} 个关联附件`,
      )
    : loc(locale, `Deleted "${title}"`, `已删除「${title}」`)

export const notesRemoveAttachmentAria = (name: string, locale: HelmxLocale): string =>
  loc(locale, `Remove attachment ${name}`, `移除附件 ${name}`)

export const notesRemoveTagAria = (tag: string, locale: HelmxLocale): string =>
  loc(locale, `Remove tag ${tag}`, `移除标签 ${tag}`)

export const notesDeleteOrphanCheckboxLabel = (count: number, locale: HelmxLocale): string =>
  loc(
    locale,
    `Also delete ${count} orphan attachment(s) referenced only by this note`,
    `同时删除仅由本篇引用的 ${count} 个附件`,
  )

export const notesDeleteSharedAssetsNotice = (count: number, locale: HelmxLocale): string =>
  loc(
    locale,
    `${count} other attachment(s) are still referenced elsewhere and will be kept on disk.`,
    `另有 ${count} 个附件正被其他笔记或未保存草稿引用，将自动保留。`,
  )

export const notesActionFailed = (err: unknown, locale: HelmxLocale): string =>
  loc(locale, `Notes action failed: ${errMsg(err)}`, `笔记操作失败：${errMsg(err)}`)

export const notesLoadMoreLabel = (remaining: number, locale: HelmxLocale): string =>
  loc(locale, `Show more (${remaining} remaining)`, `显示更多 (剩余 ${remaining} 条)`)

export const notesSearchAllMatchesLabel = (count: number, locale: HelmxLocale): string =>
  loc(
    locale,
    `View ${count} ${count === 1 ? 'match' : 'matches'} in All Notes`,
    `在全部笔记中查看 ${count} 条匹配`,
  )

export const notesToggleFolderLabel = (name: string, expanded: boolean, locale: HelmxLocale): string =>
  loc(locale, `${expanded ? 'Collapse' : 'Expand'} folder ${name}`, `${expanded ? '收起' : '展开'}目录 ${name}`)

export const notesOpenTabsCountLabel = (count: number, locale: HelmxLocale): string =>
  loc(locale, count === 1 ? '1 open tab' : `${count} open tabs`, `已打开 ${count} 个标签页`)

export const notesDiscardCloseTabsBody = (dirtyCount: number, locale: HelmxLocale): string =>
  dirtyCount > 1
    ? loc(
        locale,
        `${dirtyCount} tabs have unsaved edits. Closing them will discard those changes.`,
        `有 ${dirtyCount} 个标签页包含未保存的编辑内容，关闭将放弃这些修改。`,
      )
    : loc(
        locale,
        'This tab has unsaved edits. Closing it will discard those changes.',
        '该标签页有未保存的编辑内容，关闭将放弃这些修改。',
      )

export const notesAssetUploadFailed = (err: unknown, locale: HelmxLocale): string =>
  loc(locale, `Failed to upload attachment: ${errMsg(err)}`, `附件上传失败：${errMsg(err)}`)

export const notesAssetDownloadFailed = (err: unknown, locale: HelmxLocale): string =>
  loc(locale, `Failed to download attachment: ${errMsg(err)}`, `附件下载失败：${errMsg(err)}`)

export const notesPropertiesToggleLabel = (count: number, locale: HelmxLocale): string =>
  loc(locale, `Properties (${count})`, `属性 (${count})`)

export const notesNewNoteShortcutTitle = (locale: HelmxLocale): string =>
  loc(locale, 'New Note (N)', '新建笔记 (N)')

export const notesEditShortcutTitle = (locale: HelmxLocale): string =>
  loc(locale, 'Edit (E)', '编辑 (E)')

export const notesDoneShortcutTitle = (locale: HelmxLocale): string => {
  const shortcut = formatShortcutDisplay('Mod+Enter')
  return loc(locale, `Save and return to reading (Esc / ${shortcut})`, `保存并返回阅读模式 (Esc / ${shortcut})`)
}

export const notesFolderActionsAria = (name: string, locale: HelmxLocale): string =>
  loc(locale, `Folder actions for ${name}`, `目录「${name}」操作`)

export const notesNoteActionsAria = (title: string, locale: HelmxLocale): string =>
  loc(locale, `Note actions for ${title}`, `笔记「${title}」操作`)

export const notesFolderCreatedNotice = (folderPath: string, locale: HelmxLocale): string =>
  loc(locale, `Created folder "${folderPath}"`, `已创建目录「${folderPath}」`)

export const notesFolderRenamedNotice = (oldPath: string, newPath: string, locale: HelmxLocale): string =>
  loc(locale, `Renamed folder "${oldPath}" to "${newPath}"`, `已将目录「${oldPath}」重命名为「${newPath}」`)

export const notesFolderDeletedNotice = (
  folderPath: string,
  noteCount: number,
  locale: HelmxLocale,
  deletedAssetCount = 0,
): string => {
  if (noteCount === 0) return loc(locale, `Deleted folder "${folderPath}"`, `已删除目录「${folderPath}」`)
  return deletedAssetCount > 0
    ? loc(
        locale,
        `Deleted folder "${folderPath}" (${noteCount} note(s), ${deletedAssetCount} orphan attachment(s))`,
        `已删除目录「${folderPath}」（含 ${noteCount} 篇笔记、清理 ${deletedAssetCount} 个关联附件）`,
      )
    : loc(
        locale,
        `Deleted folder "${folderPath}" (${noteCount} note(s))`,
        `已删除目录「${folderPath}」（含 ${noteCount} 篇笔记）`,
      )
}

export const notesNoteMovedNotice = (title: string, destFolder: string, locale: HelmxLocale): string =>
  destFolder === ''
    ? loc(locale, `Moved "${title}" to vault root`, `已将「${title}」移至根目录`)
    : loc(locale, `Moved "${title}" to "${destFolder}"`, `已将「${title}」移至「${destFolder}」`)

export const notesNoteRenamedNotice = (title: string, locale: HelmxLocale): string =>
  loc(locale, `Renamed note to "${title}"`, `已将笔记重命名为「${title}」`)

export const notesConfirmDeleteFolderBody = (
  folderPath: string,
  noteCount: number,
  otherFileCount: number,
  locale: HelmxLocale,
): string => {
  if (noteCount > 0 && otherFileCount > 0) {
    return loc(
      locale,
      `Permanently delete folder "${folderPath}", its ${noteCount} note(s), and ${otherFileCount} other file(s)? This cannot be undone.`,
      `确认永久删除目录「${folderPath}」、其中的 ${noteCount} 篇笔记以及 ${otherFileCount} 个其他文件？此操作不可撤销。`,
    )
  }
  if (noteCount > 0) {
    return loc(
      locale,
      `Permanently delete folder "${folderPath}" and all ${noteCount} note(s) inside (plus any other files in this folder)? This cannot be undone.`,
      `确认永久删除目录「${folderPath}」及其中的 ${noteCount} 篇笔记（以及该目录下的其他文件）？此操作不可撤销。`,
    )
  }
  if (otherFileCount > 0) {
    return loc(
      locale,
      `Folder "${folderPath}" contains ${otherFileCount} non-note file(s) on disk. Permanently delete this folder and all its contents? This cannot be undone.`,
      `目录「${folderPath}」在磁盘上包含 ${otherFileCount} 个非笔记文件。确认永久删除该目录及其全部内容？此操作不可撤销。`,
    )
  }
  return loc(
    locale,
    `Permanently delete folder "${folderPath}" and all its contents? This cannot be undone.`,
    `确认永久删除目录「${folderPath}」及其全部内容？此操作不可撤销。`,
  )
}

export const notesFolderRenameDirtyBlockedError = (locale: HelmxLocale): string =>
  loc(
    locale,
    'Could not save unsaved edits inside this folder before renaming. Resolve save conflicts first.',
    '重命名前无法保存该目录内未保存的编辑内容，请先处理保存冲突。',
  )
