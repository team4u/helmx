/**
 * Unified Headless Milkdown WYSIWYG + Markdown Source editor primitive (`@helmx/ui`).
 * Supports `document`, `field` (default), and `composer` variants (Fast Refresh compliant).
 */
import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  Fragment, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState,
  type AriaAttributes, type CSSProperties, type ChangeEvent, type ClipboardEvent,
  type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import type { TemplateSlotFormat } from '@helmx/protocol/browser'
import { Callout } from '../callout.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { joinClass } from '../join-class.js'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { Button, IconButton } from './Button.js'
import { useFieldControlProps } from './field-context.js'
import { Textarea } from './Input.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { useWysiwygEditor } from './markdown-editor/use-wysiwyg-editor.js'
import { LoadingState } from './FeedbackPrimitives.js'
import { composeMarkdownWithFrontmatter, extractMarkdownFrontmatter } from './markdown-frontmatter-model.js'
import { EditorLinkPopover, type EditorLinkTarget } from './markdown-editor/EditorLinkPopover.js'
import { useEditorCompletions } from './markdown-editor/use-editor-completions.js'
import { useEditorFind } from './markdown-editor/use-editor-find.js'
import { SegmentedControl } from './Tabs.js'
import { TemplateSlotBuilderPopover, TemplateSlotQuickPick } from './TemplateSlotInserter.js'
import { MarkdownSlashMenu } from './MarkdownSlashMenu.js'
import { MarkdownFindBar } from './MarkdownFindBar.js'
import { CodeLanguagePicker } from './CodeLanguagePicker.js'
import { isPlainNavKey, useArrowItemNavigation } from './roving-nav.js'
import { SelectionAskBar, type SelectionAskAction } from './SelectionAskBar.js'
import { useSelectionAsk, type SelectionAskExtracted } from './use-selection-ask.js'
import {
  BLOCK_TOOLBAR_GROUPS, EMPTY_ACTIVE_STATE, INLINE_ACTIONS, MARKDOWN_EDITOR_COPY, MARKDOWN_TOOLBAR_GROUPS, MARKDOWN_TOOLBAR_LINK_SHORTCUT,
  formatMarkdownToolbarTooltip, type MarkdownEditorCopyKey, type MarkdownEditorSlashCommand, type MarkdownToolbarItemSpec,
} from './markdown-editor/config.js'
import { applyInlineMarkToSource, applyLinkToSource, resolveEditorKeyIntent } from './markdown-editor/keymap.js'
import { useMarkdownEditorHost } from './markdown-editor/host-context.js'
import type {
  CodeBlockLabels, CodeLanguagePickerRequest, GitHubAlertLabels,
  MarkdownEditorActiveState, MarkdownEditorCursorContext, MarkdownEditorFocusPoint,
  MarkdownEditorFocusPointOptions, MarkdownEditorLoader, MarkdownEditorResolvedImage,
  MarkdownHardBreakStyle, MarkdownWysiwygEditorInstance,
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

const TABLE_BAR_GROUPS: ReadonlyArray<ReadonlyArray<MarkdownToolbarItemSpec>> = [
  [
    { id: 'row-before', icon: 'arrow-up', labelKey: 'tableAddRowBefore', isDisabled: (s) => s.table?.inHeaderRow === true, run: (e) => e.addTableRowBefore() },
    { id: 'row-after', icon: 'arrow-down', labelKey: 'tableAddRowAfter', run: (e) => e.addTableRowAfter() },
    { id: 'row-del', icon: 'minus', labelKey: 'tableDeleteRow', isDisabled: (s) => s.table?.inHeaderRow === true, run: (e) => e.deleteTableRow() },
  ],
  [
    { id: 'col-before', icon: 'arrow-left', labelKey: 'tableAddColBefore', run: (e) => e.addTableColBefore() },
    { id: 'col-after', icon: 'arrow-right', labelKey: 'tableAddColAfter', run: (e) => e.addTableColAfter() },
    { id: 'col-del', icon: 'x', labelKey: 'tableDeleteCol', run: (e) => e.deleteTableCol() },
  ],
  [
    { id: 'align-left', icon: 'align-left', labelKey: 'tableAlignLeft', isActive: (s) => s.table?.alignment === 'left', run: (e) => e.setTableColumnAlignment('left') },
    { id: 'align-center', icon: 'align-center', labelKey: 'tableAlignCenter', isActive: (s) => s.table?.alignment === 'center', run: (e) => e.setTableColumnAlignment('center') },
    { id: 'align-right', icon: 'align-right', labelKey: 'tableAlignRight', isActive: (s) => s.table?.alignment === 'right', run: (e) => e.setTableColumnAlignment('right') },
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

const hasDraggedFiles = (dt: DataTransfer | null): boolean =>
  Boolean(dt && ((dt.files && dt.files.length > 0) || (dt.types && Array.from(dt.types).includes('Files'))))

export const MarkdownEditor = React.forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor(props, ref) {
    const {
      variant = 'field', value, defaultMode = 'wysiwyg', mode: controlledMode,
      placeholder, disabled = false, readOnly = false, invalid, required, id,
      'aria-label': ariaLabelProp, 'aria-describedby': ariaDescribedByProp, 'aria-invalid': ariaInvalidProp,
      className, minRows, maxHeight, promptSafe = false, hardBreakStyle, highlightTemplateSlots = false,
      enableTemplateSlotInserter = false, enableSlashCommands, additionalSlashCommands, enableFindReplace, templateSlotFormats,
      toolbarVisible, toolbarLayout = 'full', allowSourceMode = true, forceSourceFallback = false,
      enableSelectionBar = false, onAskSelection, askSelectionLabel, askSelectionTitle, loadingContent,
      headerSlot, belowEditorSlot, footerSlot, warningSlot,
      onLinkClick, onUploadFiles, uploading: externalUploading = false,
      onEditorKeyDown, onCursorContextChange, loader,
    } = props

    const preset = VARIANT_PRESETS[variant]
    const locale = useUiLocale()
    const editorHost = useMarkdownEditorHost()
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
    const toolbarGroups = toolbarLayout === 'full' ? MARKDOWN_TOOLBAR_GROUPS : BLOCK_TOOLBAR_GROUPS
    const supportsFrontmatter = preset.supportsFrontmatter
    const slashCommandsEnabled = enableSlashCommands ?? preset.slashCommands
    const findReplaceEnabled = enableFindReplace ?? preset.findReplace

    const [uncontrolledMode, setUncontrolledMode] = useState<MarkdownEditorMode>(() =>
      forceSourceFallback ? 'source' : !allowSourceMode ? 'wysiwyg' : defaultMode,
    )
    const [fallbackError, setFallbackError] = useState<string | null>(null)
    const effectiveMode: MarkdownEditorMode = forceSourceFallback ? 'source' : !allowSourceMode && fallbackError === null ? 'wysiwyg' : (controlledMode ?? uncontrolledMode)

    const [linkTarget, setLinkTarget] = useState<EditorLinkTarget | null>(null)
    const [codeLangPicker, setCodeLangPicker] = useState<CodeLanguagePickerRequest | null>(null)
    const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
    const [internalUploadingCount, setInternalUploadingCount] = useState(0)
    const [isDragOver, setIsDragOver] = useState(false)

    const surfaceAnchorRef = useRef<HTMLDivElement | null>(null)
    const fileInputRef = useRef<HTMLInputElement | null>(null)
    const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
    const frontmatterTextareaRef = useRef<HTMLTextAreaElement | null>(null)
    const sourceSelectionRef = useRef({ start: value.length, end: value.length })

    const initRuntime = () => {
      const { frontmatter, body } = parseEditorFrontmatter(value, supportsFrontmatter)
      return {
        frontmatter, bodyValue: body,
        dragDepth: 0,
        pendingFocus: null as { pos?: 'start' | 'end' } | null,
        lastEmittedValue: null as string | null,
        prevSyncedValue: value,
        prevSyncedMode: effectiveMode,
        prevSupportsFrontmatter: supportsFrontmatter,
      }
    }
    const runtimeRef = useRef<ReturnType<typeof initRuntime> | null>(null)
    const rt = (runtimeRef.current ??= initRuntime())
    const [frontmatter, setFrontmatter] = useState(rt.frontmatter)

    const codeBlockLabels = useMemo<CodeBlockLabels>(() => ({
      enableWrap: t('codeEnableWrap'), disableWrap: t('codeDisableWrap'), copy: t('codeCopy'), copied: t('codeCopied'),
      editCode: t('codeEditButton'), collapseCode: t('codePreviewButton'), selectLanguage: t('codeSelectLanguage'),
    }), [t])
    const alertLabels = useMemo<GitHubAlertLabels>(() => ({
      note: t('alertNote'), tip: t('alertTip'), important: t('alertImportant'),
      warning: t('alertWarning'), caution: t('alertCaution'),
    }), [t])

    const attributes = useMemo(() => ({
      controlId: resolvedControlId, ariaLabel: resolvedAriaLabel, ariaDescribedBy: resolvedDescribedBy,
      ariaInvalid: resolvedInvalid, ariaRequired: resolvedRequired,
    }), [resolvedControlId, resolvedAriaLabel, resolvedDescribedBy, resolvedInvalid, resolvedRequired])
    const { hostRef, editorRef, editorLoading, activeState, codePreviewSlots } = useWysiwygEditor({
      enabled: effectiveMode === 'wysiwyg', loader, promptSafe, hardBreakStyle: effectiveHardBreakStyle,
      documentShortcuts: variant === 'document',
      settings: {
        editable: canEdit, placeholder, highlightTemplateSlots, codeBlockLabels, alertLabels, attributes,
        hasCodeBlockPreview: editorHost.hasCodeBlockPreview,
      },
      // Serialization strips trailing YAML newlines. Keep the local draft intact while the runtime loads.
      readBody: () => rt.bodyValue,
      onRequestCodeLanguagePicker: req => { if (canEdit) setCodeLangPicker(req) },
      onRequestLinkPopover: () => openLinkPopover(!linkTarget),
      onRequestFind: options => find.openFind(options),
      onFindMatchChange: state => find.onFindMatchChange(state),
      onUserMarkdownChange: body => {
        rt.bodyValue = body
        emitValueChange(composeEditorMarkdown(rt.frontmatter, body))
        if (editorRef.current) completions.sync(editorRef.current.getCursorContext(), 'edit')
      },
      onCursorContextChange: ctx => {
        completions.sync(ctx, 'selection')
        onCursorContextChange?.(ctx)
      },
      onKeyDown: (event, ctx) => interceptEditorKey(event, ctx, 'wysiwyg'),
      onSave: props.onSave, onLinkClick, resolveImageSrc: props.resolveImageSrc,
      onReady: instance => {
        if (rt.pendingFocus) {
          const { pos } = rt.pendingFocus
          rt.pendingFocus = null
          instance.focus(pos)
        }
        find.onReady(instance)
        props.onReady?.()
      },
      onError: error => {
        setFallbackError(error instanceof Error ? error.message : String(error))
        if (controlledMode === undefined) setUncontrolledMode('source')
        props.onModeChange?.('source')
      },
    })

    const latest = {
      props, value, effectiveMode, editorLoading, canEdit,
      supportsFrontmatter, allowSourceMode, forceSourceFallback, controlledMode,
      openFindBar: (opts?: { replace?: boolean }): boolean => find.openFind(opts), openLinkPopover,
    }
    const latestRef = useRef(latest)
    latestRef.current = latest

    const currentEditor = useCallback(() => latestRef.current.effectiveMode === 'wysiwyg' ? editorRef.current : null, [])
    const sourceSelection = useCallback(() => {
      const ta = sourceTextareaRef.current
      return ta ? { start: ta.selectionStart, end: ta.selectionEnd } : sourceSelectionRef.current
    }, [])

    const syncFrontmatterState = useCallback((nextFm: FrontmatterEditorState): void => {
      rt.frontmatter = nextFm
      setFrontmatter((prev) => (frontmatterStatesEqual(prev, nextFm) ? prev : nextFm))
    }, [rt])

    const emitValueChange = useCallback((nextValue: string, trackEmitted = true): void => {
      rt.lastEmittedValue = trackEmitted ? nextValue : null
      latestRef.current.value = nextValue
      latestRef.current.props.onChange(nextValue)
    }, [rt])

    const setMode = useCallback((nextMode: MarkdownEditorMode): void => {
      const L = latestRef.current
      if ((L.forceSourceFallback && nextMode === 'wysiwyg') || (!L.allowSourceMode && nextMode === 'source')) return
      if (L.controlledMode === undefined) setUncontrolledMode(nextMode)
      L.props.onModeChange?.(nextMode)
    }, [])

    const syncMarkdown = useCallback((text: string) => {
      const { frontmatter, body } = parseEditorFrontmatter(text, latestRef.current.supportsFrontmatter)
      syncFrontmatterState(frontmatter)
      rt.bodyValue = body
      return body
    }, [rt, syncFrontmatterState])

    const commitSourceTextEdit = useCallback((nextValue: string, start: number, end: number, opts?: { focus?: boolean; trackEmitted?: boolean }): void => {
      const ta = sourceTextareaRef.current
      sourceSelectionRef.current = { start, end }
      emitValueChange(nextValue, opts?.trackEmitted !== false)
      if (ta !== null) {
        queueMicrotask(() => {
          try {
            if (opts?.focus !== false) ta.focus()
            ta.setSelectionRange(start, end)
            latestRef.current.props.onCursorContextChange?.(computeSourceCursorContext(nextValue, start, end))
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
      const editor = currentEditor()
      if (editor) return editor.replaceBeforeCursor(safeDelete, insertFragment)
      const text = latestRef.current.value
      const selection = sourceSelection()
      const end = Math.max(0, Math.min(selection.end, text.length))
      const start = Math.max(0, Math.min(selection.start, end) - safeDelete)
      const caret = start + insertFragment.length
      commitSourceTextEdit(`${text.slice(0, start)}${insertFragment}${text.slice(end)}`, caret, caret)
    }, [commitSourceTextEdit, currentEditor, sourceSelection])

    const insertTextImpl = useCallback((fragment: string): void => {
      if (fragment === '') return
      const editor = currentEditor()
      if (editor) editor.insertText(fragment)
      else replaceBeforeCursorImpl(0, fragment)
    }, [currentEditor, replaceBeforeCursorImpl])

    const focusEditor = useCallback((pos?: 'start' | 'end'): void => {
      if (latestRef.current.effectiveMode === 'wysiwyg') {
        if (editorRef.current && !latestRef.current.editorLoading) editorRef.current.focus(pos)
        else rt.pendingFocus = { pos }
        return
      }
      const ta = sourceTextareaRef.current
      if (!ta) return
      try {
        ta.focus()
        if (pos === 'start' || pos === 'end') {
          const offset = pos === 'start' ? 0 : ta.value.length
          ta.setSelectionRange(offset, offset)
          sourceSelectionRef.current = { start: offset, end: offset }
        }
      } catch { /* ignore */ }
    }, [rt])

    const getCursorContext = useCallback((): MarkdownEditorCursorContext => {
      const editor = currentEditor()
      if (editor) return editor.getCursorContext()
      const { start, end } = sourceSelection()
      return computeSourceCursorContext(latestRef.current.value, start, end)
    }, [currentEditor, sourceSelection])

    const find = useEditorFind({
      enabled: findReplaceEnabled, canEdit, source: effectiveMode === 'source', editorRef,
      sourceRef: sourceTextareaRef, selectionRef: sourceSelectionRef, value, readValue: () => latestRef.current.value,
      onChange: emitValueChange, onOpen: () => setLinkTarget(null), focusEditor,
    })
    const completions = useEditorCompletions({
      source: effectiveMode === 'source', slots: canEdit && enableTemplateSlotInserter, slash: canEdit && slashCommandsEnabled,
      formats: templateSlotFormats, commands: additionalSlashCommands, upload: onUploadFiles ? triggerFileUpload : undefined,
      editorRef, surfaceRef: surfaceAnchorRef, getCursorContext, replaceBeforeCursor: replaceBeforeCursorImpl,
    })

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
      selectDomRange: range => !latestRef.current.editorLoading && (currentEditor()?.selectDomRange(range) ?? false),
      getCursorContext,
      replaceBeforeCursor: replaceBeforeCursorImpl,
      insertText: insertTextImpl,
      insertImage: (attrs) => {
        const src = attrs.src.trim()
        if (!src) return
        const editor = currentEditor()
        if (editor) editor.insertImage({ ...attrs, src })
        else insertTextImpl(`![${(attrs.alt ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')}](${src})`)
      },
      insertLink: (attrs) => {
        const href = attrs.href.trim()
        if (!href) return
        const editor = currentEditor()
        if (editor) editor.insertLink({ ...attrs, href })
        else replaceBeforeCursorImpl(attrs.replaceBefore ?? 0, `[${(attrs.text.trim() || href).replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')}](${href})`)
      },
      replaceAllPlainText: (nextText) => {
        const editor = currentEditor()
        if (editor) {
          syncFrontmatterState(INACTIVE_FRONTMATTER)
          rt.bodyValue = nextText
          editor.replaceAllPlainText(nextText)
        } else {
          commitSourceTextEdit(nextText, nextText.length, nextText.length, { trackEmitted: sourceTextareaRef.current !== null })
        }
      },
      applyMarkdownEdit: (nextValue) => {
        if (latestRef.current.effectiveMode === 'wysiwyg') {
          const body = syncMarkdown(nextValue)
          if (editorRef.current) {
            if (body !== editorRef.current.getMarkdown()) editorRef.current.applyMarkdownEdit(body)
            else emitValueChange(composeEditorMarkdown(rt.frontmatter, body))
          } else emitValueChange(nextValue)
          return
        }
        const selection = sourceSelection()
        const start = Math.max(0, Math.min(selection.start, nextValue.length))
        const end = Math.max(start, Math.min(selection.end, nextValue.length))
        commitSourceTextEdit(nextValue, start, end, { focus: false })
      },
      setCodeBlockLanguage: (pos, lang) => editorRef.current?.setCodeBlockLanguage(pos, lang),
      openFind: (opts) => latestRef.current.openFindBar(opts),
      getActiveState: () => currentEditor()?.getActiveState() ?? EMPTY_ACTIVE_STATE,
      getMode: () => latestRef.current.effectiveMode,
      setMode,
      getMarkdown: () => latestRef.current.effectiveMode === 'wysiwyg' && editorRef.current
        ? composeEditorMarkdown(rt.frontmatter, editorRef.current.getMarkdown())
        : latestRef.current.value,
    }), [commitSourceTextEdit, currentEditor, sourceSelection, emitValueChange, focusEditor, getCursorContext, insertTextImpl, syncMarkdown, replaceBeforeCursorImpl, rt, setMode, syncFrontmatterState])

    // ---- Shared selection bar: inline formatting + "Ask AI" over the WYSIWYG text selection ----

    const linkEnabled = canEdit && showToolbar && effectiveMode === 'wysiwyg' && !editorLoading
    if (!linkEnabled && linkTarget) setLinkTarget(null)
    const selectionBarEnabled = enableSelectionBar && effectiveMode === 'wysiwyg' && !editorLoading && !linkTarget && !completions.open
      && codeLangPicker === null && (canEdit || onAskSelection !== undefined)
    const extractWysiwygSelection = useCallback((_container: HTMLElement, selection: Selection, range: Range): SelectionAskExtracted<string> | null => {
      const prose = hostRef.current?.querySelector<HTMLElement>('.helmx-md-prosemirror')
      if (!prose || !prose.contains(range.startContainer) || !prose.contains(range.endContainer)) return null
      const startEl = range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement
      const endEl = range.endContainer.nodeType === 1 ? (range.endContainer as Element) : range.endContainer.parentElement
      if (startEl?.closest('.helmx-md-codeblock-header, .helmx-md-code-preview') || endEl?.closest('.helmx-md-codeblock-header, .helmx-md-code-preview')) return null
      const text = selection.toString()
      return text.trim() !== '' ? { text, data: text } : null
    }, [])
    const selectionAsk = useSelectionAsk({ containerRef: hostRef, enabled: selectionBarEnabled, extract: extractWysiwygSelection })
    const collapseWysiwygSelection = useCallback((): void => {
      const host = hostRef.current
      const sel = host?.ownerDocument?.getSelection?.()
      if (!host || !sel || sel.isCollapsed || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (!host.contains(range.startContainer) && !host.contains(range.endContainer)) return
      try { sel.collapseToEnd() } catch { try { sel.removeAllRanges() } catch { /* ignore */ } }
    }, [])
    const openLinkPopoverFromSelection = useCallback((): void => { latestRef.current.openLinkPopover(true) }, [])
    const selectionActions = useMemo<ReadonlyArray<SelectionAskAction> | undefined>(() => canEdit ? [
      ...INLINE_ACTIONS.map(item => ({
        id: item.id, icon: item.icon, label: t(item.labelKey), active: item.isActive?.(activeState),
        title: formatMarkdownToolbarTooltip(t(item.labelKey), item.shortcut),
        onSelect: () => { if (editorRef.current) item.run(editorRef.current) },
      })),
      { id: 'link', icon: 'link', label: t('link'), title: formatMarkdownToolbarTooltip(t('link'), MARKDOWN_TOOLBAR_LINK_SHORTCUT), active: activeState.linkHref !== null, onSelect: openLinkPopoverFromSelection },
    ] : undefined, [activeState, canEdit, openLinkPopoverFromSelection, t])
    const handleAskSelection = useCallback((text: string): void => {
      selectionAsk.clear(false); collapseWysiwygSelection(); latestRef.current.props.onAskSelection?.(text)
    }, [collapseWysiwygSelection, selectionAsk.clear])
    const dismissSelectionBar = useCallback((): void => { selectionAsk.clear(false); collapseWysiwygSelection() }, [collapseWysiwygSelection, selectionAsk.clear])

    function openLinkPopover(open: boolean): boolean {
      if (!open) {
        setLinkTarget(null)
        return true
      }
      const editor = editorRef.current
      if (!linkEnabled || !editor) return false
      const { href, text } = editor.getLinkContext()
      setLinkTarget({ href: href ?? editor.getActiveState().linkHref ?? '', text, anchor: selectionAsk.anchorRect })
      return true
    }

    function interceptEditorKey(event: KeyboardEvent, ctx: MarkdownEditorCursorContext, mode: MarkdownEditorMode): boolean {
      if (completions.onKeyDown(event, ctx)) return true
      if (find.bar.open && event.key === 'Escape' && isPlainNavKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        find.bar.onClose()
        return true
      }
      return onEditorKeyDown?.(event, { ...ctx, mode }) === true || event.defaultPrevented
    }

    // ---- Controlled value & UI synchronization ----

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

    useIsomorphicLayoutEffect(() => {
      const pending = rt.lastEmittedValue
      const modeChanged = effectiveMode !== rt.prevSyncedMode || supportsFrontmatter !== rt.prevSupportsFrontmatter
      if (!modeChanged && value === rt.prevSyncedValue && pending === null) return
      rt.prevSyncedValue = value
      rt.prevSyncedMode = effectiveMode
      rt.prevSupportsFrontmatter = supportsFrontmatter
      rt.lastEmittedValue = null
      if (effectiveMode !== 'wysiwyg') return
      if (!modeChanged && pending !== null && (value === pending || (pending.endsWith('\n') && value === pending.slice(0, -1)))) return
      const body = syncMarkdown(value)
      if (editorRef.current && body !== editorRef.current.getMarkdown()) {
        editorRef.current.setMarkdown(body, variant === 'document' ? { preserveSelection: true } : undefined)
      }
    })

    // ---- Source, Frontmatter, Root & File Upload handlers ----

    // Shared keymap: the same intents the WYSIWYG runtime resolves, applied to toolbar inputs, Source and frontmatter.
    const handleSharedShortcuts = (event: ReactKeyboardEvent<HTMLElement>, allowFind: boolean): boolean => {
      const intent = resolveEditorKeyIntent(event.nativeEvent)
      if (intent === 'save' && latestRef.current.props.onSave) {
        event.preventDefault(); event.stopPropagation(); latestRef.current.props.onSave(); return true
      }
      if (allowFind && (intent === 'find' || intent === 'replace') && find.openFind({ replace: intent === 'replace' })) {
        event.preventDefault()
        event.stopPropagation()
        return true
      }
      return false
    }

    const recordSourceSelection = (ta: HTMLTextAreaElement): MarkdownEditorCursorContext => {
      const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? start
      sourceSelectionRef.current = { start, end }
      return computeSourceCursorContext(ta.value, start, end)
    }

    const syncSourceSelection = (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
      const ctx = recordSourceSelection(event.currentTarget)
      completions.sync(ctx, 'selection')
      onCursorContextChange?.(ctx)
    }

    useEffect(() => {
      const el = frontmatterTextareaRef.current
      if (!el || typeof window === 'undefined' || effectiveMode !== 'wysiwyg' || !frontmatter.active) return
      el.style.height = 'auto'
      if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
    }, [effectiveMode, frontmatter.active, frontmatter.rawYaml])

    const commitFrontmatterChange = (nextFm: FrontmatterEditorState): void => {
      syncFrontmatterState(nextFm)
      emitValueChange(composeEditorMarkdown(nextFm, editorRef.current ? editorRef.current.getMarkdown() : rt.bodyValue))
    }

    const dispatchFilesUpload = async (files: File[]): Promise<void> => {
      const uploader = latestRef.current.props.onUploadFiles
      if (!uploader || !latestRef.current.canEdit || files.length === 0) return
      setInternalUploadingCount((c) => c + 1)
      try { await uploader(files) } finally { setInternalUploadingCount((c) => Math.max(0, c - 1)) }
    }
    function triggerFileUpload(): void { if (latestRef.current.canEdit && latestRef.current.props.onUploadFiles) fileInputRef.current?.click() }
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
        rt.dragDepth = 0; setIsDragOver(false)
        if (!canEdit || !onUploadFiles) return
        const files = Array.from(e.dataTransfer?.files ?? [])
        if (files.length > 0) { e.preventDefault(); e.stopPropagation(); void dispatchFilesUpload(files) }
        return
      }
      if (!onUploadFiles || !hasDraggedFiles(e.dataTransfer)) return
      if (kind === 'leave') {
        rt.dragDepth = Math.max(0, rt.dragDepth - 1)
        if (rt.dragDepth === 0) setIsDragOver(false)
        return
      }
      if (!canEdit) return
      e.preventDefault()
      if (kind === 'enter') rt.dragDepth += 1
      else if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      setIsDragOver(true)
    }

    const preventFocusLoss = (e: ReactMouseEvent<HTMLButtonElement>): void => e.preventDefault()
    const isUploading = externalUploading || internalUploadingCount > 0
    const toolbarDisabled = !canEdit || (effectiveMode === 'wysiwyg' && editorLoading)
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

    const linkPopover = (
      <EditorLinkPopover
        key="link" target={linkTarget} onOpenChange={openLinkPopover} active={activeState.linkHref !== null}
        editorRef={editorRef} portalContainer={portalContainer} disabled={toolbarDisabled} t={t} onLinkClick={onLinkClick}
        surfaceRef={toolbarLayout === 'blocks' ? surfaceAnchorRef : undefined}
      />
    )

    const uploadButton = onUploadFiles !== undefined ? (
      <IconButton key="upload" variant="ghost" size="xs" icon="paperclip" label={t('attachFile')}
        disabled={toolbarDisabled || isUploading} pending={isUploading} onClick={triggerFileUpload}
        onMouseDown={effectiveMode === 'wysiwyg' ? preventFocusLoss : undefined} />
    ) : null
    const renderToolbarGroup = (items: readonly MarkdownToolbarItemSpec[], index: number) => (
      <Fragment key={index}>
        {index > 0 ? <span className="helmx-md-toolbar-sep" aria-hidden="true" /> : null}
        <div className="helmx-md-toolbar-group">
          {items.map(item => {
            if ('kind' in item) return item.kind === 'upload' ? uploadButton : linkPopover
            const label = t(item.labelKey)
            return (
              <IconButton
                key={item.id} variant="ghost" size="xs" icon={item.icon} label={label}
                className={item.danger ? 'helmx-md-table-bar-danger' : undefined}
                title={formatMarkdownToolbarTooltip(label, item.shortcut)}
                active={item.isActive?.(activeState)} disabled={toolbarDisabled || item.isDisabled?.(activeState) === true}
                onMouseDown={preventFocusLoss} onClick={() => { if (editorRef.current) item.run(editorRef.current) }}
              />
            )
          })}
        </div>
      </Fragment>
    )

    const slotBuilderPopover = enableTemplateSlotInserter ? (
      <TemplateSlotBuilderPopover
        {...completions.builder} disabled={showToolbar ? toolbarDisabled : !canEdit}
        showTriggerButton={showToolbar} portalContainer={portalContainer}
        onInsertToken={insertTextImpl} onCancelFocusEditor={focusEditor}
      />
    ) : null

    return (
      <div
        ref={setPortalContainer}
        className={rootClassName}
        style={rootStyle}
        data-variant={variant}
        data-mode={effectiveMode}
        onKeyDown={(e) => { if (!e.defaultPrevented && !isImeComposingEvent(e)) handleSharedShortcuts(e, true) }}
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
              {effectiveMode === 'wysiwyg' ? toolbarGroups.map(renderToolbarGroup) : (
                <div className="helmx-md-toolbar-group">
                  <span className="helmx-md-source-badge">{t('sourceBadge')}</span>
                  {uploadButton}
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
                    if (next === 'wysiwyg') setFallbackError(null)
                    setMode(next)
                  }}
                />
              </div>
            ) : null}
          </div>
          </div>
        ) : slotBuilderPopover}
        {/* `blocks` layout has no link trigger; anchor the same form to the selection (or the surface top) instead. */}
        {showToolbar && effectiveMode === 'wysiwyg' && toolbarLayout === 'blocks' ? linkPopover : null}

        <MarkdownFindBar t={t} {...find.bar} />

        {showToolbar && !find.bar.open && effectiveMode === 'wysiwyg' && canEdit && activeState.table !== null ? (
          <div className="helmx-md-table-bar" role="toolbar" aria-label={t('tableToolbarLabel')} data-md-table-bar="true">
            {TABLE_BAR_GROUPS.map(renderToolbarGroup)}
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
                          onClick={() => { commitFrontmatterChange({ ...INACTIVE_FRONTMATTER, hasBom: rt.frontmatter.hasBom, lineEnding: rt.frontmatter.lineEnding }); focusEditor('start') }}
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
                    onChange={(e) => commitFrontmatterChange({ ...rt.frontmatter, rawYaml: e.target.value })}
                    onKeyDown={(event) => {
                      const native = event.nativeEvent
                      if (isImeComposingEvent(event)) return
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
              <div ref={hostRef} {...completions.composition} className={editorLoading ? 'helmx-md-host helmx-md-host--hidden' : 'helmx-md-host'} />
            </div>
          ) : (
            <Textarea
              ref={sourceTextareaRef} mono id={resolvedControlId} required={resolvedRequired ? true : undefined}
              invalid={resolvedInvalid}
              aria-label={ariaLabelProp ?? (resolvedControlId === undefined ? t('sourceTextareaLabel') : undefined)}
              aria-describedby={resolvedDescribedBy} placeholder={placeholder} disabled={disabled} readOnly={readOnly}
              rows={minRows} className="helmx-md-source-textarea" value={value}
              {...completions.composition}
              onChange={(e) => {
                const ctx = recordSourceSelection(e.target)
                emitValueChange(e.target.value)
                completions.sync(ctx, 'edit')
                onCursorContextChange?.(ctx)
              }}
              onKeyDown={(event) => {
                const native = event.nativeEvent
                if (isImeComposingEvent(event)) return
                const ctx = recordSourceSelection(event.currentTarget)
                if (interceptEditorKey(native, ctx, 'source')) {
                  event.preventDefault(); event.stopPropagation(); return
                }
                if (canEdit && applySourceMarkdownShortcut(event.currentTarget, resolveEditorKeyIntent(native))) { event.preventDefault(); event.stopPropagation(); return }
                handleSharedShortcuts(event, true)
              }}
              onKeyUp={syncSourceSelection}
              onClick={syncSourceSelection}
              onSelect={syncSourceSelection}
            />
          )}

          {completions.slashMenu && <MarkdownSlashMenu {...completions.slashMenu} />}
          {completions.quickPick && <TemplateSlotQuickPick {...completions.quickPick} />}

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
