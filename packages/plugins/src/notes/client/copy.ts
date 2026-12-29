/**
 * Bilingual (`en` + `zh-CN`) display copy for `builtin:notes` (`NotesLibraryScreen` & editor).
 */
import type { NoteTitleValidationError } from './note-title.ts'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/ui'

export const NOTES_COPY = {
  screenTitle: { en: 'Notes Library', 'zh-CN': '笔记库' },
  watchUnsupported: { en: 'Live sync is unavailable. Refresh the folder list or reload the note from disk.', 'zh-CN': '当前环境不支持自动同步。可手动刷新目录或重新加载正文。' },
  watchFailed: { en: 'Live sync interrupted. Retrying…', 'zh-CN': '自动同步中断，正在重连…' },
  saveCopy: { en: 'Save as new note', 'zh-CN': '另存为新笔记' },
  diskUnavailable: { en: 'Unable to read this note. It may have moved or been deleted. Save a copy or reload when the file is available.', 'zh-CN': '无法读取笔记，文件可能已移动或删除。可另存为新笔记，或在文件恢复后重新加载。' },
  refresh: { en: 'Refresh', 'zh-CN': '刷新' },
  openAssistant: { en: 'Assistant', 'zh-CN': '笔记助手' },
  openAssistantTitle: { en: 'Open Notes Assistant', 'zh-CN': '唤出笔记助手' },
  askAi: { en: 'Ask AI', 'zh-CN': '问 AI' },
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
  emptyVaultTitle: { en: 'No notes yet', 'zh-CN': '还没有笔记' },
  emptyVaultHint: { en: 'Open Notes Assistant to jot down thoughts, clippings, or documents into your Vault.', 'zh-CN': '点击右上角「笔记助手」随手记录想法、剪藏或整理文档，内容会自动保存在本地 Vault。' },
  emptyFilterTitle: { en: 'No matching notes', 'zh-CN': '没有匹配的笔记' },
  emptyFilterHint: { en: 'Try clearing the search query or switching filters.', 'zh-CN': '尝试清空搜索词或切换筛选条件。' },
  emptyFolderSearchTitle: { en: 'No matches in this folder', 'zh-CN': '当前目录没有匹配结果' },
  emptyFolderSearchHint: { en: 'Other folders in your Vault have matching notes.', 'zh-CN': '其他目录中存在符合当前搜索条件的笔记。' },
  emptyFolderTitle: { en: 'No notes in this folder', 'zh-CN': '当前目录暂无笔记' },
  emptyFolderHint: { en: 'Return to All Notes to browse the rest of your Vault.', 'zh-CN': '返回「全部笔记」可继续浏览 Vault 中的其他内容。' },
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
  overwriteSave: { en: 'Overwrite with my changes', 'zh-CN': '覆盖保存' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  save: { en: 'Save', 'zh-CN': '保存' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  updatedAtLabel: { en: 'Updated', 'zh-CN': '更新于' },
  saveConflictTitle: { en: 'Modified on disk', 'zh-CN': '文件已在磁盘上更新' },
  saveConflictBody: { en: 'The file changed after you started editing. Compare the versions to review the change before saving your draft, or reload the latest version.', 'zh-CN': '编辑期间文件发生了变化。你可以先对照两个版本再保存草稿，也可以重新加载最新版本。' },
  reloadFromDisk: { en: 'Reload latest', 'zh-CN': '重新加载' },
  discardReloadBody: { en: 'Reloading from disk will discard your unsaved edits in this note.', 'zh-CN': '重新加载磁盘最新版本将放弃当前笔记中未保存的修改。' },
  confirmDeleteTitle: { en: 'Delete note?', 'zh-CN': '确认删除笔记？' },
  discardCloseBody: { en: 'This note has unsaved changes. Discard them and close the tab?', 'zh-CN': '这篇笔记有未保存的更改。要放弃更改并关闭标签页吗？' },
  discardChangesTitle: { en: 'Discard unsaved changes?', 'zh-CN': '放弃未保存修改？' },
  discardChangesConfirm: { en: 'Discard changes', 'zh-CN': '放弃修改' },
  keepEditing: { en: 'Keep editing', 'zh-CN': '继续编辑' },
  masterLabel: { en: 'Notes navigation', 'zh-CN': '笔记导航' },
  emptyBody: { en: 'This note has no body content yet.', 'zh-CN': '这篇笔记暂无正文内容。' },
  attachmentsHeading: { en: 'Attachments', 'zh-CN': '附件' },
  downloadAttachment: { en: 'Download', 'zh-CN': '下载' },
  removeAttachment: { en: 'Remove', 'zh-CN': '移除' },
  checkingAttachments: { en: 'Checking attachment references...', 'zh-CN': '正在检查附件引用...' },
  checkingAttachmentsFailed: { en: 'Could not verify attachment references; attachments will stay on disk.', 'zh-CN': '未能检查附件引用情况，本次将保留磁盘附件。' },
  deleteOrphanScanIncomplete: { en: 'Vault scan was incomplete; attachments will remain on disk to avoid accidental deletion.', 'zh-CN': '笔记库引用扫描未完整完成，为避免误删，本次将保留磁盘附件。' },
  noteActions: { en: 'Note actions', 'zh-CN': '笔记操作' },
  findAndReplace: { en: 'Find & replace', 'zh-CN': '查找与替换' },
  closePreview: { en: 'Close preview', 'zh-CN': '关闭预览' },
  previewLink: { en: 'Note preview', 'zh-CN': '笔记预览' },
  openPreviewedNote: { en: 'Open note', 'zh-CN': '打开笔记' },
  invalidReference: { en: 'The note reference is invalid.', 'zh-CN': '这条笔记引用无效。' },
  noAnchor: { en: 'This position is no longer available in the note.', 'zh-CN': '笔记中的这个位置已不可用。' },
  expandSection: { en: 'Expand', 'zh-CN': '展开' },
  collapseSection: { en: 'Collapse', 'zh-CN': '折叠' },
  copySectionLink: { en: 'Copy section link', 'zh-CN': '复制章节链接' },
  copySectionLinkDone: { en: 'Section link copied', 'zh-CN': '已复制章节链接' },
  askSection: { en: 'Ask AI about this section', 'zh-CN': '就本节问 AI' },
  compareDraft: { en: 'Compare changes', 'zh-CN': '对照改动' },
  diskVersion: { en: 'On disk', 'zh-CN': '磁盘版本' },
  myDraft: { en: 'My draft', 'zh-CN': '我的草稿' },
  noBodyChanges: { en: 'No changes to the note body.', 'zh-CN': '笔记正文没有改动。' },
  externalChanges: { en: 'Changes since you opened this note', 'zh-CN': '打开笔记后发生的改动' },
  copyContent: { en: 'Copy full note', 'zh-CN': '复制全文' },
  contentCopied: { en: 'Copied note content', 'zh-CN': '已复制全文' },
  copyContentFailed: { en: 'Failed to copy note content', 'zh-CN': '复制全文失败' },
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
  linkVaultPathHint: { en: 'Read and edit Markdown files in place. No folders or Git repositories are created.', 'zh-CN': '直接读写原目录中的 Markdown 文件，不创建子目录或 Git 仓库。' },
  linkVaultNameLabel: { en: 'Display name', 'zh-CN': '显示名称' },
  vaultRenameConflict: { en: 'This vault changed or was unlinked. Reopen it to review.', 'zh-CN': '笔记库已更名或解除关联，请重新打开核对。' },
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
  newFolder: { en: 'New folder', 'zh-CN': '新建目录' },
  newSubfolder: { en: 'New subfolder', 'zh-CN': '新建子目录' },
  newNoteInFolder: { en: 'New note here', 'zh-CN': '在此新建笔记' },
  renameFolder: { en: 'Rename / Move', 'zh-CN': '重命名 / 移动' },
  deleteFolder: { en: 'Delete folder', 'zh-CN': '删除目录' },
  openInRightSplit: { en: 'Open in workbench', 'zh-CN': '在工作台打开' },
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
  folderIllegalCharsError: { en: 'Folder name cannot contain \\ : * ? " < > |', 'zh-CN': '目录名不能包含 \\ : * ? " < > | 等非法字符' },
  folderReservedDotError: { en: 'Folder segments cannot be empty or start with a dot (.)', 'zh-CN': '目录段不能为空，且不能以点号（.）开头' },
  folderReservedNameError: { en: 'This folder name is reserved (e.g. assets, node_modules)', 'zh-CN': '该目录名为系统保留目录（如 assets、node_modules）' },
  folderTooLongError: { en: 'Folder path is too long', 'zh-CN': '目录路径过长' },
  folderDescendantCycleError: { en: 'Cannot move a folder into its own subfolder', 'zh-CN': '不能将目录移动到其自身的子目录中' },
  folderAlreadyExistsError: { en: 'A folder or file already exists at that path', 'zh-CN': '目标路径已存在同名目录或文件' },
  confirmDeleteFolderTitle: { en: 'Delete folder?', 'zh-CN': '确认删除目录？' },
  deleteFolderOrphanAssetsLabel: { en: 'Also delete orphan attachments referenced only by notes in this folder', 'zh-CN': '同时清理仅被此目录内笔记引用的关联附件' },
} as const satisfies Record<string, LocalizedText>

export const NOTES_EDITOR_COPY = {
  insertNoteLink: { en: 'Insert note link', 'zh-CN': '插入笔记链接' },
  titleLabel: { en: 'Title', 'zh-CN': '标题' },
  titlePlaceholder: { en: 'Note title...', 'zh-CN': '输入笔记标题...' },
  bodyPlaceholder: { en: 'Start writing, or type / for tables, callouts, diagrams...', 'zh-CN': '输入正文，按 / 插入表格、提示框、图表或代码块...' },
  titleIllegalCharsError: { en: 'Title cannot contain \\ / : * ? " < > |', 'zh-CN': '标题不能包含 \\ / : * ? " < > | 等文件名非法字符' },
  titleReservedDotError: { en: 'Title cannot start with a dot (.)', 'zh-CN': '标题不能以点号（.）开头' },
  titleTooLongError: { en: 'Title is too long for a filename (max 180 characters)', 'zh-CN': '标题过长（文件名最多 180 个字符）' },
  titleAlreadyExistsError: { en: 'A note with this title already exists in this folder', 'zh-CN': '当前目录已存在同名笔记' },
  uploadingAttachment: { en: 'Uploading attachment...', 'zh-CN': '正在上传附件...' },
} as const satisfies Record<string, LocalizedText>

export const TITLE_ERR_COPY: Record<NoteTitleValidationError, LocalizedText> = {
  empty: NOTES_EDITOR_COPY.titlePlaceholder,
  illegal_chars: NOTES_EDITOR_COPY.titleIllegalCharsError,
  reserved_dot: NOTES_EDITOR_COPY.titleReservedDotError,
  too_long: NOTES_EDITOR_COPY.titleTooLongError,
}

const loc = (locale: HelmxLocale, en: string, zh: string): string => resolveLocalizedText({ en, 'zh-CN': zh }, locale)
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const notesRemoteNodeOfflineHint = (nodeId: string, locale: HelmxLocale): string =>
  loc(locale, `Node "${nodeId}" is currently offline. Notes in this vault will resume automatically as soon as the node reconnects.`, `节点「${nodeId}」当前处于离线状态。节点重新上线后，该笔记库将自动恢复访问。`)
export const notesHistoryRestoredNotice = (shortRev: string, locale: HelmxLocale): string =>
  loc(locale, `Restored note to revision ${shortRev}`, `已将笔记恢复至版本 ${shortRev}`)
export const notesGitInitializedNotice = (locale: HelmxLocale): string =>
  loc(locale, 'Initialized local Git repository for this vault', '已为当前笔记库初始化本地 Git 仓库')
export const notesVaultLinkedNotice = (label: string, locale: HelmxLocale): string =>
  loc(locale, `Linked vault "${label}"`, `已关联笔记本「${label}」`)
export const notesVaultActionFailed = (action: string, label: string, err: unknown, locale: HelmxLocale): string =>
  loc(locale, `${action} failed for vault "${label}": ${errMsg(err)}`, `笔记本「${label}」${action}失败：${errMsg(err)}`)
export const notesVaultRenamedNotice = (label: string, locale: HelmxLocale): string =>
  loc(locale, `Renamed vault to "${label}"`, `已将笔记本重命名为「${label}」`)
export const notesVaultUnlinkedNotice = (label: string, locale: HelmxLocale): string =>
  loc(locale, `Unlinked vault "${label}" (files on disk were kept intact)`, `已取消关联「${label}」（磁盘文件已完整保留）`)
export const notesVaultUnlinkConfirmBody = (label: string, vaultPath: string, locale: HelmxLocale): string =>
  loc(locale, `Remove "${label}" (${vaultPath}) from the Notes Library? Your files on disk will NOT be deleted.`, `确认从笔记库移除「${label}」（${vaultPath}）的关联？磁盘上的所有文件都不会被删除。`)
export const notesConfirmDeleteBody = (title: string, notePath: string, locale: HelmxLocale): string =>
  loc(locale, `Permanently delete "${title}" (${notePath}) from disk? This cannot be undone.`, `确认永久删除「${title}」（${notePath}）？此操作不可撤销。`)
export const notesSavedNotice = (title: string, locale: HelmxLocale, prunedAssetCount = 0): string =>
  prunedAssetCount > 0
    ? loc(locale, `Saved "${title}" and removed ${prunedAssetCount} unused attachment(s)`, `已保存「${title}」，并清理 ${prunedAssetCount} 个未再使用的附件`)
    : loc(locale, `Saved "${title}"`, `已保存「${title}」`)
export const notesDeletedNotice = (title: string, locale: HelmxLocale, deletedAssetCount = 0): string =>
  deletedAssetCount > 0
    ? loc(locale, `Deleted "${title}" and ${deletedAssetCount} orphan attachment(s)`, `已删除「${title}」，并清理 ${deletedAssetCount} 个关联附件`)
    : loc(locale, `Deleted "${title}"`, `已删除「${title}」`)
export const notesRemoveAttachmentAria = (name: string, locale: HelmxLocale): string =>
  loc(locale, `Remove attachment ${name}`, `移除附件 ${name}`)
export const notesDeleteOrphanCheckboxLabel = (count: number, locale: HelmxLocale): string =>
  loc(locale, `Also delete ${count} orphan attachment(s) referenced only by this note`, `同时删除仅由本篇引用的 ${count} 个附件`)
export const notesDeleteSharedAssetsNotice = (count: number, locale: HelmxLocale): string =>
  loc(locale, `${count} other attachment(s) are still referenced elsewhere and will be kept on disk.`, `另有 ${count} 个附件正被其他笔记或未保存草稿引用，将自动保留。`)
export const notesLinkOpenFailed = (path: string, err: unknown, locale: HelmxLocale): string => {
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'not_found' &&
      'details' in err && typeof err.details === 'object' && err.details !== null && 'path' in err.details) {
    return loc(locale, `File not found: ${path}`, `找不到文件：${path}`)
  }
  return loc(locale, `Cannot open ${path}: ${errMsg(err)}`, `无法打开 ${path}：${errMsg(err)}`)
}
export const notesActionFailed = (err: unknown, locale: HelmxLocale): string =>
  loc(locale, `Notes action failed: ${errMsg(err)}`, `笔记操作失败：${errMsg(err)}`)
export const notesLoadMoreLabel = (remaining: number, locale: HelmxLocale): string =>
  loc(locale, `Show more (${remaining} remaining)`, `显示更多 (剩余 ${remaining} 条)`)
export const notesSearchAllMatchesLabel = (count: number, locale: HelmxLocale): string =>
  loc(locale, `View ${count} ${count === 1 ? 'match' : 'matches'} in All Notes`, `在全部笔记中查看 ${count} 条匹配`)
export const notesToggleFolderLabel = (name: string, expanded: boolean, locale: HelmxLocale): string =>
  loc(locale, `${expanded ? 'Collapse' : 'Expand'} folder ${name}`, `${expanded ? '收起' : '展开'}目录 ${name}`)
export const notesAssetUploadFailed = (err: unknown, locale: HelmxLocale): string =>
  loc(locale, `Failed to upload attachment: ${errMsg(err)}`, `附件上传失败：${errMsg(err)}`)
export const notesAssetDownloadFailed = (err: unknown, locale: HelmxLocale): string =>
  loc(locale, `Failed to download attachment: ${errMsg(err)}`, `附件下载失败：${errMsg(err)}`)
export const notesNewNoteShortcutTitle = (locale: HelmxLocale): string => loc(locale, 'New Note (N)', '新建笔记 (N)')
export const notesEditShortcutTitle = (locale: HelmxLocale): string => loc(locale, 'Edit (E)', '编辑 (E)')
export const notesDoneShortcutTitle = (locale: HelmxLocale): string =>
  loc(locale, 'Save and return to reading (Esc)', '保存并返回阅读模式 (Esc)')
export const notesFolderActionsAria = (name: string, locale: HelmxLocale): string => loc(locale, `Folder actions for ${name}`, `目录「${name}」操作`)
export const notesNoteActionsAria = (title: string, locale: HelmxLocale): string => loc(locale, `Note actions for ${title}`, `笔记「${title}」操作`)
export const notesFolderCreatedNotice = (folderPath: string, locale: HelmxLocale): string => loc(locale, `Created folder "${folderPath}"`, `已创建目录「${folderPath}」`)
export const notesFolderKeptAfterMoveFailed = (folderPath: string, locale: HelmxLocale): string =>
  loc(locale, `The new folder "${folderPath}" was kept after the move failed.`, `移动失败后，新建目录「${folderPath}」已保留。`)
export const notesFolderRenamedNotice = (oldPath: string, newPath: string, locale: HelmxLocale): string => loc(locale, `Renamed folder "${oldPath}" to "${newPath}"`, `已将目录「${oldPath}」重命名为「${newPath}」`)
export const notesFolderDeletedNotice = (folderPath: string, noteCount: number, locale: HelmxLocale, deletedAssetCount = 0): string => {
  if (noteCount === 0) return loc(locale, `Deleted folder "${folderPath}"`, `已删除目录「${folderPath}」`)
  return deletedAssetCount > 0
    ? loc(locale, `Deleted folder "${folderPath}" (${noteCount} note(s), ${deletedAssetCount} orphan attachment(s))`, `已删除目录「${folderPath}」（含 ${noteCount} 篇笔记、清理 ${deletedAssetCount} 个关联附件）`)
    : loc(locale, `Deleted folder "${folderPath}" (${noteCount} note(s))`, `已删除目录「${folderPath}」（含 ${noteCount} 篇笔记）`)
}
export const notesNoteMovedNotice = (title: string, destFolder: string, locale: HelmxLocale): string =>
  !destFolder ? loc(locale, `Moved "${title}" to vault root`, `已将「${title}」移至根目录`) : loc(locale, `Moved "${title}" to "${destFolder}"`, `已将「${title}」移至「${destFolder}」`)
export const notesNoteRenamedNotice = (title: string, locale: HelmxLocale): string => loc(locale, `Renamed note to "${title}"`, `已将笔记重命名为「${title}」`)
export const notesConfirmDeleteFolderBody = (folderPath: string, noteCount: number, otherFileCount: number, locale: HelmxLocale): string => {
  if (noteCount > 0 && otherFileCount > 0) return loc(locale, `Permanently delete folder "${folderPath}", its ${noteCount} note(s), and ${otherFileCount} other file(s)? This cannot be undone.`, `确认永久删除目录「${folderPath}」、其中的 ${noteCount} 篇笔记以及 ${otherFileCount} 个其他文件？此操作不可撤销。`)
  if (noteCount > 0) return loc(locale, `Permanently delete folder "${folderPath}" and all ${noteCount} note(s) inside (plus any other files in this folder)? This cannot be undone.`, `确认永久删除目录「${folderPath}」及其中的 ${noteCount} 篇笔记（以及该目录下的其他文件）？此操作不可撤销。`)
  if (otherFileCount > 0) return loc(locale, `Folder "${folderPath}" contains ${otherFileCount} non-note file(s) on disk. Permanently delete this folder and all its contents? This cannot be undone.`, `目录「${folderPath}」在磁盘上包含 ${otherFileCount} 个非笔记文件。确认永久删除该目录及其全部内容？此操作不可撤销。`)
  return loc(locale, `Permanently delete folder "${folderPath}" and all its contents? This cannot be undone.`, `确认永久删除目录「${folderPath}」及其全部内容？此操作不可撤销。`)
}
export const notesFolderRenameDirtyBlockedError = (locale: HelmxLocale): string =>
  loc(locale, 'Could not save unsaved edits inside this folder before renaming. Resolve save conflicts first.', '重命名前无法保存该目录内未保存的编辑内容，请先处理保存冲突。')
export const notesDestinationEditing = (locale: HelmxLocale): string =>
  loc(locale, 'The destination is being edited in another tab. Finish editing there first.', '另一标签页正在编辑目标笔记，请先完成那里的编辑。')
