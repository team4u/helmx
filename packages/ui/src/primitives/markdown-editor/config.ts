/**
 * Consolidated configuration for `<MarkdownEditor />`, `<CodeLanguagePicker />`,
 * and `<TemplateSlotInserter />` (zero React / DOM dependencies; Fast Refresh safe):
 * - Bilingual (`en` + `zh-CN`) zero-emoji display copy (`MARKDOWN_EDITOR_COPY`)
 * - Canonical code-block language catalog & search filter (`CODE_BLOCK_LANGUAGE_OPTIONS`, `filterCodeBlockLanguages`)
 * - Template slot presets & `{{` trigger detector (`TEMPLATE_SLOT_PRESETS`, `buildPresetQuickToken`, `buildCustomSlotToken`, `hasTrailingDoubleBraceTrigger`)
 * - Declarative WYSIWYG toolbar configuration (`MARKDOWN_TOOLBAR_GROUPS`)
 */
import {
  formatShortcutDisplay,
  formatTemplateSlotToken,
  isApplePlatform,
  type LocalizedText,
  type TemplateSlotFormat,
  type TemplateSlotKind,
} from '@helmx/protocol/browser'
import type { HelmxIconName } from '../../icons.js'
import type {
  GitHubAlertKind,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownWysiwygEditorInstance,
} from './types.js'

// ---- Bilingual zero-emoji display copy ----

export const MARKDOWN_EDITOR_COPY = {
  modeSwitchLabel: { en: 'Editor mode', 'zh-CN': '编辑器模式' },
  modeWysiwyg: { en: 'WYSIWYG', 'zh-CN': '所见即所得' },
  modeSource: { en: 'Source', 'zh-CN': '源码' },
  toolbarLabel: { en: 'Markdown formatting toolbar', 'zh-CN': 'Markdown 格式工具栏' },
  sourceBadge: { en: 'Markdown source', 'zh-CN': 'Markdown 源码' },
  loadingEditor: { en: 'Loading editor...', 'zh-CN': '正在加载编辑器...' },
  defaultEditorAriaLabel: { en: 'Markdown editor', 'zh-CN': 'Markdown 编辑器' },
  sourceTextareaLabel: { en: 'Markdown source editor', 'zh-CN': 'Markdown 源码编辑器' },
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
  linkTextLabel: { en: 'Display text', 'zh-CN': '显示文字' },
  linkTextPlaceholder: { en: 'Optional link label', 'zh-CN': '可选链接文字' },
  linkUrlLabel: { en: 'Link URL', 'zh-CN': '链接地址' },
  linkUrlPlaceholder: { en: 'https://... or ./doc.md', 'zh-CN': 'https://... 或 ./doc.md' },
  linkOpen: { en: 'Open link', 'zh-CN': '打开链接' },
  linkApply: { en: 'Apply', 'zh-CN': '应用' },
  linkRemove: { en: 'Remove', 'zh-CN': '移除' },
  findAndReplace: { en: 'Find & replace', 'zh-CN': '查找与替换' },
  findBarAria: { en: 'Find and replace in document', 'zh-CN': '文内查找与替换' },
  findPlaceholder: { en: 'Find in document...', 'zh-CN': '在文中查找...' },
  findInputAria: { en: 'Find text', 'zh-CN': '查找文本' },
  replacePlaceholder: { en: 'Replace with...', 'zh-CN': '替换为...' },
  replaceInputAria: { en: 'Replacement text', 'zh-CN': '替换文本' },
  toggleReplaceRow: { en: 'Toggle replace', 'zh-CN': '展开或收起替换' },
  matchCaseLabel: { en: 'Match case', 'zh-CN': '区分大小写' },
  findPrev: { en: 'Previous match (Shift+Enter)', 'zh-CN': '上一个匹配 (Shift+Enter)' },
  findNext: { en: 'Next match (Enter)', 'zh-CN': '下一个匹配 (Enter)' },
  replaceOne: { en: 'Replace', 'zh-CN': '替换' },
  replaceAll: { en: 'Replace all', 'zh-CN': '全部替换' },
  closeFind: { en: 'Close find bar (Esc)', 'zh-CN': '关闭查找栏 (Esc)' },
  table: { en: 'Insert table', 'zh-CN': '插入表格' },
  attachFile: { en: 'Upload attachment', 'zh-CN': '上传附件' },
  undo: { en: 'Undo', 'zh-CN': '撤销' },
  redo: { en: 'Redo', 'zh-CN': '重做' },
  fallbackTitle: { en: 'Switched to Source mode', 'zh-CN': '已自动回退到源码模式' },
  fallbackBody: {
    en: 'The WYSIWYG runtime failed to initialize. You can continue editing safely in Markdown Source mode.',
    'zh-CN': '所见即所得编辑器初始化失败，你仍可在 Markdown 源码模式下安全编辑。',
  },
  insertVariable: { en: 'Insert variable', 'zh-CN': '插入变量' },
  insertVariableSubtitle: {
    en: 'Insert a typed {{...}} template slot at the cursor',
    'zh-CN': '在光标处插入结构化 {{...}} 模板变量槽位',
  },
  presetLabel: { en: 'Slot type', 'zh-CN': '变量类型' },
  variableNameLabel: { en: 'Variable name', 'zh-CN': '变量名称' },
  variableNamePlaceholder: { en: 'e.g. topic, target_dir', 'zh-CN': '例如：主题、目标目录' },
  defaultValueLabel: { en: 'Default value', 'zh-CN': '默认值' },
  defaultValuePlaceholder: { en: 'Initial value', 'zh-CN': '初始默认值' },
  enumOptionsLabel: { en: 'Options (|-separated)', 'zh-CN': '候选项（| 分隔）' },
  enumOptionsPlaceholder: { en: 'opt1|opt2|opt3', 'zh-CN': '选项一|选项二|选项三' },
  previewLabel: { en: 'Preview', 'zh-CN': '预览' },
  invalidSlotHint: {
    en: 'Enter a valid variable name (and at least 2 options for Enum)',
    'zh-CN': '请输入合法变量名（单选枚举需至少 2 个非空选项）',
  },
  insertButton: { en: 'Insert', 'zh-CN': '插入' },
  cancelButton: { en: 'Cancel', 'zh-CN': '取消' },
  quickPickTitle: { en: 'Insert template variable', 'zh-CN': '插入模板变量' },
  quickPickCustom: { en: 'Custom variable...', 'zh-CN': '自定义变量...' },
  quickPickCustomMeta: { en: 'Configure name, default, or options', 'zh-CN': '自定义变量名、默认值或枚举项' },
  presetRequired: { en: 'Required {{name}}', 'zh-CN': '必填文本 {{name}}' },
  presetDefault: { en: 'Default {{name=val}}', 'zh-CN': '带默认值 {{name=val}}' },
  presetEnum: { en: 'Enum {{name:a|b}}', 'zh-CN': '单选枚举 {{name:a|b}}' },
  presetOptional: { en: 'Optional {{name?}}', 'zh-CN': '可选文本 {{name?}}' },
  presetDirectory: { en: 'Directory {{name@directory}}', 'zh-CN': '目录选择 {{name@directory}}' },
  presetFile: { en: 'File {{name@file}}', 'zh-CN': '文件选择 {{name@file}}' },
  presetModel: { en: 'Model {{name@model}}', 'zh-CN': '模型选择 {{name@model}}' },
  presetNode: { en: 'Node {{name@node}}', 'zh-CN': '节点选择 {{name@node}}' },
  presetProfile: { en: 'Profile {{name@profile}}', 'zh-CN': '角色选择 {{name@profile}}' },
  codeEnableWrap: { en: 'Wrap lines', 'zh-CN': '自动换行' },
  codeDisableWrap: { en: 'Disable line wrap', 'zh-CN': '取消自动换行' },
  codeCopy: { en: 'Copy code', 'zh-CN': '复制代码' },
  codeCopied: { en: 'Copied', 'zh-CN': '已复制' },
  codeEditButton: { en: 'Code', 'zh-CN': '编辑代码' },
  codePreviewButton: { en: 'Preview', 'zh-CN': '收起代码' },
  codeSelectLanguage: { en: 'Select code block language', 'zh-CN': '选择代码块语言' },
  codeSearchPlaceholder: { en: 'Filter or type language...', 'zh-CN': '搜索或输入语言标识...' },
  codePlainText: { en: 'plain text', 'zh-CN': '纯文本 (text)' },
  codeUseCustomPrefix: { en: 'Use custom:', 'zh-CN': '使用自定义语言：' },
  codeNoMatch: { en: 'No matching language', 'zh-CN': '无匹配语言' },
  frontmatterTitle: { en: 'Metadata', 'zh-CN': '元数据' },
  frontmatterRemove: { en: 'Remove', 'zh-CN': '移除' },
  frontmatterTextareaLabel: { en: 'YAML frontmatter', 'zh-CN': 'YAML 元数据' },
  slashMenuTitle: { en: 'Insert block', 'zh-CN': '插入块' },
  slashMenuHint: { en: 'Type to filter', 'zh-CN': '输入关键词筛选' },
  slashMenuAria: { en: 'Insert block commands', 'zh-CN': '插入块命令列表' },
  slashGroupBlocks: { en: 'Blocks', 'zh-CN': '内容块' },
  slashGroupCallouts: { en: 'Callouts', 'zh-CN': '提示框' },
  slashTable: { en: 'Table', 'zh-CN': '表格' },
  slashTableDesc: { en: '3×3 Markdown table', 'zh-CN': '3×3 Markdown 表格' },
  slashAlertNote: { en: 'Note', 'zh-CN': '提示 (Note)' },
  slashAlertNoteDesc: { en: 'Useful context or background', 'zh-CN': '补充背景或说明' },
  slashAlertTip: { en: 'Tip', 'zh-CN': '技巧 (Tip)' },
  slashAlertTipDesc: { en: 'Helpful advice or best practice', 'zh-CN': '操作技巧或最佳实践' },
  slashAlertImportant: { en: 'Important', 'zh-CN': '重要 (Important)' },
  slashAlertImportantDesc: { en: 'Key information to know', 'zh-CN': '关键前提或必读信息' },
  slashAlertWarning: { en: 'Warning', 'zh-CN': '警告 (Warning)' },
  slashAlertWarningDesc: { en: 'Potential pitfall or caution', 'zh-CN': '潜在风险或注意事项' },
  slashAlertCaution: { en: 'Caution', 'zh-CN': '警示 (Caution)' },
  slashAlertCautionDesc: { en: 'High-risk action or consequence', 'zh-CN': '高危操作或严重后果' },
  slashMermaid: { en: 'Mermaid diagram', 'zh-CN': 'Mermaid 图表' },
  slashMermaidDesc: { en: 'Flowchart, sequence, or diagram', 'zh-CN': '流程图、时序图等可视化图表' },
  slashCodeBlock: { en: 'Code block', 'zh-CN': '代码块' },
  slashCodeBlockDesc: { en: 'Insert and pick language', 'zh-CN': '插入代码块并选择语言' },
  slashUpload: { en: 'Upload attachment', 'zh-CN': '上传图片 / 附件' },
  slashUploadDesc: { en: 'Insert image or file', 'zh-CN': '上传并插入图片或文件' },
  tableToolbarLabel: { en: 'Table actions', 'zh-CN': '表格操作栏' },
  tableAddRowBefore: { en: 'Insert row above', 'zh-CN': '上方插入行' },
  tableAddRowAfter: { en: 'Insert row below', 'zh-CN': '下方插入行' },
  tableDeleteRow: { en: 'Delete row', 'zh-CN': '删除当前行' },
  tableAddColBefore: { en: 'Insert column left', 'zh-CN': '左侧插入列' },
  tableAddColAfter: { en: 'Insert column right', 'zh-CN': '右侧插入列' },
  tableDeleteCol: { en: 'Delete column', 'zh-CN': '删除当前列' },
  tableAlignLeft: { en: 'Align column left', 'zh-CN': '列左对齐' },
  tableAlignCenter: { en: 'Align column center', 'zh-CN': '列居中对齐' },
  tableAlignRight: { en: 'Align column right', 'zh-CN': '列右对齐' },
  tableDelete: { en: 'Delete table', 'zh-CN': '删除表格' },
} as const satisfies Record<string, LocalizedText>

export type MarkdownEditorCopyKey = keyof typeof MARKDOWN_EDITOR_COPY

// ---- Shortcut matching & toolbar tooltip formatting ----

export const MARKDOWN_TOOLBAR_LINK_SHORTCUT = 'Mod+Shift+K' as const
export const MARKDOWN_TOOLBAR_FIND_SHORTCUT = 'Mod+F' as const
export const MARKDOWN_TASK_TOGGLE_CHECKED_SHORTCUT = 'Mod+Shift+Enter' as const

export interface EditorShortcutKeyEventLike {
  readonly key: string
  readonly code?: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
}

/**
 * Strict platform `Mod` matcher: `Cmd` (`metaKey && !ctrlKey`) on Apple platforms,
 * `Ctrl` (`ctrlKey && !metaKey`) elsewhere — never hijacks macOS `Ctrl+<key>` chords.
 */
export function isStrictModModifier(
  event: Pick<EditorShortcutKeyEventLike, 'metaKey' | 'ctrlKey'>,
  apple: boolean = isApplePlatform(),
): boolean {
  return apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

/**
 * Resolve lowercase key token for modified editor shortcuts, falling back to physical
 * `event.code` (`KeyA`-`KeyZ`, `Digit0`-`Digit9`) when idle IME emits `Process` or
 * Option/Alt produces a composed symbol on macOS (e.g. `Option+9` -> `ª`).
 */
export function resolveEditorShortcutKeyLower(
  event: Pick<EditorShortcutKeyEventLike, 'key' | 'code'>,
): string {
  const code = event.code ?? ''
  if (
    /^Key[A-Z]$/.test(code) &&
    (event.key === 'Process' || event.key.length !== 1 || event.key.charCodeAt(0) > 127)
  ) {
    return code.slice(3).toLowerCase()
  }
  if (
    /^Digit[0-9]$/.test(code) &&
    (event.key === 'Process' || event.key.length !== 1 || event.key.charCodeAt(0) > 127)
  ) {
    return code.slice(5)
  }
  return event.key.toLowerCase()
}

export function formatMarkdownToolbarTooltip(
  label: string,
  shortcut?: string,
  options?: { apple?: boolean },
): string {
  if (shortcut === undefined || shortcut.trim() === '') return label
  const formatted = formatShortcutDisplay(shortcut, options)
  return formatted !== '' ? `${label} (${formatted})` : label
}

// ---- Declarative WYSIWYG toolbar configuration ----

export type MarkdownToolbarItemSpec =
  | {
      readonly kind: 'action'
      readonly id: string
      readonly labelKey: MarkdownEditorCopyKey
      readonly icon: HelmxIconName
      readonly shortcut?: string
      readonly isActive?: (state: MarkdownEditorActiveState) => boolean
      readonly run: (editor: MarkdownWysiwygEditorInstance) => void
    }
  | { readonly kind: 'link' }
  | { readonly kind: 'upload' }

export interface MarkdownToolbarGroupSpec {
  readonly id: string
  readonly items: ReadonlyArray<MarkdownToolbarItemSpec>
}

export const MARKDOWN_TOOLBAR_GROUPS: ReadonlyArray<MarkdownToolbarGroupSpec> = [
  {
    id: 'headings',
    items: [
      {
        kind: 'action',
        id: 'h1',
        labelKey: 'heading1',
        icon: 'heading-1',
        isActive: (s) => s.headingLevel === 1,
        run: (ed) => ed.toggleHeading(1),
      },
      {
        kind: 'action',
        id: 'h2',
        labelKey: 'heading2',
        icon: 'heading-2',
        isActive: (s) => s.headingLevel === 2,
        run: (ed) => ed.toggleHeading(2),
      },
      {
        kind: 'action',
        id: 'h3',
        labelKey: 'heading3',
        icon: 'heading-3',
        isActive: (s) => s.headingLevel === 3,
        run: (ed) => ed.toggleHeading(3),
      },
    ],
  },
  {
    id: 'inline',
    items: [
      {
        kind: 'action',
        id: 'bold',
        labelKey: 'bold',
        icon: 'bold',
        shortcut: 'Mod+B',
        isActive: (s) => s.bold,
        run: (ed) => ed.toggleBold(),
      },
      {
        kind: 'action',
        id: 'italic',
        labelKey: 'italic',
        icon: 'italic',
        shortcut: 'Mod+I',
        isActive: (s) => s.italic,
        run: (ed) => ed.toggleItalic(),
      },
      {
        kind: 'action',
        id: 'strike',
        labelKey: 'strike',
        icon: 'strikethrough',
        isActive: (s) => s.strike,
        run: (ed) => ed.toggleStrike(),
      },
      {
        kind: 'action',
        id: 'inlineCode',
        labelKey: 'inlineCode',
        icon: 'code',
        shortcut: 'Mod+E',
        isActive: (s) => s.inlineCode,
        run: (ed) => ed.toggleInlineCode(),
      },
      {
        kind: 'action',
        id: 'codeBlock',
        labelKey: 'codeBlock',
        icon: 'file-code',
        isActive: (s) => s.codeBlock,
        run: (ed) => ed.insertCodeBlock(),
      },
    ],
  },
  {
    id: 'blocks',
    items: [
      {
        kind: 'action',
        id: 'bulletList',
        labelKey: 'bulletList',
        icon: 'list',
        isActive: (s) => s.bulletList,
        run: (ed) => ed.toggleBulletList(),
      },
      {
        kind: 'action',
        id: 'orderedList',
        labelKey: 'orderedList',
        icon: 'list-ordered',
        isActive: (s) => s.orderedList,
        run: (ed) => ed.toggleOrderedList(),
      },
      {
        kind: 'action',
        id: 'taskList',
        labelKey: 'taskList',
        icon: 'check-square',
        isActive: (s) => s.taskList,
        run: (ed) => ed.toggleTaskList(),
      },
      {
        kind: 'action',
        id: 'blockquote',
        labelKey: 'blockquote',
        icon: 'quote',
        isActive: (s) => s.blockquote,
        run: (ed) => ed.toggleBlockquote(),
      },
      {
        kind: 'action',
        id: 'horizontalRule',
        labelKey: 'horizontalRule',
        icon: 'minus',
        run: (ed) => ed.insertHr(),
      },
      { kind: 'link' },
      {
        kind: 'action',
        id: 'table',
        labelKey: 'table',
        icon: 'table',
        run: (ed) => ed.insertTable(),
      },
      { kind: 'upload' },
    ],
  },
  {
    id: 'history',
    items: [
      {
        kind: 'action',
        id: 'undo',
        labelKey: 'undo',
        icon: 'rotate-ccw',
        shortcut: 'Mod+Z',
        run: (ed) => ed.undo(),
      },
      {
        kind: 'action',
        id: 'redo',
        labelKey: 'redo',
        icon: 'rotate-cw',
        shortcut: 'Mod+Shift+Z',
        run: (ed) => ed.redo(),
      },
    ],
  },
] as const

// ---- Document slash-command catalog & strict empty-line trigger ----

export type MarkdownSlashCommandId =
  | 'table'
  | 'alert-note'
  | 'alert-tip'
  | 'alert-important'
  | 'alert-warning'
  | 'alert-caution'
  | 'mermaid'
  | 'code-block'
  | 'upload'

export type MarkdownSlashCommandGroup = 'blocks' | 'callouts'

export interface MarkdownSlashCommandSpec {
  readonly id: MarkdownSlashCommandId
  readonly group: MarkdownSlashCommandGroup
  readonly labelKey: MarkdownEditorCopyKey
  readonly descKey?: MarkdownEditorCopyKey
  readonly syntaxHint: string
  readonly icon: HelmxIconName
  readonly alertKind?: GitHubAlertKind
  readonly requiresUpload?: boolean
  readonly keywords: ReadonlyArray<string>
}

export const MARKDOWN_SLASH_COMMANDS: ReadonlyArray<MarkdownSlashCommandSpec> = [
  {
    id: 'table',
    group: 'blocks',
    labelKey: 'slashTable',
    descKey: 'slashTableDesc',
    syntaxHint: '/table',
    icon: 'table',
    keywords: ['table', 'grid', 'tbl', '表格', '表'],
  },
  {
    id: 'code-block',
    group: 'blocks',
    labelKey: 'slashCodeBlock',
    descKey: 'slashCodeBlockDesc',
    syntaxHint: '/code',
    icon: 'file-code',
    keywords: ['code', 'codeblock', 'fence', 'snippet', '代码', '代码块'],
  },
  {
    id: 'mermaid',
    group: 'blocks',
    labelKey: 'slashMermaid',
    descKey: 'slashMermaidDesc',
    syntaxHint: '```mermaid',
    icon: 'workflow',
    keywords: ['mermaid', 'diagram', 'chart', 'flowchart', 'sequence', '图表', '流程图', '时序图'],
  },
  {
    id: 'upload',
    group: 'blocks',
    labelKey: 'slashUpload',
    descKey: 'slashUploadDesc',
    syntaxHint: '/upload',
    icon: 'paperclip',
    requiresUpload: true,
    keywords: ['upload', 'image', 'img', 'file', 'attachment', '附件', '图片', '上传'],
  },
  {
    id: 'alert-note',
    group: 'callouts',
    labelKey: 'slashAlertNote',
    descKey: 'slashAlertNoteDesc',
    syntaxHint: '> [!NOTE]',
    icon: 'info',
    alertKind: 'note',
    keywords: ['note', 'callout', 'alert', 'info', '提示', '说明', '注释'],
  },
  {
    id: 'alert-tip',
    group: 'callouts',
    labelKey: 'slashAlertTip',
    descKey: 'slashAlertTipDesc',
    syntaxHint: '> [!TIP]',
    icon: 'sparkles',
    alertKind: 'tip',
    keywords: ['tip', 'callout', 'alert', '技巧', '建议'],
  },
  {
    id: 'alert-important',
    group: 'callouts',
    labelKey: 'slashAlertImportant',
    descKey: 'slashAlertImportantDesc',
    syntaxHint: '> [!IMPORTANT]',
    icon: 'alert-circle',
    alertKind: 'important',
    keywords: ['important', 'callout', 'alert', '重要'],
  },
  {
    id: 'alert-warning',
    group: 'callouts',
    labelKey: 'slashAlertWarning',
    descKey: 'slashAlertWarningDesc',
    syntaxHint: '> [!WARNING]',
    icon: 'alert-triangle',
    alertKind: 'warning',
    keywords: ['warning', 'warn', 'callout', 'alert', '警告', '注意'],
  },
  {
    id: 'alert-caution',
    group: 'callouts',
    labelKey: 'slashAlertCaution',
    descKey: 'slashAlertCautionDesc',
    syntaxHint: '> [!CAUTION]',
    icon: 'shield-alert',
    alertKind: 'caution',
    keywords: ['caution', 'danger', 'callout', 'alert', '危险', '警示'],
  },
] as const

const EMPTY_LINE_SLASH_RE = /^\/([^\s/]*)$/

/**
 * Extract the slash-command filter query ONLY when the cursor is on a standalone
 * empty paragraph starting at column 0 with `/<token>` (no spaces, no second `/`,
 * no trailing text on the line, no active selection, and outside structured blocks).
 * Prevents false triggers on file paths (`/root/code/helm`), URLs, or mid-line `/`.
 */
export function extractSlashCommandQuery(ctx: MarkdownEditorCursorContext): string | null {
  if (ctx.hasSelection === true || ctx.inStructuredBlock) return null
  const after = ctx.textAfterCursor ?? ''
  const nextNl = after.indexOf('\n')
  const lineAfter = nextNl === -1 ? after : after.slice(0, nextNl)
  if (lineAfter.trim() !== '') return null

  const lastNl = ctx.textBeforeCursor.lastIndexOf('\n')
  const lineBefore = lastNl === -1 ? ctx.textBeforeCursor : ctx.textBeforeCursor.slice(lastNl + 1)
  const match = EMPTY_LINE_SLASH_RE.exec(lineBefore)
  return match !== null ? (match[1] ?? '') : null
}

export function filterMarkdownSlashCommands(
  rawQuery: string,
  options?: { allowUpload?: boolean },
): ReadonlyArray<MarkdownSlashCommandSpec> {
  const allowUpload = options?.allowUpload === true
  const base = allowUpload
    ? MARKDOWN_SLASH_COMMANDS
    : MARKDOWN_SLASH_COMMANDS.filter((item) => item.requiresUpload !== true)
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return base

  const prefixMatches: MarkdownSlashCommandSpec[] = []
  const substringMatches: MarkdownSlashCommandSpec[] = []

  for (const item of base) {
    const labelEn = MARKDOWN_EDITOR_COPY[item.labelKey].en.toLowerCase()
    const labelZh = MARKDOWN_EDITOR_COPY[item.labelKey]['zh-CN'].toLowerCase()
    const isPrefix =
      item.id.startsWith(q) ||
      labelEn.startsWith(q) ||
      labelZh.startsWith(q) ||
      item.keywords.some((k) => k.toLowerCase().startsWith(q))
    if (isPrefix) {
      prefixMatches.push(item)
      continue
    }
    const isSub =
      item.id.includes(q) ||
      labelEn.includes(q) ||
      labelZh.includes(q) ||
      item.keywords.some((k) => k.toLowerCase().includes(q))
    if (isSub) {
      substringMatches.push(item)
    }
  }

  return [...prefixMatches, ...substringMatches]
}

// ---- Code block language catalog & search filter ----

export interface CodeLanguageOption {
  readonly value: string
  readonly label: string
  readonly aliases?: ReadonlyArray<string>
}

export const CODE_BLOCK_LANGUAGE_OPTIONS: ReadonlyArray<CodeLanguageOption> = [
  { value: '', label: 'plain text', aliases: ['text', 'plaintext', 'txt', 'none'] },
  { value: 'mermaid', label: 'mermaid', aliases: ['diagram', 'flowchart'] },
  { value: 'typescript', label: 'typescript', aliases: ['ts', 'mts', 'cts'] },
  { value: 'tsx', label: 'tsx', aliases: ['react-ts'] },
  { value: 'javascript', label: 'javascript', aliases: ['js', 'mjs', 'cjs'] },
  { value: 'jsx', label: 'jsx', aliases: ['react-js'] },
  { value: 'python', label: 'python', aliases: ['py'] },
  { value: 'bash', label: 'bash', aliases: ['sh', 'shell', 'zsh'] },
  { value: 'json', label: 'json', aliases: ['jsonc'] },
  { value: 'yaml', label: 'yaml', aliases: ['yml'] },
  { value: 'markdown', label: 'markdown', aliases: ['md'] },
  { value: 'sql', label: 'sql', aliases: ['postgres', 'sqlite', 'mysql'] },
  { value: 'html', label: 'html', aliases: ['htm', 'vue', 'svelte', 'astro', 'svg'] },
  { value: 'xml', label: 'xml' },
  { value: 'css', label: 'css' },
  { value: 'scss', label: 'scss', aliases: ['less'] },
  { value: 'go', label: 'go', aliases: ['golang'] },
  { value: 'rust', label: 'rust', aliases: ['rs'] },
  { value: 'java', label: 'java' },
  { value: 'kotlin', label: 'kotlin', aliases: ['kt'] },
  { value: 'swift', label: 'swift' },
  { value: 'c', label: 'c', aliases: ['h'] },
  { value: 'cpp', label: 'cpp', aliases: ['c++', 'hpp', 'cc'] },
  { value: 'csharp', label: 'csharp', aliases: ['cs', 'c#'] },
  { value: 'php', label: 'php' },
  { value: 'ruby', label: 'ruby', aliases: ['rb'] },
  { value: 'lua', label: 'lua' },
  { value: 'toml', label: 'toml' },
  { value: 'ini', label: 'ini', aliases: ['properties', 'conf'] },
  { value: 'diff', label: 'diff', aliases: ['patch'] },
  { value: 'dockerfile', label: 'dockerfile', aliases: ['docker'] },
  { value: 'protobuf', label: 'protobuf', aliases: ['proto'] },
  { value: 'nginx', label: 'nginx', aliases: ['nginxconf'] },
  { value: 'powershell', label: 'powershell', aliases: ['ps1', 'pwsh'] },
  { value: 'graphql', label: 'graphql', aliases: ['gql'] },
  { value: 'makefile', label: 'makefile', aliases: ['make', 'mk'] },
  { value: 'cmake', label: 'cmake' },
  { value: 'dart', label: 'dart' },
  { value: 'elixir', label: 'elixir', aliases: ['ex', 'exs'] },
  { value: 'groovy', label: 'groovy', aliases: ['gradle'] },
  { value: 'nix', label: 'nix' },
  { value: 'scala', label: 'scala' },
  { value: 'perl', label: 'perl', aliases: ['pl'] },
  { value: 'r', label: 'r' },
  { value: 'wasm', label: 'wasm' },
] as const

const CUSTOM_LANGUAGE_ID_RE = /^[a-z0-9][a-z0-9_+#.-]{0,31}$/i

export interface FilteredCodeLanguages {
  readonly items: ReadonlyArray<CodeLanguageOption>
  readonly customCandidate: string | null
}

export function filterCodeBlockLanguages(rawQuery: string): FilteredCodeLanguages {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') {
    return { items: CODE_BLOCK_LANGUAGE_OPTIONS, customCandidate: null }
  }

  const exactOrPrefix: CodeLanguageOption[] = []
  const substring: CodeLanguageOption[] = []

  for (const opt of CODE_BLOCK_LANGUAGE_OPTIONS) {
    const val = opt.value.toLowerCase()
    const lbl = opt.label.toLowerCase()
    const aliases = opt.aliases ?? []
    if (
      val === q ||
      lbl === q ||
      val.startsWith(q) ||
      lbl.startsWith(q) ||
      aliases.some((a) => a.toLowerCase() === q || a.toLowerCase().startsWith(q))
    ) {
      exactOrPrefix.push(opt)
    } else if (
      val.includes(q) ||
      lbl.includes(q) ||
      aliases.some((a) => a.toLowerCase().includes(q))
    ) {
      substring.push(opt)
    }
  }

  const items = [...exactOrPrefix, ...substring]
  const hasExactValue = CODE_BLOCK_LANGUAGE_OPTIONS.some(
    (opt) => opt.value.toLowerCase() === q || (opt.value === '' && (q === 'text' || q === 'plain' || q === 'plaintext')),
  )
  const customCandidate = !hasExactValue && CUSTOM_LANGUAGE_ID_RE.test(q) ? q : null

  return { items, customCandidate }
}

// ---- Template slot presets & `{{` trigger detector ----

export type TemplateSlotPresetId =
  | 'required'
  | 'default'
  | 'enum'
  | 'optional'
  | 'directory'
  | 'file'
  | 'model'
  | 'node'
  | 'profile'

export interface TemplateSlotPresetDescriptor {
  readonly id: TemplateSlotPresetId
  readonly label: LocalizedText
  readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat
  readonly sampleName: string
  readonly sampleDefault?: string
  readonly sampleOptions?: ReadonlyArray<string>
  readonly syntaxHint: string
}

export const TEMPLATE_SLOT_PRESETS: ReadonlyArray<TemplateSlotPresetDescriptor> = [
  { id: 'required', label: MARKDOWN_EDITOR_COPY.presetRequired, kind: 'required', sampleName: 'input', syntaxHint: '{{input}}' },
  { id: 'default', label: MARKDOWN_EDITOR_COPY.presetDefault, kind: 'default', sampleName: 'value', sampleDefault: 'default', syntaxHint: '{{value=default}}' },
  { id: 'enum', label: MARKDOWN_EDITOR_COPY.presetEnum, kind: 'enum', sampleName: 'option', sampleOptions: ['a', 'b'], syntaxHint: '{{option:a|b}}' },
  { id: 'optional', label: MARKDOWN_EDITOR_COPY.presetOptional, kind: 'optional', sampleName: 'notes', syntaxHint: '{{notes?}}' },
  { id: 'directory', label: MARKDOWN_EDITOR_COPY.presetDirectory, kind: 'required', format: 'directory', sampleName: 'dir', syntaxHint: '{{dir@directory}}' },
  { id: 'file', label: MARKDOWN_EDITOR_COPY.presetFile, kind: 'required', format: 'file', sampleName: 'file', syntaxHint: '{{file@file}}' },
  { id: 'model', label: MARKDOWN_EDITOR_COPY.presetModel, kind: 'required', format: 'model', sampleName: 'model', syntaxHint: '{{model@model}}' },
  { id: 'node', label: MARKDOWN_EDITOR_COPY.presetNode, kind: 'required', format: 'node', sampleName: 'node', syntaxHint: '{{node@node}}' },
  { id: 'profile', label: MARKDOWN_EDITOR_COPY.presetProfile, kind: 'required', format: 'profile', sampleName: 'profile', syntaxHint: '{{profile@profile}}' },
] as const

export function findTemplateSlotPreset(id: string): TemplateSlotPresetDescriptor {
  return TEMPLATE_SLOT_PRESETS.find((item) => item.id === id) ?? TEMPLATE_SLOT_PRESETS[0]!
}

/** Filter slot presets to base slots plus typed `@format` presets in `allowedFormats` (when provided). */
export function filterTemplateSlotPresets(
  allowedFormats?: ReadonlyArray<TemplateSlotFormat>,
): ReadonlyArray<TemplateSlotPresetDescriptor> {
  if (allowedFormats === undefined) return TEMPLATE_SLOT_PRESETS
  const allowed = new Set<TemplateSlotFormat>(allowedFormats)
  return TEMPLATE_SLOT_PRESETS.filter(
    (preset) => preset.format === undefined || allowed.has(preset.format),
  )
}

/** Build the quick-pick canonical token for a preset (`{{input}}`, `{{dir@directory}}`, etc.). */
export function buildPresetQuickToken(preset: TemplateSlotPresetDescriptor): string {
  return (
    formatTemplateSlotToken({
      name: preset.sampleName,
      kind: preset.kind,
      ...(preset.format !== undefined ? { format: preset.format } : {}),
      ...(preset.sampleDefault !== undefined ? { defaultValue: preset.sampleDefault } : {}),
      ...(preset.sampleOptions !== undefined ? { options: preset.sampleOptions } : {}),
    }) ?? preset.syntaxHint
  )
}

/** Build a validated canonical `{{...}}` token from interactive builder form inputs. */
export function buildCustomSlotToken(params: {
  presetId: TemplateSlotPresetId
  name: string
  defaultValue: string
  enumOptionsText: string
}): string | null {
  const preset = findTemplateSlotPreset(params.presetId)
  const trimmedName = params.name.trim()
  if (trimmedName === '') return null

  if (preset.kind === 'enum') {
    return formatTemplateSlotToken({
      name: trimmedName,
      kind: 'enum',
      options: params.enumOptionsText.split('|'),
    })
  }

  if (preset.kind === 'default') {
    return formatTemplateSlotToken({
      name: trimmedName,
      kind: 'default',
      ...(preset.format !== undefined ? { format: preset.format } : {}),
      defaultValue: params.defaultValue,
    })
  }

  return formatTemplateSlotToken({
    name: trimmedName,
    kind: preset.kind,
    ...(preset.format !== undefined ? { format: preset.format } : {}),
  })
}

/**
 * Returns `true` when `textBeforeCursor` ends with a standalone unclosed `{{` opener
 * (ignoring GitHub Actions `${{`, Mustache triple braces `{{{`, and an opener whose
 * matching `}}` or `}` already appears ahead on the same line after the cursor).
 */
export function hasTrailingDoubleBraceTrigger(
  textBeforeCursor: string,
  textAfterCursor = '',
): boolean {
  if (!textBeforeCursor.endsWith('{{')) return false
  const prefixIdx = textBeforeCursor.length - 3
  if (prefixIdx >= 0) {
    const prev = textBeforeCursor[prefixIdx]
    if (prev === '$' || prev === '{') return false
  }
  if (textAfterCursor !== '') {
    const newlineIdx = textAfterCursor.search(/[\r\n]/)
    const lineAfter = newlineIdx === -1 ? textAfterCursor : textAfterCursor.slice(0, newlineIdx)
    if (lineAfter.startsWith('}')) return false
    const nextCloseIdx = lineAfter.indexOf('}}')
    if (nextCloseIdx !== -1) {
      const nextOpenIdx = lineAfter.indexOf('{{')
      if (nextOpenIdx === -1 || nextCloseIdx < nextOpenIdx) {
        return false
      }
    }
  }
  return true
}
