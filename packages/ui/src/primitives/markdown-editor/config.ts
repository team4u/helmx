/**
 * Consolidated configuration for `<MarkdownEditor />`, `<CodeLanguagePicker />`, and `<TemplateSlotInserter />`
 * (zero React / DOM dependencies; Fast Refresh safe).
 */
import {
  formatShortcutDisplay, formatTemplateSlotToken, isApplePlatform,
  type LocalizedText, type TemplateSlotFormat, type TemplateSlotKind,
} from '@helmx/protocol/browser'
import type { HelmxIconName } from '../../icons.js'
import { GITHUB_ALERT_ICONS } from '../markdown-syntax.js'
import type {
  GitHubAlertKind, MarkdownEditorActiveState, MarkdownEditorCursorContext, MarkdownFindMatchState, MarkdownWysiwygEditorInstance,
} from './types.js'

export const EMPTY_ACTIVE_STATE: MarkdownEditorActiveState = Object.freeze({
  headingLevel: 0, bold: false, italic: false, strike: false, inlineCode: false,
  codeBlock: false, codeBlockLanguage: '', bulletList: false, orderedList: false,
  taskList: false, blockquote: false, linkHref: null, table: null,
})
export const EMPTY_FIND_MATCH_STATE: MarkdownFindMatchState = Object.freeze({ count: 0, activeIndex: -1 })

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
  fallbackBody: { en: 'The WYSIWYG runtime failed to initialize. You can continue editing safely in Markdown Source mode.', 'zh-CN': '所见即所得编辑器初始化失败，你仍可在 Markdown 源码模式下安全编辑。' },
  insertVariable: { en: 'Insert variable', 'zh-CN': '插入变量' },
  insertVariableSubtitle: { en: 'Insert a typed {{...}} template slot at the cursor', 'zh-CN': '在光标处插入结构化 {{...}} 模板变量槽位' },
  presetLabel: { en: 'Slot type', 'zh-CN': '变量类型' },
  variableNameLabel: { en: 'Variable name', 'zh-CN': '变量名称' },
  variableNamePlaceholder: { en: 'e.g. topic, target_dir', 'zh-CN': '例如：主题、目标目录' },
  defaultValueLabel: { en: 'Default value', 'zh-CN': '默认值' },
  defaultValuePlaceholder: { en: 'Initial value', 'zh-CN': '初始默认值' },
  enumOptionsLabel: { en: 'Options (|-separated)', 'zh-CN': '候选项（| 分隔）' },
  enumOptionsPlaceholder: { en: 'opt1|opt2|opt3', 'zh-CN': '选项一|选项二|选项三' },
  previewLabel: { en: 'Preview', 'zh-CN': '预览' },
  invalidSlotHint: { en: 'Enter a valid variable name (and at least 2 options for Enum)', 'zh-CN': '请输入合法变量名（单选枚举需至少 2 个非空选项）' },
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
  slashMenuTitle: { en: 'Insert', 'zh-CN': '插入' },
  slashMenuHint: { en: 'Type to filter', 'zh-CN': '输入关键词筛选' },
  slashMenuAria: { en: 'Insert commands', 'zh-CN': '插入命令列表' },
  slashGroupBlocks: { en: 'Blocks', 'zh-CN': '内容块' },
  slashGroupCallouts: { en: 'Callouts', 'zh-CN': '提示框' },
  slashTable: { en: 'Table', 'zh-CN': '表格' },
  slashTableDesc: { en: '3×3 Markdown table', 'zh-CN': '3×3 Markdown 表格' },
  alertNote: { en: 'Note', 'zh-CN': '说明' },
  alertTip: { en: 'Tip', 'zh-CN': '提示' },
  alertImportant: { en: 'Important', 'zh-CN': '重要' },
  alertWarning: { en: 'Warning', 'zh-CN': '警告' },
  alertCaution: { en: 'Caution', 'zh-CN': '警示' },
  slashAlertNote: { en: 'Note', 'zh-CN': '说明 (Note)' },
  slashAlertNoteDesc: { en: 'Useful context or background', 'zh-CN': '补充背景或说明' },
  slashAlertTip: { en: 'Tip', 'zh-CN': '提示 (Tip)' },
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
export const MARKDOWN_TOOLBAR_LINK_SHORTCUT = 'Mod+Shift+K' as const

export interface EditorShortcutKeyEventLike {
  readonly key: string; readonly code?: string
  readonly metaKey: boolean; readonly ctrlKey: boolean; readonly altKey?: boolean; readonly shiftKey?: boolean
}

export const isStrictModModifier = (event: Pick<EditorShortcutKeyEventLike, 'metaKey' | 'ctrlKey'>, apple: boolean = isApplePlatform()): boolean =>
  apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey

export function resolveEditorShortcutKeyLower(event: Pick<EditorShortcutKeyEventLike, 'key' | 'code'>): string {
  const code = event.code ?? ''
  if (event.key === 'Process' || event.key.length !== 1 || event.key.charCodeAt(0) > 127) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase()
    if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  }
  return event.key.toLowerCase()
}

export function formatMarkdownToolbarTooltip(label: string, shortcut?: string, options?: { apple?: boolean }): string {
  if (!shortcut?.trim()) return label
  const formatted = formatShortcutDisplay(shortcut, options)
  return formatted !== '' ? `${label} (${formatted})` : label
}

function rankPrefixThenSubstring<T>(items: ReadonlyArray<T>, query: string, getTerms: (item: T) => ReadonlyArray<string>): T[] {
  const prefix: T[] = []
  const sub: T[] = []
  for (const item of items) {
    const terms = getTerms(item)
    if (terms.some((term) => term.startsWith(query))) prefix.push(item)
    else if (terms.some((term) => term.includes(query))) sub.push(item)
  }
  return [...prefix, ...sub]
}

// ---- Declarative WYSIWYG toolbar configuration ----

interface MarkdownToolbarAction {
  readonly id: string
  readonly labelKey: MarkdownEditorCopyKey
  readonly icon: HelmxIconName
  readonly shortcut?: string
  readonly danger?: boolean
  readonly isActive?: (state: MarkdownEditorActiveState) => boolean
  readonly isDisabled?: (state: MarkdownEditorActiveState) => boolean
  readonly run: (editor: MarkdownWysiwygEditorInstance) => void
}

export type MarkdownToolbarItemSpec = MarkdownToolbarAction | { kind: 'link' | 'upload' }

const act = (
  id: string, labelKey: MarkdownEditorCopyKey, icon: HelmxIconName,
  run: (ed: MarkdownWysiwygEditorInstance) => void, isActive?: (s: MarkdownEditorActiveState) => boolean, shortcut?: string,
): MarkdownToolbarAction => ({ id, labelKey, icon, run, isActive, shortcut })

/** Inline tools follow the selection when the main toolbar only displays blocks. */
export const INLINE_ACTIONS = [
  act('bold', 'bold', 'bold', (e) => e.toggleBold(), (s) => s.bold, 'Mod+B'),
  act('italic', 'italic', 'italic', (e) => e.toggleItalic(), (s) => s.italic, 'Mod+I'),
  act('strike', 'strike', 'strikethrough', (e) => e.toggleStrike(), (s) => s.strike),
  act('inline-code', 'inlineCode', 'code', (e) => e.toggleInlineCode(), (s) => s.inlineCode, 'Mod+E'),
]

export const MARKDOWN_TOOLBAR_GROUPS: readonly (readonly MarkdownToolbarItemSpec[])[] = [
  [
    act('h1', 'heading1', 'heading-1', (e) => e.toggleHeading(1), (s) => s.headingLevel === 1),
    act('h2', 'heading2', 'heading-2', (e) => e.toggleHeading(2), (s) => s.headingLevel === 2),
    act('h3', 'heading3', 'heading-3', (e) => e.toggleHeading(3), (s) => s.headingLevel === 3),
  ],
  [
    ...INLINE_ACTIONS,
    act('codeBlock', 'codeBlock', 'file-code', (e) => e.insertCodeBlock(), (s) => s.codeBlock),
  ],
  [
    act('bulletList', 'bulletList', 'list', (e) => e.toggleBulletList(), (s) => s.bulletList),
    act('orderedList', 'orderedList', 'list-ordered', (e) => e.toggleOrderedList(), (s) => s.orderedList),
    act('taskList', 'taskList', 'check-square', (e) => e.toggleTaskList(), (s) => s.taskList),
    act('blockquote', 'blockquote', 'quote', (e) => e.toggleBlockquote(), (s) => s.blockquote),
    act('horizontalRule', 'horizontalRule', 'minus', (e) => e.insertHr()),
    { kind: 'link' },
    act('table', 'table', 'table', (e) => e.insertTable()),
    { kind: 'upload' },
  ],
  [
    act('undo', 'undo', 'rotate-ccw', (e) => e.undo(), undefined, 'Mod+Z'),
    act('redo', 'redo', 'rotate-cw', (e) => e.redo(), undefined, 'Mod+Shift+Z'),
  ],
]

export const BLOCK_TOOLBAR_GROUPS = MARKDOWN_TOOLBAR_GROUPS.map(group => group.filter(item =>
  'kind' in item ? item.kind !== 'link' : !INLINE_ACTIONS.includes(item),
))

// ---- Document slash-command catalog & strict empty-line trigger ----

export type MarkdownSlashCommandGroup = 'blocks' | 'callouts'

export interface MarkdownEditorSlashCommand {
  readonly id: string
  readonly label: LocalizedText
  readonly description?: LocalizedText
  readonly icon: HelmxIconName
  readonly keywords?: ReadonlyArray<string>
  /** Called after the editor consumes the slash query at the caret. */
  readonly onSelect: () => void
}

export interface MarkdownSlashCommandSpec extends Omit<MarkdownEditorSlashCommand, 'onSelect'> {
  readonly group: MarkdownSlashCommandGroup
  readonly alertKind?: GitHubAlertKind
  readonly requiresUpload?: boolean
  readonly onSelect?: () => void
}

const MARKDOWN_SLASH_COMMANDS: ReadonlyArray<MarkdownSlashCommandSpec> = [
  { id: 'table', group: 'blocks', label: MARKDOWN_EDITOR_COPY.slashTable, description: MARKDOWN_EDITOR_COPY.slashTableDesc, icon: 'table', keywords: ['table', 'grid', 'tbl', '表格', '表'] },
  { id: 'code-block', group: 'blocks', label: MARKDOWN_EDITOR_COPY.slashCodeBlock, description: MARKDOWN_EDITOR_COPY.slashCodeBlockDesc, icon: 'file-code', keywords: ['code', 'codeblock', 'fence', 'snippet', '代码', '代码块'] },
  { id: 'mermaid', group: 'blocks', label: MARKDOWN_EDITOR_COPY.slashMermaid, description: MARKDOWN_EDITOR_COPY.slashMermaidDesc, icon: 'workflow', keywords: ['mermaid', 'diagram', 'chart', 'flowchart', 'sequence', '图表', '流程图', '时序图'] },
  { id: 'upload', group: 'blocks', label: MARKDOWN_EDITOR_COPY.slashUpload, description: MARKDOWN_EDITOR_COPY.slashUploadDesc, icon: 'paperclip', requiresUpload: true, keywords: ['upload', 'image', 'img', 'file', 'attachment', '附件', '图片', '上传'] },
  { id: 'alert-note', group: 'callouts', label: MARKDOWN_EDITOR_COPY.slashAlertNote, description: MARKDOWN_EDITOR_COPY.slashAlertNoteDesc, icon: GITHUB_ALERT_ICONS.note, alertKind: 'note', keywords: ['note', 'callout', 'alert', 'info', '提示', '说明', '注释'] },
  { id: 'alert-tip', group: 'callouts', label: MARKDOWN_EDITOR_COPY.slashAlertTip, description: MARKDOWN_EDITOR_COPY.slashAlertTipDesc, icon: GITHUB_ALERT_ICONS.tip, alertKind: 'tip', keywords: ['tip', 'callout', 'alert', '技巧', '建议'] },
  { id: 'alert-important', group: 'callouts', label: MARKDOWN_EDITOR_COPY.slashAlertImportant, description: MARKDOWN_EDITOR_COPY.slashAlertImportantDesc, icon: GITHUB_ALERT_ICONS.important, alertKind: 'important', keywords: ['important', 'callout', 'alert', '重要'] },
  { id: 'alert-warning', group: 'callouts', label: MARKDOWN_EDITOR_COPY.slashAlertWarning, description: MARKDOWN_EDITOR_COPY.slashAlertWarningDesc, icon: GITHUB_ALERT_ICONS.warning, alertKind: 'warning', keywords: ['warning', 'warn', 'callout', 'alert', '警告', '注意'] },
  { id: 'alert-caution', group: 'callouts', label: MARKDOWN_EDITOR_COPY.slashAlertCaution, description: MARKDOWN_EDITOR_COPY.slashAlertCautionDesc, icon: GITHUB_ALERT_ICONS.caution, alertKind: 'caution', keywords: ['caution', 'danger', 'callout', 'alert', '危险', '警示'] },
] as const

const EMPTY_LINE_SLASH_RE = /^\/([^\s/]*)$/

export function extractSlashCommandQuery(ctx: MarkdownEditorCursorContext): string | null {
  if (ctx.hasSelection === true || ctx.inStructuredBlock) return null
  const after = ctx.textAfterCursor ?? ''
  const nextNl = after.indexOf('\n')
  if ((nextNl === -1 ? after : after.slice(0, nextNl)).trim() !== '') return null
  const lastNl = ctx.textBeforeCursor.lastIndexOf('\n')
  return EMPTY_LINE_SLASH_RE.exec(lastNl === -1 ? ctx.textBeforeCursor : ctx.textBeforeCursor.slice(lastNl + 1))?.[1] ?? null
}

export function filterMarkdownSlashCommands(rawQuery: string, options?: { allowUpload?: boolean; additionalCommands?: ReadonlyArray<MarkdownEditorSlashCommand> }): ReadonlyArray<MarkdownSlashCommandSpec> {
  const builtins = MARKDOWN_SLASH_COMMANDS.filter((item) => !item.requiresUpload || options?.allowUpload === true)
  const extra = options?.additionalCommands?.map((item): MarkdownSlashCommandSpec => ({ ...item, group: 'blocks' })) ?? []
  const base = [...extra, ...builtins]
  const q = rawQuery.trim().toLowerCase()
  return q === '' ? base : rankPrefixThenSubstring(base, q, (item) => [
    item.id,
    ...(typeof item.label === 'string' ? [item.label] : Object.values(item.label)),
    ...(item.keywords ?? []),
  ].map((term) => term.toLowerCase()))
}

// ---- Code block language catalog & search filter ----

export interface CodeLanguageOption { readonly value: string; readonly label: string; readonly aliases?: ReadonlyArray<string> }
export interface FilteredCodeLanguages { readonly items: ReadonlyArray<CodeLanguageOption>; readonly customCandidate: string | null }

const langOpt = (value: string, label = value, ...aliases: string[]): CodeLanguageOption =>
  aliases.length > 0 ? { value, label, aliases } : { value, label }

export const CODE_BLOCK_LANGUAGE_OPTIONS: ReadonlyArray<CodeLanguageOption> = [
  langOpt('', 'plain text', 'text', 'plaintext', 'txt', 'none'), langOpt('mermaid', 'mermaid', 'diagram', 'flowchart'),
  langOpt('typescript', 'typescript', 'ts', 'mts', 'cts'), langOpt('tsx', 'tsx', 'react-ts'),
  langOpt('javascript', 'javascript', 'js', 'mjs', 'cjs'), langOpt('jsx', 'jsx', 'react-js'),
  langOpt('python', 'python', 'py'), langOpt('bash', 'bash', 'sh', 'shell', 'zsh'),
  langOpt('json', 'json', 'jsonc'), langOpt('yaml', 'yaml', 'yml'), langOpt('markdown', 'markdown', 'md'),
  langOpt('sql', 'sql', 'postgres', 'sqlite', 'mysql'), langOpt('html', 'html', 'htm', 'vue', 'svelte', 'astro', 'svg'),
  langOpt('xml'), langOpt('css'), langOpt('scss', 'scss', 'less'), langOpt('go', 'go', 'golang'),
  langOpt('rust', 'rust', 'rs'), langOpt('java'), langOpt('kotlin', 'kotlin', 'kt'), langOpt('swift'),
  langOpt('c', 'c', 'h'), langOpt('cpp', 'cpp', 'c++', 'hpp', 'cc'), langOpt('csharp', 'csharp', 'cs', 'c#'),
  langOpt('php'), langOpt('ruby', 'ruby', 'rb'), langOpt('lua'), langOpt('toml'),
  langOpt('ini', 'ini', 'properties', 'conf'), langOpt('diff', 'diff', 'patch'),
  langOpt('dockerfile', 'dockerfile', 'docker'), langOpt('protobuf', 'protobuf', 'proto'),
  langOpt('nginx', 'nginx', 'nginxconf'), langOpt('powershell', 'powershell', 'ps1', 'pwsh'),
  langOpt('graphql', 'graphql', 'gql'), langOpt('makefile', 'makefile', 'make', 'mk'),
  langOpt('cmake'), langOpt('dart'), langOpt('elixir', 'elixir', 'ex', 'exs'),
  langOpt('groovy', 'groovy', 'gradle'), langOpt('nix'), langOpt('scala'), langOpt('perl', 'perl', 'pl'), langOpt('r'), langOpt('wasm'),
] as const

const CUSTOM_LANGUAGE_ID_RE = /^[a-z0-9][a-z0-9_+#.-]{0,31}$/i

export function filterCodeBlockLanguages(rawQuery: string): FilteredCodeLanguages {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return { items: CODE_BLOCK_LANGUAGE_OPTIONS, customCandidate: null }
  const items = rankPrefixThenSubstring(CODE_BLOCK_LANGUAGE_OPTIONS, q, (o) => [
    o.value.toLowerCase(), o.label.toLowerCase(), ...(o.aliases ?? []).map((a) => a.toLowerCase()),
  ])
  const hasExact = CODE_BLOCK_LANGUAGE_OPTIONS.some(
    (o) => o.value.toLowerCase() === q || (o.value === '' && (q === 'text' || q === 'plain' || q === 'plaintext')),
  )
  return { items, customCandidate: !hasExact && CUSTOM_LANGUAGE_ID_RE.test(q) ? q : null }
}

// ---- Template slot presets & `{{` trigger detector ----

export type TemplateSlotPresetId = 'required' | 'default' | 'enum' | 'optional' | 'directory' | 'file' | 'model' | 'node' | 'profile'
export interface TemplateSlotPresetDescriptor {
  readonly id: TemplateSlotPresetId; readonly label: LocalizedText; readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat; readonly sampleName: string; readonly sampleDefault?: string
  readonly sampleOptions?: ReadonlyArray<string>; readonly syntaxHint: string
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

export const findTemplateSlotPreset = (id: string): TemplateSlotPresetDescriptor =>
  TEMPLATE_SLOT_PRESETS.find((item) => item.id === id) ?? TEMPLATE_SLOT_PRESETS[0]!

export function filterTemplateSlotPresets(allowedFormats?: ReadonlyArray<TemplateSlotFormat>): ReadonlyArray<TemplateSlotPresetDescriptor> {
  if (allowedFormats === undefined) return TEMPLATE_SLOT_PRESETS
  const allowed = new Set<TemplateSlotFormat>(allowedFormats)
  return TEMPLATE_SLOT_PRESETS.filter((p) => p.format === undefined || allowed.has(p.format))
}

export function buildPresetQuickToken(preset: TemplateSlotPresetDescriptor): string {
  return formatTemplateSlotToken({
    name: preset.sampleName, kind: preset.kind,
    ...(preset.format !== undefined ? { format: preset.format } : {}),
    ...(preset.sampleDefault !== undefined ? { defaultValue: preset.sampleDefault } : {}),
    ...(preset.sampleOptions !== undefined ? { options: preset.sampleOptions } : {}),
  }) ?? preset.syntaxHint
}

export function buildCustomSlotToken(params: { presetId: TemplateSlotPresetId; name: string; defaultValue: string; enumOptionsText: string }): string | null {
  const preset = findTemplateSlotPreset(params.presetId)
  const name = params.name.trim()
  if (name === '') return null
  if (preset.kind === 'enum') return formatTemplateSlotToken({ name, kind: 'enum', options: params.enumOptionsText.split('|') })
  return formatTemplateSlotToken({
    name, kind: preset.kind,
    ...(preset.format !== undefined ? { format: preset.format } : {}),
    ...(preset.kind === 'default' ? { defaultValue: params.defaultValue } : {}),
  })
}

export function hasTrailingDoubleBraceTrigger(textBeforeCursor: string, textAfterCursor = ''): boolean {
  if (!textBeforeCursor.endsWith('{{')) return false
  const prev = textBeforeCursor[textBeforeCursor.length - 3]
  if (prev === '$' || prev === '{') return false
  if (textAfterCursor !== '') {
    const nl = textAfterCursor.search(/[\r\n]/)
    const lineAfter = nl === -1 ? textAfterCursor : textAfterCursor.slice(0, nl)
    if (lineAfter.startsWith('}')) return false
    const nextClose = lineAfter.indexOf('}}')
    if (nextClose !== -1) {
      const nextOpen = lineAfter.indexOf('{{')
      if (nextOpen === -1 || nextClose < nextOpen) return false
    }
  }
  return true
}
