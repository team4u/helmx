/**
 * Pure TypeScript contracts for `<MarkdownEditor />`, its lazy loader, and its Headless Milkdown runtime.
 */
import type { GitHubAlertKind } from '../markdown-syntax.js'

export type { GitHubAlertKind }
export type MarkdownHardBreakStyle = 'backslash' | 'newline'
export type MarkdownTableAlignment = 'left' | 'center' | 'right'
export type GitHubAlertLabels = Readonly<Record<GitHubAlertKind, string>>
export type HljsTokenKind =
  | 'comment' | 'keyword' | 'title' | 'type' | 'string'
  | 'variable' | 'number' | 'muted' | 'addition' | 'deletion'

export interface MarkdownEditorTableState {
  readonly inTable: boolean
  readonly inHeaderRow: boolean
  readonly rowCount: number
  readonly colCount: number
  readonly alignment: MarkdownTableAlignment
}

export interface CodeHighlightSpan {
  readonly from: number
  readonly to: number
  readonly token: HljsTokenKind
  readonly className: string
}

export interface MarkdownFindMatchState {
  readonly count: number
  readonly activeIndex: number
}

export interface MarkdownFindQuery {
  readonly query: string
  readonly matchCase: boolean
}

export interface MarkdownEditorLinkContext {
  readonly href: string | null
  readonly text: string
  readonly hasSelection: boolean
}

export interface MarkdownSetLinkOptions {
  readonly text?: string
  readonly replaceText?: boolean
}

export interface MarkdownEditorActiveState {
  headingLevel: 0 | 1 | 2 | 3
  bold: boolean
  italic: boolean
  strike: boolean
  inlineCode: boolean
  codeBlock: boolean
  codeBlockLanguage: string
  bulletList: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  linkHref: string | null
  table: MarkdownEditorTableState | null
}

export interface MarkdownEditorCursorContext {
  textBeforeCursor: string
  textAfterCursor?: string
  hasSelection?: boolean
  /** True only when the active selection spans non-whitespace text (false for atom NodeSelection). */
  hasTextSelection?: boolean
  isAtDocStart: boolean
  isAtDocEnd: boolean
  inStructuredBlock: boolean
}

export interface MarkdownEditorResolvedImage {
  url: string
  mime?: string
  dispose?: () => void
}

export interface CodeLanguagePickerRequest {
  anchorEl: HTMLElement
  pos: number | undefined
  language: string
}

export interface CodeBlockLabels {
  enableWrap: string
  disableWrap: string
  copy: string
  copied: string
  editCode: string
  collapseCode: string
  selectLanguage: string
}

export interface CodeBlockPreviewSlot {
  readonly id: string
  readonly container: HTMLElement
  readonly language: string
  readonly code: string
}

export interface MarkdownSerializationOptions {
  promptSafe?: boolean
  hardBreakStyle?: MarkdownHardBreakStyle
  preserveTrailingNewline?: boolean
}

export interface MarkdownControlAttributes {
  controlId?: string
  ariaLabel?: string
  ariaDescribedBy?: string
  ariaInvalid?: boolean
  ariaRequired?: boolean
}

export interface MarkdownWysiwygEditorOptions extends MarkdownControlAttributes {
  container: HTMLElement
  initialMarkdown: string
  editable?: boolean
  documentShortcuts?: boolean
  placeholder?: string
  promptSafe?: boolean
  hardBreakStyle?: MarkdownHardBreakStyle
  highlightTemplateSlots?: boolean
  codeBlockLabels?: CodeBlockLabels
  alertLabels?: GitHubAlertLabels
  hasCodeBlockPreview?: (language: string) => boolean
  onCodeBlockPreviewSlotsChange?: (slots: ReadonlyArray<CodeBlockPreviewSlot>) => void
  signal?: AbortSignal
  onUserMarkdownChange: (markdown: string) => void
  onSelectionChange?: (state: MarkdownEditorActiveState) => void
  onCursorContextChange?: (ctx: MarkdownEditorCursorContext) => void
  onKeyDown?: (event: KeyboardEvent, ctx: MarkdownEditorCursorContext) => boolean | void
  onRequestCodeLanguagePicker?: (req: CodeLanguagePickerRequest) => void
  onRequestLinkPopover?: () => boolean | void
  onRequestFind?: (options?: { replace?: boolean }) => boolean | void
  onFindMatchChange?: (state: MarkdownFindMatchState) => void
  onSave?: () => void
  onLinkClick?: (href: string, event: MouseEvent) => void
  resolveImageSrc?: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>
}

export interface MarkdownSetOptions {
  /** Keep the caret near its current document offset instead of jumping to the end. */
  preserveSelection?: boolean
}

export interface MarkdownEditorFocusPoint {
  readonly clientX: number
  readonly clientY: number
}

export interface MarkdownEditorFocusPointOptions {
  /** Avoid placing the caret inside preview-capable code blocks (e.g. Mermaid). */
  readonly avoidCodeBlockPreview?: boolean
}

export interface MarkdownWysiwygEditorInstance {
  toggleHeading: (level: 1 | 2 | 3) => void
  toggleBold: () => void
  toggleItalic: () => void
  toggleStrike: () => void
  toggleInlineCode: () => void
  insertCodeBlock: (language?: string) => void
  insertCodeBlockWithLanguagePicker: () => void
  exitCodeBlock: () => boolean
  setCodeBlockLanguage: (pos: number | undefined, language: string) => void
  toggleBulletList: () => void
  toggleOrderedList: () => void
  toggleTaskList: () => void
  toggleTaskItemChecked: () => boolean
  toggleBlockquote: () => void
  insertAlert: (kind: GitHubAlertKind) => void
  insertHr: () => void
  setLink: (href: string, options?: MarkdownSetLinkOptions) => void
  getLinkContext: () => MarkdownEditorLinkContext
  getSelectedText: () => string
  setFindQuery: (params: MarkdownFindQuery & { readonly reveal?: boolean }) => MarkdownFindMatchState
  findNextMatch: () => MarkdownFindMatchState
  findPrevMatch: () => MarkdownFindMatchState
  replaceCurrentMatch: (replacement: string) => MarkdownFindMatchState
  replaceAllMatches: (replacement: string) => { readonly replaced: number; readonly state: MarkdownFindMatchState }
  clearFind: () => void
  insertImage: (attrs: { src: string; alt?: string; title?: string }) => void
  insertLink: (attrs: { href: string; text: string; replaceBefore?: number }) => void
  insertTable: (rows?: number, cols?: number) => void
  addTableRowBefore: () => boolean
  addTableRowAfter: () => boolean
  deleteTableRow: () => boolean
  addTableColBefore: () => boolean
  addTableColAfter: () => boolean
  deleteTableCol: () => boolean
  setTableColumnAlignment: (alignment: MarkdownTableAlignment) => boolean
  deleteTable: () => boolean
  undo: () => void
  redo: () => void
  setEditable: (editable: boolean) => void
  setPlaceholder: (placeholder: string | undefined) => void
  setHighlightTemplateSlots: (enabled: boolean) => void
  setCodeBlockLabels: (labels: CodeBlockLabels) => void
  setAlertLabels: (labels: GitHubAlertLabels) => void
  refreshCodeBlockPreviews: () => void
  setControlAttributes: (attrs: MarkdownControlAttributes) => void
  setMarkdown: (next: string, options?: MarkdownSetOptions) => void
  applyMarkdownEdit: (next: string) => void
  getCursorContext: () => MarkdownEditorCursorContext
  replaceBeforeCursor: (deleteChars: number, insertText: string) => void
  insertText: (fragment: string) => void
  replaceAllPlainText: (text: string) => void
  focus: (pos?: 'start' | 'end') => void
  focusTrailingParagraph: () => boolean
  focusAtPoint: (point: MarkdownEditorFocusPoint, options?: MarkdownEditorFocusPointOptions) => boolean
  /** Map a DOM `Range` inside the live editor DOM to a ProseMirror text selection and refocus without scrolling. */
  selectDomRange: (range: Range) => boolean
  getActiveState: () => MarkdownEditorActiveState
  getMarkdown: () => string
  destroy: () => void
}

export interface MarkdownEditorRuntime {
  createMarkdownWysiwygEditor: (options: MarkdownWysiwygEditorOptions) => Promise<MarkdownWysiwygEditorInstance>
}

export type MarkdownEditorImporter = () => Promise<MarkdownEditorRuntime>

export interface MarkdownEditorLoader {
  load: () => Promise<MarkdownEditorRuntime>
  reset: () => void
}
