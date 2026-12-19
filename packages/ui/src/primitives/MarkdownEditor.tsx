/**
 * Unified Headless Milkdown WYSIWYG + Markdown Source editor primitive (`@helmx/ui`).
 * Supports `document`, `field` (default), and `composer` variants (Fast Refresh compliant).
 */
import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  Fragment, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState,
  type AriaAttributes, type CSSProperties, type ChangeEvent, type ClipboardEvent,
  type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import type { TemplateSlotFormat } from '@helmx/protocol/browser'
import type { HelmxIconName } from '../icons.js'
import { Callout } from '../callout.js'
import { joinClass } from '../join-class.js'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { Button, IconButton } from './Button.js'
import { useFieldControlProps } from './field-context.js'
import { Input, Textarea } from './Input.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from './keep-alive-context.js'
import { LoadingState } from './FeedbackPrimitives.js'
import { composeMarkdownWithFrontmatter, extractMarkdownFrontmatter } from './markdown-frontmatter-model.js'
import { Popover, PopoverAnchor, PopoverContent, PopoverPortal, PopoverTrigger } from './Popover.js'
import { SegmentedControl } from './Tabs.js'
import { TemplateSlotBuilderPopover, TemplateSlotQuickPick } from './TemplateSlotInserter.js'
import { MarkdownSlashMenu } from './MarkdownSlashMenu.js'
import { MarkdownFindBar } from './MarkdownFindBar.js'
import type { CompletionPopoverMeasurable, CompletionPopoverRectLike } from './CompletionPopoverShell.js'
import { CodeLanguagePicker } from './CodeLanguagePicker.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'
import { useListKeyboardNav, type UseListKeyboardNavResult } from './use-list-keyboard-nav.js'
import { SelectionAskBar, type SelectionAskAction, type SelectionAnchorRect } from './SelectionAskBar.js'
import { useSelectionAsk, type SelectionAskExtracted } from './use-selection-ask.js'
import {
  MARKDOWN_EDITOR_COPY, MARKDOWN_TOOLBAR_GROUPS, MARKDOWN_TOOLBAR_LINK_SHORTCUT,
  buildPresetQuickToken, extractSlashCommandQuery, filterMarkdownSlashCommands,
  filterTemplateSlotPresets, formatMarkdownToolbarTooltip, hasTrailingDoubleBraceTrigger,
  isStrictModModifier, resolveEditorShortcutKeyLower,
  type MarkdownEditorCopyKey, type MarkdownEditorSlashCommand, type MarkdownSlashCommandSpec, type MarkdownToolbarGroupSpec,
} from './markdown-editor/config.js'
import {
  extractFindSeedFromSelection, findClosestMatchIndex, findLiteralRangesInText,
  replaceAllInPlainText, stepMatchIndex,
} from './markdown-editor/find-replace.js'
import { applyInlineMarkToSource, applyLinkToSource, resolveEditorKeyIntent } from './markdown-editor/keymap.js'
import { useMarkdownEditorHost } from './markdown-editor/host-context.js'
import {
  defaultMarkdownEditorLoader,
  type CodeBlockLabels, type CodeBlockPreviewSlot, type CodeLanguagePickerRequest, type GitHubAlertLabels,
  type MarkdownEditorActiveState, type MarkdownEditorCursorContext, type MarkdownEditorFocusPoint,
  type MarkdownEditorFocusPointOptions, type MarkdownEditorLoader, type MarkdownEditorResolvedImage,
  type MarkdownEditorTableState, type MarkdownFindMatchState, type MarkdownHardBreakStyle,
  type MarkdownWysiwygEditorInstance,
} from './markdown-editor/loader.js'

export type MarkdownEditorVariant = 'document' | 'field' | 'composer'
export type MarkdownEditorMode = 'wysiwyg' | 'source'
/**
 * `'full'` exposes every toolbar item; `'blocks'` keeps block-level tools and history only,
 * leaving inline marks and links to the selection bar (`enableSelectionBar`) and shortcuts.
 */
export type MarkdownEditorToolbarLayout = 'full' | 'blocks'

export interface MarkdownEditorKeyContext extends MarkdownEditorCursorContext {
  mode: MarkdownEditorMode
}

export interface MarkdownEditorHandle {
  focus: (pos?: 'start' | 'end') => void
  focusAtPoint: (point: MarkdownEditorFocusPoint, options?: MarkdownEditorFocusPointOptions) => boolean
  /** Map a DOM `Range` inside the live WYSIWYG DOM to a ProseMirror selection and refocus without scrolling; `false` in Source mode or before the runtime is ready. */
  selectDomRange: (range: Range) => boolean
  getCursorContext: () => MarkdownEditorCursorContext
  replaceBeforeCursor: (deleteChars: number, insertText: string) => void
  insertText: (fragment: string) => void
  insertImage: (attrs: { src: string; alt?: string; title?: string }) => void
  insertLink: MarkdownWysiwygEditorInstance['insertLink']
  replaceAllPlainText: (text: string) => void
  applyMarkdownEdit: (next: string) => void
  setCodeBlockLanguage: (pos: number | undefined, language: string) => void
  openFind: (options?: { replace?: boolean }) => boolean
  getActiveState: () => MarkdownEditorActiveState
  getMode: () => MarkdownEditorMode
  setMode: (mode: MarkdownEditorMode) => void
  getMarkdown: () => string
}

export interface MarkdownEditorProps {
  variant?: MarkdownEditorVariant
  value: string
  onChange: (next: string) => void
  defaultMode?: MarkdownEditorMode
  mode?: MarkdownEditorMode
  onModeChange?: (mode: MarkdownEditorMode) => void
  placeholder?: string
  disabled?: boolean
  readOnly?: boolean
  invalid?: boolean
  required?: boolean
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
  'aria-invalid'?: AriaAttributes['aria-invalid']
  className?: string
  minRows?: number
  maxHeight?: number | string
  promptSafe?: boolean
  hardBreakStyle?: MarkdownHardBreakStyle
  highlightTemplateSlots?: boolean
  enableTemplateSlotInserter?: boolean
  enableSlashCommands?: boolean
  additionalSlashCommands?: ReadonlyArray<MarkdownEditorSlashCommand>
  enableFindReplace?: boolean
  templateSlotFormats?: ReadonlyArray<TemplateSlotFormat>
  toolbarVisible?: boolean
  toolbarLayout?: MarkdownEditorToolbarLayout
  /** Show the shared floating selection bar in WYSIWYG mode: inline formatting actions while editable plus "Ask AI" when `onAskSelection` is set. */
  enableSelectionBar?: boolean
  onAskSelection?: (selectionText: string) => void
  askSelectionLabel?: string
  askSelectionTitle?: string
  /** Replaces the default loading indicator inside `.helmx-md-loading` while the WYSIWYG runtime hydrates (e.g. keep the paper body visible). */
  loadingContent?: ReactNode
  allowSourceMode?: boolean
  forceSourceFallback?: boolean
  headerSlot?: ReactNode
  belowEditorSlot?: ReactNode
  footerSlot?: ReactNode
  warningSlot?: ReactNode
  onSave?: () => void
  onLinkClick?: (href: string, event: MouseEvent) => void
  resolveImageSrc?: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>
  onUploadFiles?: (files: File[]) => void | Promise<void>
  uploading?: boolean
  onEditorKeyDown?: (event: KeyboardEvent, ctx: MarkdownEditorKeyContext) => boolean | void
  onCursorContextChange?: (ctx: MarkdownEditorCursorContext) => void
  onReady?: () => void
  loader?: MarkdownEditorLoader
}

interface VariantPreset {
  readonly hardBreakStyle: MarkdownHardBreakStyle
  readonly toolbarVisible: boolean
  readonly supportsFrontmatter: boolean
  readonly slashCommands: boolean
  readonly findReplace: boolean
}

const VARIANT_PRESETS: Record<MarkdownEditorVariant, VariantPreset> = {
  document: { hardBreakStyle: 'backslash', toolbarVisible: true, supportsFrontmatter: true, slashCommands: true, findReplace: true },
  field: { hardBreakStyle: 'backslash', toolbarVisible: true, supportsFrontmatter: true, slashCommands: false, findReplace: false },
  composer: { hardBreakStyle: 'newline', toolbarVisible: false, supportsFrontmatter: false, slashCommands: false, findReplace: false },
}

const INITIAL_ACTIVE_STATE: MarkdownEditorActiveState = {
  headingLevel: 0, bold: false, italic: false, strike: false, inlineCode: false,
  codeBlock: false, codeBlockLanguage: '', bulletList: false, orderedList: false,
  taskList: false, blockquote: false, linkHref: null, table: null,
}
const EMPTY_FIND_STATE: MarkdownFindMatchState = { count: 0, activeIndex: -1 }

interface TableBarItemSpec {
  readonly id: string; readonly icon: HelmxIconName; readonly labelKey: MarkdownEditorCopyKey
  readonly danger?: boolean
  readonly isDisabled?: (table: MarkdownEditorTableState) => boolean
  readonly isActive?: (table: MarkdownEditorTableState) => boolean
  readonly run: (ed: MarkdownWysiwygEditorInstance) => void
}

const TABLE_BAR_GROUPS: ReadonlyArray<ReadonlyArray<TableBarItemSpec>> = [
  [
    { id: 'row-before', icon: 'arrow-up', labelKey: 'tableAddRowBefore', isDisabled: (t) => t.inHeaderRow, run: (e) => e.addTableRowBefore() },
    { id: 'row-after', icon: 'arrow-down', labelKey: 'tableAddRowAfter', run: (e) => e.addTableRowAfter() },
    { id: 'row-del', icon: 'minus', labelKey: 'tableDeleteRow', isDisabled: (t) => t.inHeaderRow, run: (e) => e.deleteTableRow() },
  ],
  [
    { id: 'col-before', icon: 'arrow-left', labelKey: 'tableAddColBefore', run: (e) => e.addTableColBefore() },
    { id: 'col-after', icon: 'arrow-right', labelKey: 'tableAddColAfter', run: (e) => e.addTableColAfter() },
    { id: 'col-del', icon: 'x', labelKey: 'tableDeleteCol', run: (e) => e.deleteTableCol() },
  ],
  [
    { id: 'align-left', icon: 'align-left', labelKey: 'tableAlignLeft', isActive: (t) => t.alignment === 'left', run: (e) => e.setTableColumnAlignment('left') },
    { id: 'align-center', icon: 'align-center', labelKey: 'tableAlignCenter', isActive: (t) => t.alignment === 'center', run: (e) => e.setTableColumnAlignment('center') },
    { id: 'align-right', icon: 'align-right', labelKey: 'tableAlignRight', isActive: (t) => t.alignment === 'right', run: (e) => e.setTableColumnAlignment('right') },
  ],
  [{ id: 'delete', icon: 'trash-2', labelKey: 'tableDelete', danger: true, run: (e) => e.deleteTable() }],
]

interface FrontmatterEditorState {
  active: boolean; rawYaml: string; closeFence: '---' | '...'; hasBom: boolean; lineEnding: '\r\n' | '\n'
}
const INACTIVE_FRONTMATTER: FrontmatterEditorState = { active: false, rawYaml: '', closeFence: '---', hasBom: false, lineEnding: '\n' }

function parseEditorFrontmatter(text: string, enabled: boolean): { frontmatter: FrontmatterEditorState; body: string } {
  const ex = enabled ? extractMarkdownFrontmatter(text) : null
  return ex === null
    ? { frontmatter: INACTIVE_FRONTMATTER, body: text }
    : { frontmatter: { active: true, rawYaml: ex.rawYaml, closeFence: ex.closeFence, hasBom: ex.hasBom, lineEnding: ex.lineEnding }, body: ex.body }
}

const frontmatterStatesEqual = (a: FrontmatterEditorState, b: FrontmatterEditorState): boolean =>
  a.active === b.active && a.rawYaml === b.rawYaml && a.closeFence === b.closeFence && a.hasBom === b.hasBom && a.lineEnding === b.lineEnding

const composeEditorMarkdown = (fm: FrontmatterEditorState, body: string): string =>
  fm.active ? composeMarkdownWithFrontmatter({ rawYaml: fm.rawYaml, body, closeFence: fm.closeFence, hasBom: fm.hasBom, lineEnding: fm.lineEnding }) : body

/** Toolbar items that move into the shared selection bar under `toolbarLayout="blocks"`. */
const SELECTION_BAR_TOOLBAR_ITEM_IDS: ReadonlySet<string> = new Set(['bold', 'italic', 'strike', 'inlineCode'])
const FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const STRUCTURED_SOURCE_LINE_RE = /^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?|\|)/

function computeSourceCursorContext(text: string, selectionStart: number, selectionEnd: number): MarkdownEditorCursorContext {
  const start = Math.max(0, Math.min(selectionStart, text.length))
  const end = Math.max(start, Math.min(selectionEnd, text.length))
  const empty = start === end
  const before = text.slice(0, start)
  const lines = before.split('\n')
  let inFence = false, fenceChar = '', fenceLen = 0
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]!
    if (!inFence) {
      const m = FENCE_LINE_RE.exec(line)
      if (m) { inFence = true; fenceChar = m[1]![0]!; fenceLen = m[1]!.length }
    } else if (new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`).test(line)) {
      inFence = false
    }
  }
  return {
    textBeforeCursor: before, textAfterCursor: text.slice(end),
    hasSelection: !empty, hasTextSelection: !empty && text.slice(start, end).trim() !== '',
    isAtDocStart: empty && start === 0, isAtDocEnd: empty && end === text.length,
    inStructuredBlock: inFence || STRUCTURED_SOURCE_LINE_RE.test(lines[lines.length - 1] ?? ''),
  }
}

const isPlainEscape = (e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean =>
  e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey

const hasDraggedFiles = (dt: DataTransfer | null): boolean =>
  Boolean(dt && ((dt.files && dt.files.length > 0) || (dt.types && Array.from(dt.types).includes('Files'))))

function interceptListMenuKey(
  event: KeyboardEvent, nav: UseListKeyboardNavResult, handlers: { onTab: () => boolean; onEscape: () => void },
): boolean {
  if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End' || event.key === 'Enter') {
    nav.onKeyDown(event)
    return true
  }
  if (event.key === 'Tab') { if (handlers.onTab()) { event.preventDefault(); return true }; return false }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); handlers.onEscape(); return true }
  return false
}

export const MarkdownEditor = React.forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor(props, ref) {
    const {
      variant = 'field', value, onChange, defaultMode = 'wysiwyg', mode: controlledMode, onModeChange,
      placeholder, disabled = false, readOnly = false, invalid, required, id,
      'aria-label': ariaLabelProp, 'aria-describedby': ariaDescribedByProp, 'aria-invalid': ariaInvalidProp,
      className, minRows, maxHeight, promptSafe = false, hardBreakStyle, highlightTemplateSlots = false,
      enableTemplateSlotInserter = false, enableSlashCommands, additionalSlashCommands, enableFindReplace, templateSlotFormats,
      toolbarVisible, toolbarLayout = 'full', allowSourceMode = true, forceSourceFallback = false,
      enableSelectionBar = false, onAskSelection, askSelectionLabel, askSelectionTitle, loadingContent,
      headerSlot, belowEditorSlot, footerSlot, warningSlot,
      onSave, onLinkClick, resolveImageSrc, onUploadFiles, uploading: externalUploading = false,
      onEditorKeyDown, onCursorContextChange, onReady, loader,
    } = props

    const preset = VARIANT_PRESETS[variant]
    const locale = useUiLocale()
    const editorHost = useMarkdownEditorHost()
    const keepAliveBoundary = useKeepAliveBoundary()
    const t = useCallback((key: MarkdownEditorCopyKey) => resolveLocalizedText(MARKDOWN_EDITOR_COPY[key], locale), [locale])

    const fieldProps = useFieldControlProps({ id, required, invalid, 'aria-invalid': ariaInvalidProp, 'aria-describedby': ariaDescribedByProp })
    const resolvedControlId = variant === 'field' ? fieldProps.id : id
    const resolvedRequired = variant === 'field' ? fieldProps.required === true : required === true
    const resolvedInvalid = variant === 'field'
      ? fieldProps['aria-invalid'] === true || fieldProps['aria-invalid'] === 'true'
      : invalid === true || ariaInvalidProp === true || ariaInvalidProp === 'true'
    const resolvedDescribedBy = variant === 'field' ? fieldProps['aria-describedby'] : ariaDescribedByProp
    const resolvedAriaLabel = ariaLabelProp ?? (resolvedControlId === undefined ? t('defaultEditorAriaLabel') : undefined)

    const effectiveHardBreakStyle = hardBreakStyle ?? preset.hardBreakStyle
    const showToolbar = toolbarVisible ?? preset.toolbarVisible
    const canEdit = !disabled && !readOnly
    const toolbarGroups = useMemo<ReadonlyArray<MarkdownToolbarGroupSpec>>(() => toolbarLayout === 'full' ? MARKDOWN_TOOLBAR_GROUPS : MARKDOWN_TOOLBAR_GROUPS.map((group) => ({
      ...group, items: group.items.filter((item) => !(item.kind === 'link' || (item.kind === 'action' && SELECTION_BAR_TOOLBAR_ITEM_IDS.has(item.id)))),
    })).filter((group) => group.items.length > 0), [toolbarLayout])
    const toolbarHasLink = toolbarLayout === 'full'
    const supportsFrontmatter = preset.supportsFrontmatter
    const slashCommandsEnabled = enableSlashCommands ?? preset.slashCommands
    const findReplaceEnabled = enableFindReplace ?? preset.findReplace

    const [frontmatter, setFrontmatter] = useState<FrontmatterEditorState>(() => parseEditorFrontmatter(value, supportsFrontmatter).frontmatter)
    const [uncontrolledMode, setUncontrolledMode] = useState<MarkdownEditorMode>(() =>
      forceSourceFallback ? 'source' : !allowSourceMode ? 'wysiwyg' : defaultMode,
    )
    const [fallbackError, setFallbackError] = useState<string | null>(null)
    const effectiveMode: MarkdownEditorMode = forceSourceFallback ? 'source' : !allowSourceMode && fallbackError === null ? 'wysiwyg' : (controlledMode ?? uncontrolledMode)

    const [editorLoading, setEditorLoading] = useState(false)
    const [editorReadySeq, setEditorReadySeq] = useState(0)
    const [activeState, setActiveState] = useState<MarkdownEditorActiveState>(INITIAL_ACTIVE_STATE)
    const [linkOpen, setLinkOpen] = useState(false)
    const [linkDraft, setLinkDraft] = useState('')
    const [linkTextDraft, setLinkTextDraft] = useState('')
    const [findOpen, setFindOpen] = useState(false)
    const [replaceExpanded, setReplaceExpanded] = useState(false)
    const [findQuery, setFindQuery] = useState('')
    const [replaceDraft, setReplaceDraft] = useState('')
    const [findMatchCase, setFindMatchCase] = useState(false)
    const [wysiwygFindMatch, setWysiwygFindMatch] = useState<MarkdownFindMatchState>(EMPTY_FIND_STATE)
    const [sourceFindActiveIndex, setSourceFindActiveIndex] = useState(-1)
    const [builderOpen, setBuilderOpen] = useState(false)
    const [codeLangPicker, setCodeLangPicker] = useState<CodeLanguagePickerRequest | null>(null)
    const [codePreviewSlots, setCodePreviewSlots] = useState<ReadonlyArray<CodeBlockPreviewSlot>>([])
    const [quickPickOpen, setQuickPickOpen] = useState(false)
    const [slashOpen, setSlashOpen] = useState(false)
    const [slashQuery, setSlashQuery] = useState('')
    const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
    const [internalUploadingCount, setInternalUploadingCount] = useState(0)
    const [isDragOver, setIsDragOver] = useState(false)

    const linkInputId = useId(), linkTextInputId = useId()
    const hostRef = useRef<HTMLDivElement | null>(null)
    const surfaceAnchorRef = useRef<HTMLDivElement | null>(null)
    const fileInputRef = useRef<HTMLInputElement | null>(null)
    const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
    const frontmatterTextareaRef = useRef<HTMLTextAreaElement | null>(null)
    const findInputRef = useRef<HTMLInputElement | null>(null)
    const replaceInputRef = useRef<HTMLInputElement | null>(null)
    const editorRef = useRef<MarkdownWysiwygEditorInstance | null>(null)

    const rtRef = useRef({
      frontmatter,
      bodyValue: parseEditorFrontmatter(value, supportsFrontmatter).body,
      sourceSelection: { start: value.length, end: value.length },
      dragDepth: 0,
      abortController: null as AbortController | null,
      keepAliveReg: null as { boundary: KeepAliveBoundaryHandle; unregister: () => void; touch: () => void } | null,
      mountedHost: null as HTMLDivElement | null,
      mountedConfigKey: '',
      mountedLoader: null as MarkdownEditorLoader | null,
      pendingFocus: null as { pos?: 'start' | 'end' } | null,
      lastEmittedValue: null as string | null,
      prevSyncedValue: value,
      prevSyncedMode: effectiveMode,
      linkInitialText: '',
      quickPickOpen: false,
      quickPickDismissedPrefix: null as string | null,
      slashOpen: false,
      slashQuery: '',
      slashDismissedPrefix: null as string | null,
      lastSlashCaretRect: null as CompletionPopoverRectLike | null,
      composing: false,
      linkAnchorRect: null as SelectionAnchorRect | null,
      findQuery: '',
      findMatchCase: false,
    })

    const visibleSlotPresets = useMemo(() => filterTemplateSlotPresets(templateSlotFormats), [templateSlotFormats])
    const slashOptions = useMemo(() => ({ allowUpload: onUploadFiles !== undefined, additionalCommands: additionalSlashCommands }), [onUploadFiles, additionalSlashCommands])
    const visibleSlashItems = useMemo(() => filterMarkdownSlashCommands(slashQuery, slashOptions), [slashQuery, slashOptions])
    const sourceFindMatches = useMemo(() => (findOpen && effectiveMode === 'source' ? findLiteralRangesInText(value, findQuery, findMatchCase) : []), [findOpen, effectiveMode, value, findQuery, findMatchCase])
    const effectiveSourceActiveIndex = useMemo(() => {
      if (sourceFindMatches.length === 0) return -1
      return sourceFindActiveIndex >= 0 && sourceFindActiveIndex < sourceFindMatches.length
        ? sourceFindActiveIndex
        : findClosestMatchIndex(sourceFindMatches, rtRef.current.sourceSelection.start, 1)
    }, [sourceFindMatches, sourceFindActiveIndex])

    const latestRef = useRef({
      variant, value, effectiveMode, editorLoading, canEdit, showToolbar, linkOpen,
      findReplaceEnabled, findOpen, editorHost, supportsFrontmatter, allowSourceMode, forceSourceFallback, controlledMode,
      enableTemplateSlotInserter, slashCommandsEnabled, slashOptions, visibleSlotPresets, visibleSlashItems,
      effectiveSourceActiveIndex, replaceDraft,
      onChange, onModeChange, onSave, onLinkClick, resolveImageSrc, onUploadFiles, onAskSelection,
      onEditorKeyDown, onCursorContextChange, onReady,
      openFindBar: (_opts?: { replace?: boolean }): boolean => false,
      closeFindBar: () => {},
      toggleLinkPopover: (): boolean => false,
      syncQuickPick: (_ctx: MarkdownEditorCursorContext, _opts?: { allowOpen?: boolean }) => {},
      interceptQuickPickKey: (_e: KeyboardEvent, _ctx: MarkdownEditorCursorContext): boolean => false,
      syncSlashMenu: (_ctx: MarkdownEditorCursorContext, _opts?: { allowOpen?: boolean }) => {},
      interceptSlashMenuKey: (_e: KeyboardEvent, _ctx: MarkdownEditorCursorContext): boolean => false,
      syncMenusFromCursor: undefined as (() => void) | undefined,
    })
    Object.assign(latestRef.current, {
      variant, value, effectiveMode, editorLoading, canEdit, showToolbar, linkOpen,
      findReplaceEnabled, findOpen, editorHost, supportsFrontmatter, allowSourceMode, forceSourceFallback, controlledMode,
      enableTemplateSlotInserter, slashCommandsEnabled, slashOptions, visibleSlotPresets, visibleSlashItems,
      effectiveSourceActiveIndex, replaceDraft,
      onChange, onModeChange, onSave, onLinkClick, resolveImageSrc, onUploadFiles, onAskSelection,
      onEditorKeyDown, onCursorContextChange, onReady,
    })

    const syncFrontmatterState = useCallback((nextFm: FrontmatterEditorState): void => {
      rtRef.current.frontmatter = nextFm
      setFrontmatter((prev) => (frontmatterStatesEqual(prev, nextFm) ? prev : nextFm))
    }, [])

    const emitValueChange = useCallback((nextValue: string, trackEmitted = true): void => {
      rtRef.current.lastEmittedValue = trackEmitted ? nextValue : null
      latestRef.current.value = nextValue
      latestRef.current.onChange(nextValue)
    }, [])

    const setMode = useCallback((nextMode: MarkdownEditorMode): void => {
      const L = latestRef.current
      if ((L.forceSourceFallback && nextMode === 'wysiwyg') || (!L.allowSourceMode && nextMode === 'source')) return
      if (L.controlledMode === undefined) setUncontrolledMode(nextMode)
      L.onModeChange?.(nextMode)
    }, [])

    const destroyLiveEditor = useCallback((): void => {
      const rt = rtRef.current
      rt.abortController?.abort(); rt.abortController = null
      const inst = editorRef.current; editorRef.current = null
      rt.mountedHost = null; rt.mountedConfigKey = ''; rt.mountedLoader = null; rt.lastEmittedValue = null
      setCodePreviewSlots([])
      const reg = rt.keepAliveReg; rt.keepAliveReg = null; reg?.unregister()
      inst?.destroy()
    }, [])

    const registerOrTouchKeepAlive = useCallback((boundary: KeepAliveBoundaryHandle | null): void => {
      const rt = rtRef.current
      if (boundary === null) { const reg = rt.keepAliveReg; rt.keepAliveReg = null; reg?.unregister(); return }
      if (rt.keepAliveReg !== null && rt.keepAliveReg.boundary === boundary) { rt.keepAliveReg.touch(); return }
      rt.keepAliveReg?.unregister()
      const reg = boundary.registerCleanup(destroyLiveEditor)
      rt.keepAliveReg = { boundary, unregister: reg.unregister, touch: reg.touch }
    }, [destroyLiveEditor])

    const commitSourceTextEdit = useCallback((nextValue: string, start: number, end: number, opts?: { focus?: boolean; trackEmitted?: boolean }): void => {
      const ta = sourceTextareaRef.current
      rtRef.current.sourceSelection = { start, end }
      emitValueChange(nextValue, opts?.trackEmitted !== false)
      if (ta !== null) {
        queueMicrotask(() => {
          try {
            if (opts?.focus !== false) ta.focus()
            ta.setSelectionRange(start, end)
            latestRef.current.onCursorContextChange?.(computeSourceCursorContext(nextValue, start, end))
          } catch { /* ignore */ }
        })
      }
    }, [emitValueChange])

    // Shared keymap parity for Source mode: Mod+B / Mod+I / Mod+Alt+X / Mod+E / Mod+Shift+K edit Markdown syntax directly.
    const applySourceMarkdownShortcut = (ta: HTMLTextAreaElement, intent: ReturnType<typeof resolveEditorKeyIntent>): boolean => {
      if (intent !== 'bold' && intent !== 'italic' && intent !== 'strike' && intent !== 'inlineCode' && intent !== 'link') return false
      const start = Math.min(ta.selectionStart ?? 0, ta.selectionEnd ?? 0), end = Math.max(ta.selectionStart ?? 0, ta.selectionEnd ?? 0)
      const edit = intent === 'link' ? applyLinkToSource(ta.value, start, end) : applyInlineMarkToSource(ta.value, start, end, intent)
      commitSourceTextEdit(edit.next, edit.from, edit.to)
      return true
    }

    const replaceBeforeCursorImpl = useCallback((deleteChars: number, insertFragment: string): void => {
      const safeDelete = Math.max(0, deleteChars)
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) { editorRef.current.replaceBeforeCursor(safeDelete, insertFragment); return }
      const ta = sourceTextareaRef.current, text = latestRef.current.value
      const end = Math.max(0, Math.min(ta ? ta.selectionEnd : rtRef.current.sourceSelection.end, text.length))
      const start = Math.max(0, Math.min(ta ? ta.selectionStart : rtRef.current.sourceSelection.start, end) - safeDelete)
      const caret = start + insertFragment.length
      commitSourceTextEdit(`${text.slice(0, start)}${insertFragment}${text.slice(end)}`, caret, caret)
    }, [commitSourceTextEdit])

    const insertTextImpl = useCallback((fragment: string): void => {
      if (fragment === '') return
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) editorRef.current.insertText(fragment)
      else replaceBeforeCursorImpl(0, fragment)
    }, [replaceBeforeCursorImpl])

    const focusEditor = useCallback((pos?: 'start' | 'end'): void => {
      if (latestRef.current.effectiveMode === 'wysiwyg') {
        if (editorRef.current && !latestRef.current.editorLoading) editorRef.current.focus(pos)
        else rtRef.current.pendingFocus = { pos }
        return
      }
      const ta = sourceTextareaRef.current
      if (!ta) return
      try {
        ta.focus()
        if (pos === 'start' || pos === 'end') {
          const offset = pos === 'start' ? 0 : ta.value.length
          ta.setSelectionRange(offset, offset)
          rtRef.current.sourceSelection = { start: offset, end: offset }
        }
      } catch { /* ignore */ }
    }, [])

    useImperativeHandle(ref, (): MarkdownEditorHandle => ({
      focus: focusEditor,
      focusAtPoint: (point, opts) => {
        if (latestRef.current.effectiveMode === 'wysiwyg') {
          return editorRef.current && !latestRef.current.editorLoading ? editorRef.current.focusAtPoint(point, opts) : false
        }
        const ta = sourceTextareaRef.current
        if (!ta) return false
        try { ta.focus({ preventScroll: true }); return true } catch { try { ta.focus(); return true } catch { return false } }
      },
      selectDomRange: (range) => latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current && !latestRef.current.editorLoading
        ? editorRef.current.selectDomRange(range)
        : false,
      getCursorContext: () => {
        if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) return editorRef.current.getCursorContext()
        const ta = sourceTextareaRef.current
        return computeSourceCursorContext(
          latestRef.current.value,
          ta ? ta.selectionStart : rtRef.current.sourceSelection.start,
          ta ? ta.selectionEnd : rtRef.current.sourceSelection.end,
        )
      },
      replaceBeforeCursor: replaceBeforeCursorImpl,
      insertText: insertTextImpl,
      insertImage: (attrs) => {
        const src = attrs.src.trim()
        if (!src) return
        if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) editorRef.current.insertImage({ ...attrs, src })
        else insertTextImpl(`![${(attrs.alt ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')}](${src})`)
      },
      insertLink: (attrs) => {
        const href = attrs.href.trim()
        if (!href) return
        if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) editorRef.current.insertLink({ ...attrs, href })
        else replaceBeforeCursorImpl(attrs.replaceBefore ?? 0, `[${(attrs.text.trim() || href).replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')}](${href})`)
      },
      replaceAllPlainText: (nextText) => {
        if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) {
          syncFrontmatterState(INACTIVE_FRONTMATTER)
          rtRef.current.bodyValue = nextText
          editorRef.current.replaceAllPlainText(nextText)
        } else {
          commitSourceTextEdit(nextText, nextText.length, nextText.length, { trackEmitted: sourceTextareaRef.current !== null })
        }
      },
      applyMarkdownEdit: (nextValue) => {
        if (latestRef.current.effectiveMode === 'wysiwyg') {
          const parsed = parseEditorFrontmatter(nextValue, latestRef.current.supportsFrontmatter)
          syncFrontmatterState(parsed.frontmatter)
          rtRef.current.bodyValue = parsed.body
          if (editorRef.current) {
            if (parsed.body !== editorRef.current.getMarkdown()) editorRef.current.applyMarkdownEdit(parsed.body)
            else emitValueChange(composeEditorMarkdown(parsed.frontmatter, parsed.body))
          } else emitValueChange(nextValue)
          return
        }
        const ta = sourceTextareaRef.current
        const start = Math.max(0, Math.min(ta ? ta.selectionStart : rtRef.current.sourceSelection.start, nextValue.length))
        const end = Math.max(start, Math.min(ta ? ta.selectionEnd : rtRef.current.sourceSelection.end, nextValue.length))
        commitSourceTextEdit(nextValue, start, end, { focus: false })
      },
      setCodeBlockLanguage: (pos, lang) => editorRef.current?.setCodeBlockLanguage(pos, lang),
      openFind: (opts) => latestRef.current.openFindBar(opts),
      getActiveState: () => latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current ? editorRef.current.getActiveState() : INITIAL_ACTIVE_STATE,
      getMode: () => latestRef.current.effectiveMode,
      setMode,
      getMarkdown: () => latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current
        ? composeEditorMarkdown(rtRef.current.frontmatter, editorRef.current.getMarkdown())
        : latestRef.current.value,
    }), [commitSourceTextEdit, emitValueChange, focusEditor, insertTextImpl, replaceBeforeCursorImpl, setMode, syncFrontmatterState])

    // ---- Shared selection bar: inline formatting + "Ask AI" over the WYSIWYG text selection ----

    const selectionBarEnabled = enableSelectionBar && effectiveMode === 'wysiwyg' && !editorLoading && !linkOpen && !slashOpen
      && !quickPickOpen && codeLangPicker === null && (canEdit || onAskSelection !== undefined)
    const extractWysiwygSelection = useCallback((_container: HTMLElement, selection: Selection, range: Range): SelectionAskExtracted<string> | null => {
      const prose = hostRef.current?.querySelector<HTMLElement>('.helmx-md-prosemirror')
      if (!prose || !prose.contains(range.startContainer) || !prose.contains(range.endContainer)) return null
      const startEl = range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement
      const endEl = range.endContainer.nodeType === 1 ? (range.endContainer as Element) : range.endContainer.parentElement
      if (startEl?.closest('.helmx-md-codeblock-header, .helmx-md-code-preview') || endEl?.closest('.helmx-md-codeblock-header, .helmx-md-code-preview')) return null
      const text = selection.toString().trim()
      return text !== '' ? { text, data: text } : null
    }, [])
    const selectionAsk = useSelectionAsk({ containerRef: hostRef, enabled: selectionBarEnabled, extract: extractWysiwygSelection })
    const selectionAskRef = useRef(selectionAsk)
    selectionAskRef.current = selectionAsk
    const collapseWysiwygSelection = useCallback((): void => {
      const host = hostRef.current
      const sel = host?.ownerDocument?.getSelection?.()
      if (!host || !sel || sel.isCollapsed || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (!host.contains(range.startContainer) && !host.contains(range.endContainer)) return
      try { sel.collapseToEnd() } catch { try { sel.removeAllRanges() } catch { /* ignore */ } }
    }, [])
    const openLinkPopoverFromSelection = useCallback((): void => { openLinkPopover(true) }, [])
    const selectionActions = useMemo<ReadonlyArray<SelectionAskAction> | undefined>(() => canEdit ? [
      { id: 'bold', icon: 'bold', label: t('bold'), title: formatMarkdownToolbarTooltip(t('bold'), 'Mod+B'), active: activeState.bold, onSelect: () => editorRef.current?.toggleBold() },
      { id: 'italic', icon: 'italic', label: t('italic'), title: formatMarkdownToolbarTooltip(t('italic'), 'Mod+I'), active: activeState.italic, onSelect: () => editorRef.current?.toggleItalic() },
      { id: 'strike', icon: 'strikethrough', label: t('strike'), active: activeState.strike, onSelect: () => editorRef.current?.toggleStrike() },
      { id: 'inline-code', icon: 'code', label: t('inlineCode'), title: formatMarkdownToolbarTooltip(t('inlineCode'), 'Mod+E'), active: activeState.inlineCode, onSelect: () => editorRef.current?.toggleInlineCode() },
      { id: 'link', icon: 'link', label: t('link'), title: formatMarkdownToolbarTooltip(t('link'), MARKDOWN_TOOLBAR_LINK_SHORTCUT), active: activeState.linkHref !== null, onSelect: openLinkPopoverFromSelection },
    ] : undefined, [activeState, canEdit, openLinkPopoverFromSelection, t])
    const handleAskSelection = useCallback((text: string): void => {
      selectionAsk.clear(false); collapseWysiwygSelection(); latestRef.current.onAskSelection?.(text)
    }, [collapseWysiwygSelection, selectionAsk.clear])
    const dismissSelectionBar = useCallback((): void => { selectionAsk.clear(false); collapseWysiwygSelection() }, [collapseWysiwygSelection, selectionAsk.clear])

    const linkVirtualAnchorRef = useRef<{ getBoundingClientRect: () => DOMRect } | null>(null)
    if (linkVirtualAnchorRef.current === null) {
      linkVirtualAnchorRef.current = {
        getBoundingClientRect: () => {
          const anchor = rtRef.current.linkAnchorRect, box = surfaceAnchorRef.current?.getBoundingClientRect?.()
          const width = anchor?.width ?? 1, height = anchor?.height ?? 20
          const left = anchor?.left ?? (box !== undefined ? box.left + 8 : 0), top = anchor?.top ?? (box !== undefined ? box.top + 4 : 0)
          return { x: left, y: top, top, left, right: left + width, bottom: top + height, width, height, toJSON: () => ({}) } as DOMRect
        },
      }
    }

    // ---- Template slot `{{` quick-pick & `/` slash-command menu ----

    const closeQuickPick = (dismissPrefix: string | null = null): void => {
      rtRef.current.quickPickOpen = false; rtRef.current.quickPickDismissedPrefix = dismissPrefix; setQuickPickOpen(false)
    }
    const handlePickQuickPreset = (token: string): void => { closeQuickPick(null); replaceBeforeCursorImpl(2, token) }
    const handleOpenCustomFromQuickPick = (): void => { closeQuickPick(null); replaceBeforeCursorImpl(2, ''); setBuilderOpen(true) }

    const quickPickNav = useListKeyboardNav({
      count: visibleSlotPresets.length + 1, initialIndex: 0, loop: true, enabled: quickPickOpen && enableTemplateSlotInserter,
      onSelect: (index) => {
        const presets = latestRef.current.visibleSlotPresets
        if (index >= 0 && index < presets.length) handlePickQuickPreset(buildPresetQuickToken(presets[index]!))
        else if (index === presets.length) handleOpenCustomFromQuickPick()
      },
    })

    latestRef.current.syncQuickPick = (ctx, opts): void => {
      const rt = rtRef.current
      if (!latestRef.current.enableTemplateSlotInserter || !latestRef.current.canEdit || ctx.hasSelection === true) {
        if (rt.quickPickOpen) closeQuickPick(rt.quickPickDismissedPrefix); return
      }
      if (hasTrailingDoubleBraceTrigger(ctx.textBeforeCursor, ctx.textAfterCursor)) {
        if (opts?.allowOpen === true && rt.quickPickDismissedPrefix !== ctx.textBeforeCursor) { rt.quickPickOpen = true; setQuickPickOpen(true) }
      } else {
        rt.quickPickDismissedPrefix = null
        if (rt.quickPickOpen) closeQuickPick(null)
      }
    }

    latestRef.current.interceptQuickPickKey = (event, ctx): boolean =>
      !rtRef.current.quickPickOpen || !latestRef.current.enableTemplateSlotInserter ? false : interceptListMenuKey(event, quickPickNav, {
        onTab: () => {
          const idx = quickPickNav.activeIndex, presets = latestRef.current.visibleSlotPresets
          if (idx >= 0 && idx < presets.length) { handlePickQuickPreset(buildPresetQuickToken(presets[idx]!)); return true }
          if (idx === presets.length) { handleOpenCustomFromQuickPick(); return true }
          return false
        },
        onEscape: () => closeQuickPick(ctx.textBeforeCursor),
      })

    const closeSlashMenu = useCallback((): void => {
      const rt = rtRef.current
      rt.slashOpen = false; rt.slashQuery = ''; rt.lastSlashCaretRect = null
      setSlashOpen(false); setSlashQuery('')
    }, [])
    const dismissSlashMenu = (): void => { if (rtRef.current.slashOpen) rtRef.current.slashDismissedPrefix = `/${rtRef.current.slashQuery}`; closeSlashMenu() }

    const readLiveCaretRect = (): CompletionPopoverRectLike | null => {
      const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
      if (!sel || sel.rangeCount === 0) return null
      const range = sel.getRangeAt(0), container = surfaceAnchorRef.current
      if (container && (!range.commonAncestorContainer || !container.contains(range.commonAncestorContainer))) return null
      const r = range.getBoundingClientRect?.()
      return r && (r.top !== 0 || r.left !== 0 || r.height !== 0)
        ? { top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height } : null
    }

    const slashAnchorRef = useRef<CompletionPopoverMeasurable | null>(null)
    if (slashAnchorRef.current === null) {
      slashAnchorRef.current = {
        getBoundingClientRect: () => {
          const live = readLiveCaretRect()
          if (live) { rtRef.current.lastSlashCaretRect = live; return live }
          if (rtRef.current.lastSlashCaretRect) return rtRef.current.lastSlashCaretRect
          const box = surfaceAnchorRef.current?.getBoundingClientRect?.()
          if (box && (box.width > 0 || box.height > 0 || box.top !== 0 || box.left !== 0)) {
            const top = box.top + 36, left = box.left + 12
            return { top, left, bottom: top + 20, right: left + 1, width: 1, height: 20 }
          }
          return { top: 0, left: 0, bottom: 20, right: 1, width: 1, height: 20 }
        },
      }
    }
    if (surfaceAnchorRef.current) slashAnchorRef.current.contextElement = surfaceAnchorRef.current

    const handlePickSlashCommand = (item: MarkdownSlashCommandSpec): void => {
      const deleteChars = rtRef.current.slashQuery.length + 1
      rtRef.current.slashDismissedPrefix = null
      closeSlashMenu()
      const inst = editorRef.current
      if (!inst) return
      inst.replaceBeforeCursor(deleteChars, '')
      if (item.onSelect !== undefined) item.onSelect()
      else if (item.id === 'table') inst.insertTable()
      else if (item.alertKind !== undefined) inst.insertAlert(item.alertKind)
      else if (item.id === 'mermaid') inst.insertCodeBlock('mermaid')
      else if (item.id === 'code-block') inst.insertCodeBlockWithLanguagePicker()
      else if (item.id === 'upload' && latestRef.current.canEdit && latestRef.current.onUploadFiles) fileInputRef.current?.click()
    }

    const slashNav = useListKeyboardNav({
      count: visibleSlashItems.length, initialIndex: 0, loop: true, enabled: slashOpen && slashCommandsEnabled && visibleSlashItems.length > 0,
      onSelect: (index) => { const picked = latestRef.current.visibleSlashItems[index]; if (picked) handlePickSlashCommand(picked) },
    })
    const setSlashActiveIndex = slashNav.setActiveIndex
    useEffect(() => { if (slashOpen && visibleSlashItems.length > 0) setSlashActiveIndex(0) }, [slashOpen, slashQuery, visibleSlashItems.length, setSlashActiveIndex])

    latestRef.current.syncSlashMenu = (ctx, opts): void => {
      const rt = rtRef.current, L = latestRef.current
      if (!L.slashCommandsEnabled || !L.canEdit || L.effectiveMode !== 'wysiwyg') { if (rt.slashOpen) closeSlashMenu(); return }
      const query = extractSlashCommandQuery(ctx)
      if (query === null) { rt.slashDismissedPrefix = null; if (rt.slashOpen) closeSlashMenu(); return }
      if (filterMarkdownSlashCommands(query, L.slashOptions).length === 0) { if (rt.slashOpen) closeSlashMenu(); return }
      if (rt.slashOpen || (opts?.allowOpen === true && rt.slashDismissedPrefix !== ctx.textBeforeCursor)) {
        const liveRect = readLiveCaretRect()
        if (liveRect) rt.lastSlashCaretRect = liveRect
        rt.slashOpen = true; rt.slashQuery = query; setSlashOpen(true); setSlashQuery(query)
      }
    }

    latestRef.current.interceptSlashMenuKey = (event, ctx): boolean =>
      !rtRef.current.slashOpen || !latestRef.current.slashCommandsEnabled || latestRef.current.visibleSlashItems.length === 0
        ? false
        : interceptListMenuKey(event, slashNav, {
            onTab: () => { const p = latestRef.current.visibleSlashItems[slashNav.activeIndex]; if (!p) return false; handlePickSlashCommand(p); return true },
            onEscape: () => { rtRef.current.slashDismissedPrefix = ctx.textBeforeCursor; closeSlashMenu() },
          })

    latestRef.current.syncMenusFromCursor = (): void => {
      const inst = editorRef.current
      if (!inst || latestRef.current.effectiveMode !== 'wysiwyg') return
      const ctx = inst.getCursorContext()
      latestRef.current.syncQuickPick(ctx, { allowOpen: true })
      latestRef.current.syncSlashMenu(ctx, { allowOpen: true })
    }

    // ---- Imperative sync & Milkdown lifecycle effects ----

    const codeBlockLabels = useMemo<CodeBlockLabels>(() => ({
      enableWrap: t('codeEnableWrap'), disableWrap: t('codeDisableWrap'), copy: t('codeCopy'), copied: t('codeCopied'),
      editCode: t('codeEditButton'), collapseCode: t('codePreviewButton'), selectLanguage: t('codeSelectLanguage'),
    }), [t])
    const alertLabels = useMemo<GitHubAlertLabels>(() => ({
      note: t('alertNote'), tip: t('alertTip'), important: t('alertImportant'),
      warning: t('alertWarning'), caution: t('alertCaution'),
    }), [t])

    useEffect(() => { if (!slashCommandsEnabled || !canEdit || effectiveMode !== 'wysiwyg') closeSlashMenu() }, [slashCommandsEnabled, canEdit, effectiveMode, closeSlashMenu])
    useEffect(() => { if (!enableTemplateSlotInserter || !canEdit) { setQuickPickOpen(false); setBuilderOpen(false) } }, [enableTemplateSlotInserter, canEdit])
    useEffect(() => { if (effectiveMode !== 'wysiwyg' || !canEdit) setCodeLangPicker(null) }, [effectiveMode, canEdit])
    useEffect(() => {
      if (effectiveMode !== 'wysiwyg' || !resolvedControlId || typeof document === 'undefined') return
      const onClick = (e: MouseEvent): void => {
        const label = e.target instanceof Element ? e.target.closest('label') : null
        if (label instanceof HTMLLabelElement && label.htmlFor === resolvedControlId) editorRef.current?.focus()
      }
      document.addEventListener('click', onClick)
      return () => document.removeEventListener('click', onClick)
    }, [effectiveMode, resolvedControlId])

    useEffect(() => { editorRef.current?.setEditable(canEdit) }, [canEdit])
    useEffect(() => { editorRef.current?.setPlaceholder(placeholder) }, [placeholder])
    useEffect(() => { editorRef.current?.setHighlightTemplateSlots(highlightTemplateSlots) }, [highlightTemplateSlots])
    useEffect(() => { editorRef.current?.setCodeBlockLabels(codeBlockLabels) }, [codeBlockLabels])
    useEffect(() => { editorRef.current?.setAlertLabels(alertLabels) }, [alertLabels])
    useEffect(() => { editorRef.current?.refreshCodeBlockPreviews() }, [editorHost.hasCodeBlockPreview])
    useEffect(() => {
      editorRef.current?.setControlAttributes({
        controlId: resolvedControlId, ariaLabel: resolvedAriaLabel, ariaDescribedBy: resolvedDescribedBy,
        ariaInvalid: resolvedInvalid, ariaRequired: resolvedRequired,
      })
    }, [resolvedControlId, resolvedAriaLabel, resolvedDescribedBy, resolvedInvalid, resolvedRequired])

    useEffect(() => {
      const rt = rtRef.current, pending = rt.lastEmittedValue
      if (value === rt.prevSyncedValue && effectiveMode === rt.prevSyncedMode && pending === null) return
      rt.prevSyncedValue = value; rt.prevSyncedMode = effectiveMode; rt.lastEmittedValue = null
      if (effectiveMode !== 'wysiwyg') return
      if (pending !== null && (value === pending || (pending.endsWith('\n') && value === pending.slice(0, -1)))) return
      const parsed = parseEditorFrontmatter(value, supportsFrontmatter)
      syncFrontmatterState(parsed.frontmatter); rt.bodyValue = parsed.body
      if (editorRef.current && parsed.body !== editorRef.current.getMarkdown()) {
        editorRef.current.setMarkdown(parsed.body, variant === 'document' ? { preserveSelection: true } : undefined)
      }
    })

    const runtimeSchemaKey = `${promptSafe ? 'prompt' : 'std'}:${effectiveHardBreakStyle}:${variant === 'document'}`

    useEffect(() => {
      if (effectiveMode !== 'wysiwyg') { destroyLiveEditor(); setEditorLoading(false); setActiveState(INITIAL_ACTIVE_STATE); return }
      const container = hostRef.current
      if (!container) return
      const activeLoader = loader ?? defaultMarkdownEditorLoader
      const rt = rtRef.current

      if (editorRef.current && rt.mountedHost === container && rt.mountedConfigKey === runtimeSchemaKey && rt.mountedLoader === activeLoader) {
        editorRef.current.setEditable(latestRef.current.canEdit)
        const parsed = parseEditorFrontmatter(latestRef.current.value, latestRef.current.supportsFrontmatter)
        syncFrontmatterState(parsed.frontmatter); rt.bodyValue = parsed.body
        if (parsed.body !== editorRef.current.getMarkdown()) {
          rt.lastEmittedValue = null
          editorRef.current.setMarkdown(parsed.body, variant === 'document' ? { preserveSelection: true } : undefined)
        }
        setActiveState(editorRef.current.getActiveState()); setEditorLoading(false); setEditorReadySeq((s) => s + 1)
        registerOrTouchKeepAlive(keepAliveBoundary)
        return () => { if (!(keepAliveBoundary?.isHidden() && container.isConnected)) destroyLiveEditor() }
      }

      destroyLiveEditor()
      const abortController = new AbortController()
      let localInstance: MarkdownWysiwygEditorInstance | null = null
      const initialFullValue = latestRef.current.value
      const initialParsed = parseEditorFrontmatter(initialFullValue, latestRef.current.supportsFrontmatter)
      syncFrontmatterState(initialParsed.frontmatter); rt.bodyValue = initialParsed.body
      setEditorLoading(true)

      void (async () => {
        try {
          const runtime = await activeLoader.load()
          if (abortController.signal.aborted) return
          const instance = await runtime.createMarkdownWysiwygEditor({
            container, initialMarkdown: initialParsed.body, editable: latestRef.current.canEdit, documentShortcuts: variant === 'document',
            placeholder, promptSafe, hardBreakStyle: effectiveHardBreakStyle, highlightTemplateSlots,
            controlId: resolvedControlId, ariaLabel: resolvedAriaLabel, ariaDescribedBy: resolvedDescribedBy,
            ariaInvalid: resolvedInvalid, ariaRequired: resolvedRequired, codeBlockLabels, alertLabels, signal: abortController.signal,
            hasCodeBlockPreview: (lang) => latestRef.current.editorHost.hasCodeBlockPreview(lang),
            onCodeBlockPreviewSlotsChange: (slots) => { if (!abortController.signal.aborted) setCodePreviewSlots(slots) },
            onRequestCodeLanguagePicker: (req) => { if (!abortController.signal.aborted && latestRef.current.canEdit) setCodeLangPicker(req) },
            onRequestLinkPopover: () => !abortController.signal.aborted && latestRef.current.toggleLinkPopover(),
            onRequestFind: (opts) => !abortController.signal.aborted && latestRef.current.openFindBar(opts),
            onFindMatchChange: (s) => { if (!abortController.signal.aborted) setWysiwygFindMatch(s) },
            onUserMarkdownChange: (nextBody) => {
              if (abortController.signal.aborted) return
              rt.bodyValue = nextBody
              emitValueChange(composeEditorMarkdown(rt.frontmatter, nextBody))
              if (editorRef.current) {
                const ctx = editorRef.current.getCursorContext()
                // IME: never pop a menu over an unfinished composition; compositionend re-syncs below.
                const allowOpen = !rt.composing
                latestRef.current.syncQuickPick(ctx, { allowOpen })
                latestRef.current.syncSlashMenu(ctx, { allowOpen })
              }
            },
            onSelectionChange: (s) => { if (!abortController.signal.aborted) setActiveState(s) },
            onCursorContextChange: (ctx) => {
              if (abortController.signal.aborted) return
              latestRef.current.syncQuickPick(ctx, { allowOpen: false })
              latestRef.current.syncSlashMenu(ctx, { allowOpen: false })
              latestRef.current.onCursorContextChange?.(ctx)
            },
            onKeyDown: (event, cursorCtx) => {
              if (latestRef.current.interceptSlashMenuKey(event, cursorCtx) || latestRef.current.interceptQuickPickKey(event, cursorCtx)) return true
              if (latestRef.current.findOpen && isPlainEscape(event)) { event.preventDefault(); event.stopPropagation(); latestRef.current.closeFindBar(); return true }
              return latestRef.current.onEditorKeyDown?.(event, { ...cursorCtx, mode: 'wysiwyg' }) ?? false
            },
            onSave: () => latestRef.current.onSave?.(),
            onLinkClick: (href, e) => latestRef.current.onLinkClick?.(href, e),
            ...(latestRef.current.resolveImageSrc ? {
              resolveImageSrc: (src: string, sig: AbortSignal) => latestRef.current.resolveImageSrc?.(src, sig) ?? Promise.resolve(null),
            } : {}),
          })
          if (abortController.signal.aborted) { instance.destroy(); return }
          if (latestRef.current.value !== initialFullValue) {
            const p = parseEditorFrontmatter(latestRef.current.value, latestRef.current.supportsFrontmatter)
            syncFrontmatterState(p.frontmatter); rt.bodyValue = p.body; rt.lastEmittedValue = null; instance.setMarkdown(p.body)
          }
          localInstance = instance; rt.abortController = abortController; editorRef.current = instance
          rt.mountedHost = container; rt.mountedConfigKey = runtimeSchemaKey; rt.mountedLoader = activeLoader
          registerOrTouchKeepAlive(keepAliveBoundary)
          setActiveState(instance.getActiveState()); setEditorLoading(false); setEditorReadySeq((s) => s + 1)
        } catch (err: unknown) {
          if (abortController.signal.aborted) return
          setEditorLoading(false)
          setFallbackError(err instanceof Error ? err.message : String(err))
          if (controlledMode === undefined) setUncontrolledMode('source')
          latestRef.current.onModeChange?.('source')
        }
      })()

      return () => {
        if (localInstance === null) { abortController.abort(); return }
        if (keepAliveBoundary?.isHidden() && container.isConnected) return
        if (editorRef.current === localInstance) destroyLiveEditor()
        localInstance = null
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [effectiveMode, runtimeSchemaKey, loader, keepAliveBoundary, destroyLiveEditor, registerOrTouchKeepAlive])

    useIsomorphicLayoutEffect(() => {
      if (effectiveMode !== 'wysiwyg' || editorLoading || !editorRef.current) return
      const inst = editorRef.current, rt = rtRef.current
      if (rt.pendingFocus) { const p = rt.pendingFocus; rt.pendingFocus = null; inst.focus(p.pos) }
      if (latestRef.current.findOpen && rt.findQuery !== '') {
        setWysiwygFindMatch(inst.setFindQuery({ query: rt.findQuery, matchCase: rt.findMatchCase, reveal: false }))
      }
      latestRef.current.onReady?.()
    }, [effectiveMode, editorLoading, editorReadySeq])

    // ---- Find & Replace ----

    const focusFindInput = (target: 'find' | 'replace'): void => {
      const run = () => { const el = target === 'replace' ? replaceInputRef.current : findInputRef.current; if (el) { el.focus(); try { el.select() } catch { /* ignore */ } } }
      if (typeof queueMicrotask === 'function') queueMicrotask(run); else setTimeout(run, 0)
    }
    const revealSourceMatch = (from: number, to: number): void => {
      rtRef.current.sourceSelection = { start: from, end: to }
      try { sourceTextareaRef.current?.setSelectionRange(from, to) } catch { /* ignore */ }
    }
    const syncFindQuery = (query: string, matchCase: boolean, clearWhenEmpty: boolean): void => {
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) {
        if (query === '') { if (clearWhenEmpty) editorRef.current.clearFind(); setWysiwygFindMatch(EMPTY_FIND_STATE) }
        else setWysiwygFindMatch(editorRef.current.setFindQuery({ query, matchCase, reveal: true }))
        return
      }
      if (query === '') { setSourceFindActiveIndex(-1); return }
      const ranges = findLiteralRangesInText(latestRef.current.value, query, matchCase)
      const idx = findClosestMatchIndex(ranges, rtRef.current.sourceSelection.start, 1)
      setSourceFindActiveIndex(idx)
      if (idx >= 0 && ranges[idx]) revealSourceMatch(ranges[idx]!.from, ranges[idx]!.to)
    }
    const openFindBar = (opts?: { replace?: boolean }): boolean => {
      if (!latestRef.current.findReplaceEnabled) return false
      const wantReplace = opts?.replace === true && latestRef.current.canEdit
      let selected = ''
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) selected = editorRef.current.getSelectedText()
      else if (sourceTextareaRef.current) {
        const { selectionStart: s = 0, selectionEnd: e = 0, value: v } = sourceTextareaRef.current
        if (e > s) selected = v.slice(s, e)
      }
      const seed = extractFindSeedFromSelection(selected)
      const nextQuery = seed !== '' ? seed : rtRef.current.findQuery
      setLinkOpen(false); setFindOpen(true)
      if (wantReplace) setReplaceExpanded(true)
      if (seed !== '') { rtRef.current.findQuery = seed; setFindQuery(seed) }
      syncFindQuery(nextQuery, rtRef.current.findMatchCase, true)
      focusFindInput(wantReplace && nextQuery !== '' ? 'replace' : 'find')
      return true
    }
    const closeFindBar = (): void => { setFindOpen(false); setWysiwygFindMatch(EMPTY_FIND_STATE); setSourceFindActiveIndex(-1); editorRef.current?.clearFind(); focusEditor() }
    latestRef.current.openFindBar = openFindBar
    latestRef.current.closeFindBar = closeFindBar

    const handleFindStep = (dir: 1 | -1): void => {
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) {
        setWysiwygFindMatch(dir === 1 ? editorRef.current.findNextMatch() : editorRef.current.findPrevMatch())
        return
      }
      const ranges = findLiteralRangesInText(latestRef.current.value, rtRef.current.findQuery, rtRef.current.findMatchCase)
      if (ranges.length === 0) { setSourceFindActiveIndex(-1); return }
      const idx = stepMatchIndex(ranges.length, latestRef.current.effectiveSourceActiveIndex, dir)
      setSourceFindActiveIndex(idx)
      if (idx >= 0 && ranges[idx]) revealSourceMatch(ranges[idx]!.from, ranges[idx]!.to)
    }
    const handleReplaceCurrent = (): void => {
      const { findQuery: q, findMatchCase: mc } = rtRef.current, repl = latestRef.current.replaceDraft
      if (!latestRef.current.canEdit || q === '') return
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) { setWysiwygFindMatch(editorRef.current.replaceCurrentMatch(repl)); return }
      const curVal = latestRef.current.value, ranges = findLiteralRangesInText(curVal, q, mc), ai = latestRef.current.effectiveSourceActiveIndex
      const target = ranges[ai >= 0 && ai < ranges.length ? ai : 0]
      if (!target) return
      const nextVal = `${curVal.slice(0, target.from)}${repl}${curVal.slice(target.to)}`
      emitValueChange(nextVal)
      const nextRanges = findLiteralRangesInText(nextVal, q, mc)
      const idx = findClosestMatchIndex(nextRanges, target.from + repl.length, 1)
      setSourceFindActiveIndex(idx)
      if (idx >= 0 && nextRanges[idx]) revealSourceMatch(nextRanges[idx]!.from, nextRanges[idx]!.to)
    }
    const handleReplaceAll = (): void => {
      const { findQuery: q, findMatchCase: mc } = rtRef.current, repl = latestRef.current.replaceDraft
      if (!latestRef.current.canEdit || q === '') return
      if (latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current) { setWysiwygFindMatch(editorRef.current.replaceAllMatches(repl).state); return }
      const res = replaceAllInPlainText(latestRef.current.value, q, repl, mc)
      if (res.count === 0) return
      emitValueChange(res.nextText)
      const rem = findLiteralRangesInText(res.nextText, q, mc)
      setSourceFindActiveIndex(rem.length > 0 ? 0 : -1)
      if (rem[0]) revealSourceMatch(rem[0].from, rem[0].to)
    }

    // ---- Source, Frontmatter, Root, Link Popover & File Upload handlers ----

    // Shared keymap: the same intents the WYSIWYG runtime resolves, applied to toolbar inputs, Source and frontmatter.
    const handleSharedShortcuts = (event: ReactKeyboardEvent<HTMLElement>, allowFind: boolean): boolean => {
      const intent = resolveEditorKeyIntent(event.nativeEvent)
      if (intent === 'save' && latestRef.current.onSave) {
        event.preventDefault(); event.stopPropagation(); latestRef.current.onSave(); return true
      }
      if (allowFind && latestRef.current.findReplaceEnabled) {
        if (intent === 'find') { event.preventDefault(); event.stopPropagation(); openFindBar({ replace: false }); return true }
        if (intent === 'replace') { event.preventDefault(); event.stopPropagation(); openFindBar({ replace: true }); return true }
      }
      return false
    }

    const recordSourceSelection = (ta: HTMLTextAreaElement): MarkdownEditorCursorContext => {
      const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? start
      rtRef.current.sourceSelection = { start, end }
      return computeSourceCursorContext(ta.value, start, end)
    }

    useEffect(() => {
      const el = frontmatterTextareaRef.current
      if (!el || typeof window === 'undefined' || effectiveMode !== 'wysiwyg' || !frontmatter.active) return
      el.style.height = 'auto'
      if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
    }, [effectiveMode, frontmatter.active, frontmatter.rawYaml])

    const commitFrontmatterChange = (nextFm: FrontmatterEditorState): void => {
      syncFrontmatterState(nextFm)
      emitValueChange(composeEditorMarkdown(nextFm, editorRef.current ? editorRef.current.getMarkdown() : rtRef.current.bodyValue))
    }

    const syncLinkDraftsFromEditor = (): void => {
      const linkCtx = editorRef.current?.getLinkContext()
      setLinkDraft(linkCtx?.href ?? editorRef.current?.getActiveState().linkHref ?? '')
      const initialText = linkCtx?.text ?? ''
      setLinkTextDraft(initialText); rtRef.current.linkInitialText = initialText
    }
    const openLinkPopover = (nextOpen: boolean): boolean => {
      if (!latestRef.current.canEdit || !latestRef.current.showToolbar || latestRef.current.effectiveMode !== 'wysiwyg') return false
      // Remember where the selection sits so a toolbar-less (`blocks`) layout can anchor the form to the text.
      rtRef.current.linkAnchorRect = selectionAskRef.current.anchorRect
      setLinkOpen(nextOpen); if (nextOpen) syncLinkDraftsFromEditor(); return true
    }
    latestRef.current.toggleLinkPopover = (): boolean => openLinkPopover(!latestRef.current.linkOpen)
    const applyLink = (): void => {
      const trimmedText = linkTextDraft.trim()
      editorRef.current?.setLink(linkDraft, { text: trimmedText, replaceText: trimmedText !== rtRef.current.linkInitialText.trim() })
      setLinkOpen(false)
    }
    const handleLinkKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      // Safari reports keyCode 229 (not isComposing) for the Enter that confirms an IME candidate.
      if (isImeComposingEvent(event)) return
      if (event.key === 'Enter') { event.preventDefault(); applyLink() }
      else if (event.key === 'Escape' || (isStrictModModifier(event) && event.shiftKey && !event.altKey && resolveEditorShortcutKeyLower(event) === 'k')) {
        event.preventDefault(); event.stopPropagation(); setLinkOpen(false); editorRef.current?.focus()
      }
    }

    const dispatchFilesUpload = async (files: File[]): Promise<void> => {
      const uploader = latestRef.current.onUploadFiles
      if (!uploader || !latestRef.current.canEdit || files.length === 0) return
      setInternalUploadingCount((c) => c + 1)
      try { await uploader(files) } finally { setInternalUploadingCount((c) => Math.max(0, c - 1)) }
    }
    const triggerFileUpload = (): void => { if (canEdit && onUploadFiles) fileInputRef.current?.click() }
    const handlePaste = (event: ClipboardEvent<HTMLElement>): void => {
      if (!canEdit || !onUploadFiles || !event.clipboardData) return
      const images = Array.from(event.clipboardData.files ?? []).filter((f) => f.type.startsWith('image/'))
      if (images.length === 0 && event.clipboardData.items) {
        for (const item of Array.from(event.clipboardData.items)) {
          if (item.kind === 'file' && item.type.startsWith('image/')) { const f = item.getAsFile(); if (f) images.push(f) }
        }
      }
      if (images.length === 0) return
      event.preventDefault(); event.stopPropagation(); void dispatchFilesUpload(images)
    }
    const handleDrag = (kind: 'enter' | 'over' | 'leave' | 'drop', e: DragEvent<HTMLDivElement>): void => {
      if (kind === 'drop') {
        rtRef.current.dragDepth = 0; setIsDragOver(false)
        if (!canEdit || !onUploadFiles) return
        const files = Array.from(e.dataTransfer?.files ?? [])
        if (files.length > 0) { e.preventDefault(); e.stopPropagation(); void dispatchFilesUpload(files) }
        return
      }
      if (!onUploadFiles || !hasDraggedFiles(e.dataTransfer)) return
      if (kind === 'leave') {
        rtRef.current.dragDepth = Math.max(0, rtRef.current.dragDepth - 1)
        if (rtRef.current.dragDepth === 0) setIsDragOver(false)
        return
      }
      if (!canEdit) return
      e.preventDefault()
      if (kind === 'enter') rtRef.current.dragDepth += 1
      else if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      setIsDragOver(true)
    }

    const preventFocusLoss = (e: ReactMouseEvent<HTMLButtonElement>): void => e.preventDefault()
    const isUploading = externalUploading || internalUploadingCount > 0
    const toolbarDisabled = !canEdit || (effectiveMode === 'wysiwyg' && editorLoading)
    const activeFindMatchState: MarkdownFindMatchState = effectiveMode === 'source'
      ? { count: sourceFindMatches.length, activeIndex: effectiveSourceActiveIndex }
      : wysiwygFindMatch
    const trimmedLinkDraft = linkDraft.trim()
    const canOpenLinkDraft = trimmedLinkDraft !== '' && (onLinkClick !== undefined || /^https?:\/\//i.test(trimmedLinkDraft))

    const toolbarNav = useArrowItemNavigation<HTMLDivElement>({
      itemSelector: '.helmx-md-toolbar-controls button, .helmx-md-toolbar-actions button',
      orientation: 'horizontal', roving: true, enabled: showToolbar,
    })
    const modeItems = useMemo(() => [{ value: 'wysiwyg', label: t('modeWysiwyg') }, { value: 'source', label: t('modeSource') }], [t])
    const rootStyle = useMemo<CSSProperties | undefined>(() => {
      const vars: Record<string, string | number> = {}
      if (minRows !== undefined && Number.isFinite(minRows) && minRows > 0) vars['--helmx-md-min-rows'] = Math.trunc(minRows)
      if (maxHeight !== undefined) vars['--helmx-md-max-height'] = typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight
      return Object.keys(vars).length > 0 ? (vars as CSSProperties) : undefined
    }, [minRows, maxHeight])

    const rootClassName = joinClass(
      'helmx-md-root',
      variant === 'document' ? 'helmx-md-root--document' : variant === 'composer' ? 'helmx-md-root--composer' : 'helmx-md-root--field',
      isDragOver ? 'is-drag-over' : undefined,
      resolvedInvalid ? 'is-invalid' : undefined,
      disabled ? 'is-disabled' : undefined,
      readOnly ? 'is-readonly' : undefined,
      className,
    )

    const linkPopover = (anchor: ReactNode): ReactNode => (
      <Popover open={linkOpen} onOpenChange={(open) => { setLinkOpen(open); if (open) syncLinkDraftsFromEditor() }}>
        {anchor}
        <PopoverPortal container={portalContainer}>
          <PopoverContent
            portalled={false} align="start" sideOffset={6} className="helmx-md-link-popover"
            onCloseAutoFocus={(e) => { e.preventDefault(); editorRef.current?.focus() }}
          >
            <label className="helmx-md-link-label" htmlFor={linkInputId}>{t('linkUrlLabel')}</label>
            <Input id={linkInputId} size="sm" mono value={linkDraft} placeholder={t('linkUrlPlaceholder')} onChange={(e) => setLinkDraft(e.target.value)} onKeyDown={handleLinkKeyDown} />
            <label className="helmx-md-link-label" htmlFor={linkTextInputId}>{t('linkTextLabel')}</label>
            <Input id={linkTextInputId} size="sm" value={linkTextDraft} placeholder={t('linkTextPlaceholder')} onChange={(e) => setLinkTextDraft(e.target.value)} onKeyDown={handleLinkKeyDown} />
            <div className="helmx-md-link-actions">
              {canOpenLinkDraft ? (
                <IconButton
                  variant="ghost" size="xs" icon="external-link" label={t('linkOpen')}
                  onClick={(e) => {
                    if (onLinkClick) { onLinkClick(trimmedLinkDraft, e.nativeEvent); setLinkOpen(false) }
                    else if (/^https?:\/\//i.test(trimmedLinkDraft) && typeof window !== 'undefined') { window.open(trimmedLinkDraft, '_blank', 'noopener,noreferrer'); setLinkOpen(false) }
                  }}
                />
              ) : null}
              <span className="helmx-md-link-actions-spacer" aria-hidden="true" />
              {activeState.linkHref !== null ? (
                <Button variant="ghost" size="xs" onClick={() => { editorRef.current?.setLink(''); setLinkDraft(''); setLinkTextDraft(''); rtRef.current.linkInitialText = ''; setLinkOpen(false) }}>
                  {t('linkRemove')}
                </Button>
              ) : null}
              <Button variant="primary" size="xs" onClick={applyLink}>{t('linkApply')}</Button>
            </div>
          </PopoverContent>
        </PopoverPortal>
      </Popover>
    )
    const linkToolbarTrigger = (
      <PopoverTrigger asChild>
        <IconButton
          variant="ghost" size="xs" icon="link" label={t('link')}
          title={formatMarkdownToolbarTooltip(t('link'), MARKDOWN_TOOLBAR_LINK_SHORTCUT)}
          active={activeState.linkHref !== null} disabled={toolbarDisabled}
        />
      </PopoverTrigger>
    )

    const slotBuilderPopover = enableTemplateSlotInserter ? (
      <TemplateSlotBuilderPopover
        open={builderOpen} onOpenChange={setBuilderOpen} disabled={showToolbar ? toolbarDisabled : !canEdit}
        showTriggerButton={showToolbar} allowedFormats={templateSlotFormats} portalContainer={portalContainer}
        onInsertToken={insertTextImpl} onCancelFocusEditor={() => focusEditor()}
      />
    ) : null

    return (
      <div
        ref={setPortalContainer}
        className={rootClassName}
        style={rootStyle}
        data-variant={variant}
        data-mode={effectiveMode}
        onKeyDown={(e) => { if (!e.defaultPrevented && !e.nativeEvent.isComposing && e.keyCode !== 229) handleSharedShortcuts(e, true) }}
        onCompositionStart={() => { rtRef.current.composing = true }}
        onCompositionEnd={() => {
          rtRef.current.composing = false
          // The final IME transaction may land before compositionend; re-run the menu triggers once more.
          const resync = latestRef.current.syncMenusFromCursor; if (resync !== undefined) queueMicrotask(resync)
        }}
        onPaste={handlePaste}
        onDragEnter={(e) => handleDrag('enter', e)}
        onDragOver={(e) => handleDrag('over', e)}
        onDragLeave={(e) => handleDrag('leave', e)}
        onDrop={(e) => handleDrag('drop', e)}
      >
        {onUploadFiles !== undefined ? (
          <input
            ref={fileInputRef} type="file" multiple className="helmx-md-file-input" tabIndex={-1} aria-hidden="true"
            onChange={(e: ChangeEvent<HTMLInputElement>) => { const f = Array.from(e.target.files ?? []); e.target.value = ''; if (f.length > 0) void dispatchFilesUpload(f) }}
          />
        ) : null}

        {showToolbar ? (
          <div className="helmx-md-toolbar-slot">
          <div
            ref={toolbarNav.containerRef} className="helmx-md-toolbar" role="toolbar" tabIndex={-1}
            aria-label={t('toolbarLabel')} onKeyDown={toolbarNav.onKeyDown} onFocusCapture={toolbarNav.onFocusCapture}
          >
            <div className="helmx-md-toolbar-controls">
              {effectiveMode === 'wysiwyg' ? toolbarGroups.map((group, groupIdx) => (
                <Fragment key={group.id}>
                  {groupIdx > 0 ? <span className="helmx-md-toolbar-sep" aria-hidden="true" /> : null}
                  <div className="helmx-md-toolbar-group">
                    {group.items.map((item) => {
                      if (item.kind === 'link') return <Fragment key="link">{linkPopover(linkToolbarTrigger)}</Fragment>
                      if (item.kind === 'upload') {
                        return onUploadFiles !== undefined ? (
                          <IconButton key="upload" variant="ghost" size="xs" icon="paperclip" label={t('attachFile')} disabled={toolbarDisabled || isUploading} pending={isUploading} onMouseDown={preventFocusLoss} onClick={triggerFileUpload} />
                        ) : null
                      }
                      const label = t(item.labelKey)
                      return (
                        <IconButton
                          key={item.id} variant="ghost" size="xs" icon={item.icon} label={label}
                          title={formatMarkdownToolbarTooltip(label, item.shortcut)}
                          active={item.isActive?.(activeState)} disabled={toolbarDisabled}
                          onMouseDown={preventFocusLoss} onClick={() => { if (editorRef.current) item.run(editorRef.current) }}
                        />
                      )
                    })}
                  </div>
                </Fragment>
              )) : (
                <div className="helmx-md-toolbar-group">
                  <span className="helmx-md-source-badge">{t('sourceBadge')}</span>
                  {onUploadFiles !== undefined ? (
                    <IconButton variant="ghost" size="xs" icon="paperclip" label={t('attachFile')} disabled={!canEdit || isUploading} pending={isUploading} onClick={triggerFileUpload} />
                  ) : null}
                </div>
              )}
            </div>
            {slotBuilderPopover ? <div className="helmx-md-toolbar-actions">{slotBuilderPopover}</div> : null}
            {allowSourceMode ? (
              <div className="helmx-md-toolbar-mode">
                <SegmentedControl
                  size="sm" aria-label={t('modeSwitchLabel')} value={effectiveMode} items={modeItems} disabled={disabled || forceSourceFallback}
                  onValueChange={(next) => {
                    if ((next !== 'wysiwyg' && next !== 'source') || next === effectiveMode) return
                    setLinkOpen(false); closeQuickPick(null)
                    if (next === 'source') editorRef.current?.clearFind()
                    else if (forceSourceFallback) return
                    else setFallbackError(null)
                    setMode(next)
                  }}
                />
              </div>
            ) : null}
          </div>
          </div>
        ) : slotBuilderPopover}
        {/* `blocks` layout has no link trigger; anchor the same form to the selection (or the surface top) instead. */}
        {showToolbar && effectiveMode === 'wysiwyg' && !toolbarHasLink ? linkPopover(<PopoverAnchor virtualRef={linkVirtualAnchorRef} />) : null}

        {findReplaceEnabled && findOpen ? (
          <MarkdownFindBar
            query={findQuery} replacement={replaceDraft} matchCase={findMatchCase} replaceExpanded={replaceExpanded}
            canEdit={canEdit} matchCount={activeFindMatchState.count} activeIndex={activeFindMatchState.activeIndex}
            findInputRef={findInputRef} replaceInputRef={replaceInputRef}
            onQueryChange={(q) => { rtRef.current.findQuery = q; setFindQuery(q); syncFindQuery(q, rtRef.current.findMatchCase, true) }}
            onReplacementChange={setReplaceDraft}
            onMatchCaseChange={(mc) => { rtRef.current.findMatchCase = mc; setFindMatchCase(mc); syncFindQuery(rtRef.current.findQuery, mc, false) }}
            onToggleReplaceExpanded={() => setReplaceExpanded((prev) => { if (!prev) focusFindInput('replace'); return !prev })}
            onRequestFindFocus={() => focusFindInput('find')}
            onRequestReplaceFocus={() => { setReplaceExpanded(true); focusFindInput('replace') }}
            onFindNext={() => handleFindStep(1)} onFindPrev={() => handleFindStep(-1)}
            onReplaceCurrent={handleReplaceCurrent} onReplaceAll={handleReplaceAll} onClose={closeFindBar}
          />
        ) : null}

        {showToolbar && !findOpen && effectiveMode === 'wysiwyg' && canEdit && activeState.table !== null ? (
          <div className="helmx-md-table-bar" role="toolbar" aria-label={t('tableToolbarLabel')} data-md-table-bar="true">
            {TABLE_BAR_GROUPS.map((group, idx) => (
              <Fragment key={idx}>
                {idx > 0 ? <span className="helmx-md-toolbar-sep" aria-hidden="true" /> : null}
                <div className="helmx-md-toolbar-group">
                  {group.map((item) => (
                    <IconButton
                      key={item.id} variant="ghost" size="xs" icon={item.icon} label={t(item.labelKey)}
                      className={item.danger ? 'helmx-md-table-bar-danger' : undefined}
                      active={item.isActive?.(activeState.table!)}
                      disabled={toolbarDisabled || item.isDisabled?.(activeState.table!) === true}
                      onMouseDown={preventFocusLoss} onClick={() => { if (editorRef.current) item.run(editorRef.current) }}
                    />
                  ))}
                </div>
              </Fragment>
            ))}
          </div>
        ) : null}

        {warningSlot != null ? <div className="helmx-md-warnings">{warningSlot}</div> : null}
        {fallbackError !== null ? (
          <div className="helmx-md-warnings">
            <Callout tone="warn" title={t('fallbackTitle')}>
              <div>{t('fallbackBody')}</div>
              <div className="mono break-word">{fallbackError}</div>
            </Callout>
          </div>
        ) : null}
        {headerSlot != null ? <div className="helmx-md-header-slot">{headerSlot}</div> : null}

        <div ref={surfaceAnchorRef} className="helmx-md-surface-anchor">
          {effectiveMode === 'wysiwyg' ? (
            <div
              className="helmx-md-surface"
              {...selectionAsk.containerProps}
              onClick={(e) => {
                if (!canEdit || !(e.target instanceof Element)) return
                if (e.target.closest('.helmx-md-prosemirror, .helmx-md-frontmatter, button, a, input, textarea, select, [role="button"]')) return
                const pmRect = hostRef.current?.querySelector<HTMLElement>('.helmx-md-prosemirror')?.getBoundingClientRect()
                const clickedBelowDoc = pmRect !== undefined && pmRect.height > 0 ? e.clientY >= pmRect.bottom : true
                if (clickedBelowDoc && editorRef.current && !editorLoading && editorRef.current.focusTrailingParagraph()) return
                focusEditor('end')
              }}
            >
              {frontmatter.active ? (
                <div className="helmx-md-codeblock helmx-md-frontmatter">
                  <div className="helmx-md-codeblock-header helmx-md-frontmatter-header">
                    <span className="helmx-md-frontmatter-lang">
                      <span className="helmx-md-frontmatter-title">{t('frontmatterTitle')}</span>
                      <span className="helmx-md-frontmatter-sep" aria-hidden="true">·</span>
                      <span className="helmx-md-frontmatter-format mono" aria-hidden="true">yaml</span>
                    </span>
                    {canEdit ? (
                      <div className="helmx-md-codeblock-actions">
                        <Button
                          variant="ghost" size="xs" icon="trash-2" className="helmx-md-frontmatter-remove"
                          onClick={() => { commitFrontmatterChange({ ...INACTIVE_FRONTMATTER, hasBom: rtRef.current.frontmatter.hasBom, lineEnding: rtRef.current.frontmatter.lineEnding }); focusEditor('start') }}
                        >
                          {t('frontmatterRemove')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <textarea
                    ref={frontmatterTextareaRef}
                    rows={Math.max(1, frontmatter.rawYaml.split('\n').length)}
                    spellCheck={false} disabled={disabled} readOnly={readOnly}
                    aria-label={t('frontmatterTextareaLabel')}
                    className="helmx-md-frontmatter-textarea mono"
                    value={frontmatter.rawYaml}
                    onChange={(e) => commitFrontmatterChange({ ...rtRef.current.frontmatter, rawYaml: e.target.value })}
                    onKeyDown={(event) => {
                      const native = event.nativeEvent
                      if (native.isComposing || event.keyCode === 229) return
                      const ta = event.currentTarget
                      if (event.key === 'ArrowDown' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length) {
                        event.preventDefault(); focusEditor('start'); return
                      }
                      if (!event.shiftKey && handleSharedShortcuts(event, false)) return
                      if (onEditorKeyDown) {
                        const ctx = computeSourceCursorContext(ta.value, ta.selectionStart ?? 0, ta.selectionEnd ?? 0)
                        if (onEditorKeyDown(native, { ...ctx, inStructuredBlock: true, mode: 'wysiwyg' }) === true || native.defaultPrevented || event.defaultPrevented) {
                          event.preventDefault(); event.stopPropagation()
                        }
                      }
                    }}
                  />
                </div>
              ) : null}
              {editorLoading ? <div className="helmx-md-loading">{loadingContent ?? <LoadingState label={t('loadingEditor')} />}</div> : null}
              <div ref={hostRef} className={editorLoading ? 'helmx-md-host helmx-md-host--hidden' : 'helmx-md-host'} />
            </div>
          ) : (
            <Textarea
              ref={sourceTextareaRef} mono id={resolvedControlId} required={resolvedRequired ? true : undefined}
              invalid={resolvedInvalid}
              aria-label={ariaLabelProp ?? (resolvedControlId === undefined ? t('sourceTextareaLabel') : undefined)}
              aria-describedby={resolvedDescribedBy} placeholder={placeholder} disabled={disabled} readOnly={readOnly}
              rows={minRows} className="helmx-md-source-textarea" value={value}
              onCompositionStart={() => { rtRef.current.composing = true }}
              onCompositionEnd={() => { rtRef.current.composing = false }}
              onChange={(e) => {
                const ctx = recordSourceSelection(e.target)
                emitValueChange(e.target.value)
                latestRef.current.syncQuickPick(ctx, { allowOpen: !rtRef.current.composing })
                onCursorContextChange?.(ctx)
              }}
              onKeyDown={(event) => {
                const native = event.nativeEvent
                if (native.isComposing || event.keyCode === 229) return
                const ctx = recordSourceSelection(event.currentTarget)
                if (latestRef.current.interceptQuickPickKey(native, ctx)) { event.preventDefault(); event.stopPropagation(); return }
                if (findOpen && isPlainEscape(event)) { event.preventDefault(); event.stopPropagation(); closeFindBar(); return }
                if (onEditorKeyDown && (onEditorKeyDown(native, { ...ctx, mode: 'source' }) === true || native.defaultPrevented || event.defaultPrevented)) {
                  event.preventDefault(); event.stopPropagation(); return
                }
                if (canEdit && applySourceMarkdownShortcut(event.currentTarget, resolveEditorKeyIntent(native))) { event.preventDefault(); event.stopPropagation(); return }
                handleSharedShortcuts(event, true)
              }}
              onKeyUp={(e) => { const ctx = recordSourceSelection(e.currentTarget); latestRef.current.syncQuickPick(ctx, { allowOpen: false }); onCursorContextChange?.(ctx) }}
              onClick={(e) => { const ctx = recordSourceSelection(e.currentTarget); latestRef.current.syncQuickPick(ctx, { allowOpen: false }); onCursorContextChange?.(ctx) }}
              onSelect={(e) => { const ctx = recordSourceSelection(e.currentTarget); latestRef.current.syncQuickPick(ctx, { allowOpen: false }); onCursorContextChange?.(ctx) }}
            />
          )}

          {slashCommandsEnabled ? (
            <MarkdownSlashMenu
              open={slashOpen} query={slashQuery} items={visibleSlashItems} activeIndex={slashNav.activeIndex}
              anchor={slashAnchorRef.current} inputRef={surfaceAnchorRef} onActiveIndexChange={slashNav.hoverIndex}
              getItemRef={slashNav.getItemRef} onPickCommand={handlePickSlashCommand} onClose={dismissSlashMenu}
            />
          ) : null}

          {enableTemplateSlotInserter ? (
            <TemplateSlotQuickPick
              open={quickPickOpen} activeIndex={quickPickNav.activeIndex} allowedFormats={templateSlotFormats}
              onActiveIndexChange={quickPickNav.hoverIndex} getItemRef={quickPickNav.getItemRef}
              onPickPresetToken={handlePickQuickPreset} onOpenCustomBuilder={handleOpenCustomFromQuickPick}
            />
          ) : null}

          <CodeLanguagePicker
            open={codeLangPicker !== null} anchorEl={codeLangPicker?.anchorEl ?? null}
            currentLanguage={codeLangPicker?.language ?? ''} portalContainer={portalContainer}
            onSelectLanguage={(nextLang) => { const pos = codeLangPicker?.pos; setCodeLangPicker(null); editorRef.current?.setCodeBlockLanguage(pos, nextLang) }}
            onClose={() => { const a = codeLangPicker?.anchorEl; setCodeLangPicker(null); if (!a || !a.isConnected) editorRef.current?.focus() }}
          />
        </div>

        {enableSelectionBar ? (
          <SelectionAskBar
            open={selectionAsk.open} selectionText={selectionAsk.text} placement={selectionAsk.placement} anchorRect={selectionAsk.anchorRect}
            locale={locale} askLabel={askSelectionLabel} askTitle={askSelectionTitle} active={selectionBarEnabled}
            onAskSelection={onAskSelection !== undefined ? handleAskSelection : undefined}
            actions={selectionActions} onDismiss={dismissSelectionBar}
          />
        ) : null}

        {belowEditorSlot != null ? <div className="helmx-md-below-slot">{belowEditorSlot}</div> : null}
        {footerSlot != null ? <div className="helmx-md-footer-slot">{footerSlot}</div> : null}

        {typeof window !== 'undefined'
          ? codePreviewSlots.map((slot) => createPortal(editorHost.renderCodeBlockPreview({ language: slot.language, code: slot.code }), slot.container, slot.id))
          : null}
      </div>
    )
  },
)
MarkdownEditor.displayName = 'MarkdownEditor'
