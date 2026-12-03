/**
 * Bilingual (`en` + `zh-CN`) display copy for the `builtin:notes` WYSIWYG Markdown editor.
 * Zero Emoji; pure `.ts` module so `NoteWysiwygEditor.tsx` remains Fast Refresh compliant.
 */
import type { LocalizedText } from '@helmx/protocol/browser'

export const NOTES_EDITOR_COPY = {
  modeSwitchLabel: { en: 'Editor mode', 'zh-CN': '编辑器模式' },
  modeWysiwyg: { en: 'WYSIWYG', 'zh-CN': '所见即所得' },
  modeSource: { en: 'Source', 'zh-CN': '源码' },
  toolbarLabel: { en: 'Markdown formatting toolbar', 'zh-CN': 'Markdown 格式工具栏' },
  sourceBadge: { en: 'Markdown source', 'zh-CN': 'Markdown 源码' },
  loadingEditor: { en: 'Loading WYSIWYG editor...', 'zh-CN': '正在加载所见即所得编辑器...' },
  sourceTextareaLabel: { en: 'Markdown note source editor', 'zh-CN': 'Markdown 笔记源码编辑器' },
  titleLabel: { en: 'Title', 'zh-CN': '标题' },
  titlePlaceholder: { en: 'Note title...', 'zh-CN': '输入笔记标题...' },
  heading1: { en: 'Heading 1', 'zh-CN': '一级标题' },
  heading2: { en: 'Heading 2', 'zh-CN': '二级标题' },
  heading3: { en: 'Heading 3', 'zh-CN': '三级标题' },
  bold: { en: 'Bold', 'zh-CN': '加粗' },
  italic: { en: 'Italic', 'zh-CN': '斜体' },
  strike: { en: 'Strikethrough', 'zh-CN': '删除线' },
  inlineCode: { en: 'Inline code', 'zh-CN': '行内代码' },
  codeBlock: { en: 'Code block', 'zh-CN': '代码块' },
  bulletList: { en: 'Bullet list', 'zh-CN': '无序列表' },
  orderedList: { en: 'Ordered list', 'zh-CN': '有序列表' },
  taskList: { en: 'Task list', 'zh-CN': '任务列表' },
  blockquote: { en: 'Blockquote', 'zh-CN': '引用块' },
  horizontalRule: { en: 'Horizontal rule', 'zh-CN': '分隔线' },
  link: { en: 'Link', 'zh-CN': '链接' },
  linkUrlLabel: { en: 'Link target', 'zh-CN': '链接地址' },
  linkUrlPlaceholder: { en: 'https://... or ./note.md', 'zh-CN': 'https://... 或 ./note.md' },
  linkApply: { en: 'Apply', 'zh-CN': '应用' },
  linkRemove: { en: 'Remove', 'zh-CN': '移除' },
  table: { en: 'Insert table', 'zh-CN': '插入表格' },
  attachFile: { en: 'Upload attachment', 'zh-CN': '上传附件' },
  uploadingAttachment: { en: 'Uploading attachment...', 'zh-CN': '正在上传附件...' },
  dropFilesHint: { en: 'Drop files to upload to assets/', 'zh-CN': '松开以上传附件到 assets/' },
  undo: { en: 'Undo', 'zh-CN': '撤销' },
  redo: { en: 'Redo', 'zh-CN': '重做' },
  unclosedFrontmatterTitle: {
    en: 'Unclosed YAML frontmatter',
    'zh-CN': 'YAML 元数据未闭合',
  },
  unclosedFrontmatterBody: {
    en: 'This note starts with `---` without a matching closing `---` line. Close the frontmatter block in Source mode before switching to WYSIWYG.',
    'zh-CN': '当前笔记以 `---` 开头但缺少闭合的 `---` 行。请先在源码模式下补齐闭合分隔线，再切换到所见即所得模式。',
  },
  fallbackTitle: {
    en: 'Switched to Source mode',
    'zh-CN': '已自动回退到源码模式',
  },
  fallbackBody: {
    en: 'The WYSIWYG editor failed to initialize. You can keep editing safely in Markdown Source mode.',
    'zh-CN': '所见即所得编辑器初始化失败，你仍可在 Markdown 源码模式下安全编辑并保存。',
  },
  rawRecordHeading: { en: 'Original record', 'zh-CN': '原始记录' },
  rawRecordReadOnly: { en: 'Read-only · preserved on save', 'zh-CN': '只读 · 保存时原样保留' },
  shortcutSaveHint: { en: 'to save', 'zh-CN': '保存' },
  modClickLinkHint: { en: 'Cmd/Ctrl+Click opens links', 'zh-CN': 'Cmd/Ctrl+点击打开链接' },
  unsavedChanges: { en: 'Unsaved changes', 'zh-CN': '有未保存修改' },
} as const satisfies Record<string, LocalizedText>
