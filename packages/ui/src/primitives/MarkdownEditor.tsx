/**
 * Unified Headless Milkdown WYSIWYG + Markdown Source editor primitive (`@helmx/ui`).
 *
 * Supports three container variants across Helmx core and plugins:
 * - `document`: full-height document editor (Notes, `SYSTEM.md`, standalone Markdown files);
 * - `field` (default): compact bordered form control wired to `<Field>` via `useFieldControlProps`;
 * - `composer`: frameless auto-growing chat composer with `hardBreakStyle: 'newline'` (`Shift+Enter`),
 *   clean multi-line paste, collapsible toolbar, and pre-Enter `onEditorKeyDown` interception.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type AriaAttributes,
  type CSSProperties,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import type { TemplateSlotFormat } from '@helmx/protocol/browser'
import { Callout } from '../callout.js'
import { joinClass } from '../join-class.js'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { Button, IconButton } from './Button.js'
import { useFieldControlProps } from './field-context.js'
import { Input, Textarea } from './Input.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from './keep-alive-context.js'
import { LoadingState } from './FeedbackPrimitives.js'
import {
  composeMarkdownWithFrontmatter,
  extractMarkdownFrontmatter,
} from './markdown-frontmatter-model.js'
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from './Popover.js'
import { SegmentedControl } from './Tabs.js'
import {
  TemplateSlotBuilderPopover,
  TemplateSlotQuickPick,
} from './TemplateSlotInserter.js'
import { MarkdownSlashMenu } from './MarkdownSlashMenu.js'
import { MarkdownFindBar } from './MarkdownFindBar.js'
import type {
  CompletionPopoverMeasurable,
  CompletionPopoverRectLike,
} from './CompletionPopoverShell.js'
import { CodeLanguagePicker } from './CodeLanguagePicker.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'
import { useListKeyboardNav } from './use-list-keyboard-nav.js'
import {
  MARKDOWN_EDITOR_COPY,
  MARKDOWN_TOOLBAR_FIND_SHORTCUT,
  MARKDOWN_TOOLBAR_GROUPS,
  MARKDOWN_TOOLBAR_LINK_SHORTCUT,
  buildPresetQuickToken,
  extractSlashCommandQuery,
  filterMarkdownSlashCommands,
  filterTemplateSlotPresets,
  formatMarkdownToolbarTooltip,
  hasTrailingDoubleBraceTrigger,
  isStrictModModifier,
  resolveEditorShortcutKeyLower,
  type MarkdownSlashCommandSpec,
} from './markdown-editor/config.js'
import {
  extractFindSeedFromSelection,
  findClosestMatchIndex,
  findLiteralRangesInText,
  isFindShortcut,
  isReplaceShortcut,
  replaceAllInPlainText,
  stepMatchIndex,
} from './markdown-editor/find-replace.js'
import { useMarkdownEditorHost } from './markdown-editor/host-context.js'
import {
  defaultMarkdownEditorLoader,
  type CodeBlockLabels,
  type CodeBlockPreviewSlot,
  type CodeLanguagePickerRequest,
  type MarkdownEditorActiveState,
  type MarkdownEditorCursorContext,
  type MarkdownEditorFocusPoint,
  type MarkdownEditorFocusPointOptions,
  type MarkdownEditorLoader,
  type MarkdownEditorResolvedImage,
  type MarkdownFindMatchState,
  type MarkdownHardBreakStyle,
  type MarkdownWysiwygEditorInstance,
} from './markdown-editor/loader.js'

export type MarkdownEditorVariant = 'document' | 'field' | 'composer'
export type MarkdownEditorMode = 'wysiwyg' | 'source'

export interface MarkdownEditorKeyContext extends MarkdownEditorCursorContext {
  mode: MarkdownEditorMode
}

export interface MarkdownEditorHandle {
  focus: (pos?: 'start' | 'end') => void
  focusAtPoint: (point: MarkdownEditorFocusPoint, options?: MarkdownEditorFocusPointOptions) => boolean
  getCursorContext: () => MarkdownEditorCursorContext
  replaceBeforeCursor: (deleteChars: number, insertText: string) => void
  insertText: (fragment: string) => void
  insertImage: (attrs: { src: string; alt?: string; title?: string }) => void
  insertLink: (attrs: { href: string; text: string }) => void
  replaceAllPlainText: (text: string) => void
  applyMarkdownEdit: (next: string) => void
  setCodeBlockLanguage: (pos: number | undefined, language: string) => void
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
  /** Enable standalone empty-line `/` complex-block command menu (`true` by default for `variant="document"`). */
  enableSlashCommands?: boolean
  /** Enable sticky in-document Find & Replace bar (`true` by default for `variant="document"`). */
  enableFindReplace?: boolean
  /** Optional allowlist of `@format` slot presets shown in the template slot inserter. */
  templateSlotFormats?: ReadonlyArray<TemplateSlotFormat>
  toolbarVisible?: boolean
  /** Allow switching to Markdown Source mode (`true` by default; `false` hides the mode toggle for pure WYSIWYG surfaces). */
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

const INITIAL_ACTIVE_STATE: MarkdownEditorActiveState = {
  headingLevel: 0,
  bold: false,
  italic: false,
  strike: false,
  inlineCode: false,
  codeBlock: false,
  codeBlockLanguage: '',
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  linkHref: null,
  table: null,
}

interface FrontmatterEditorState {
  active: boolean
  rawYaml: string
  closeFence: '---' | '...'
  hasBom: boolean
  lineEnding: '\r\n' | '\n'
}

const INACTIVE_FRONTMATTER: FrontmatterEditorState = {
  active: false,
  rawYaml: '',
  closeFence: '---',
  hasBom: false,
  lineEnding: '\n',
}

function parseEditorFrontmatter(
  text: string,
  enabled: boolean,
): { frontmatter: FrontmatterEditorState; body: string } {
  if (!enabled) return { frontmatter: INACTIVE_FRONTMATTER, body: text }
  const extracted = extractMarkdownFrontmatter(text)
  if (extracted === null) return { frontmatter: INACTIVE_FRONTMATTER, body: text }
  return {
    frontmatter: {
      active: true,
      rawYaml: extracted.rawYaml,
      closeFence: extracted.closeFence,
      hasBom: extracted.hasBom,
      lineEnding: extracted.lineEnding,
    },
    body: extracted.body,
  }
}

function frontmatterStatesEqual(a: FrontmatterEditorState, b: FrontmatterEditorState): boolean {
  return (
    a.active === b.active &&
    a.rawYaml === b.rawYaml &&
    a.closeFence === b.closeFence &&
    a.hasBom === b.hasBom &&
    a.lineEnding === b.lineEnding
  )
}

function composeEditorMarkdown(fm: FrontmatterEditorState, body: string): string {
  if (!fm.active) return body
  return composeMarkdownWithFrontmatter({
    rawYaml: fm.rawYaml,
    body,
    closeFence: fm.closeFence,
    hasBom: fm.hasBom,
    lineEnding: fm.lineEnding,
  })
}

const FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const STRUCTURED_SOURCE_LINE_RE = /^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?|\|)/

function computeSourceCursorContext(text: string, selectionStart: number, selectionEnd: number): MarkdownEditorCursorContext {
  const clampedStart = Math.max(0, Math.min(selectionStart, text.length))
  const clampedEnd = Math.max(clampedStart, Math.min(selectionEnd, text.length))
  const empty = clampedStart === clampedEnd
  const before = text.slice(0, clampedStart)
  const lines = before.split('\n')

  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]!
    if (!inFence) {
      const m = FENCE_LINE_RE.exec(line)
      if (m !== null) {
        inFence = true
        fenceChar = m[1]![0]!
        fenceLen = m[1]!.length
      }
    } else {
      const closeRe = fenceChar === '`'
        ? new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`)
        : new RegExp(`^[ \\t]{0,3}~{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        inFence = false
      }
    }
  }

  const currentLine = lines[lines.length - 1] ?? ''
  const inStructuredBlock = inFence || STRUCTURED_SOURCE_LINE_RE.test(currentLine)

  const after = text.slice(clampedEnd)

  return {
    textBeforeCursor: before,
    textAfterCursor: after,
    hasSelection: !empty,
    hasTextSelection: !empty && text.slice(clampedStart, clampedEnd).trim() !== '',
    isAtDocStart: empty && clampedStart === 0,
    isAtDocEnd: empty && clampedEnd === text.length,
    inStructuredBlock,
  }
}

export const MarkdownEditor = React.forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor(
    {
      variant = 'field',
      value,
      onChange,
      defaultMode = 'wysiwyg',
      mode: controlledMode,
      onModeChange,
      placeholder,
      disabled = false,
      readOnly = false,
      invalid,
      required,
      id,
      'aria-label': ariaLabelProp,
      'aria-describedby': ariaDescribedByProp,
      'aria-invalid': ariaInvalidProp,
      className,
      minRows,
      maxHeight,
      promptSafe = false,
      hardBreakStyle,
      highlightTemplateSlots = false,
      enableTemplateSlotInserter = false,
      enableSlashCommands,
      enableFindReplace,
      templateSlotFormats,
      toolbarVisible,
      allowSourceMode = true,
      forceSourceFallback = false,
      headerSlot,
      belowEditorSlot,
      footerSlot,
      warningSlot,
      onSave,
      onLinkClick,
      resolveImageSrc,
      onUploadFiles,
      uploading: externalUploading = false,
      onEditorKeyDown,
      onCursorContextChange,
      onReady,
      loader,
    },
    ref,
  ) {
    const locale = useUiLocale()
    const editorHost = useMarkdownEditorHost()
    const keepAliveBoundary = useKeepAliveBoundary()
    const editorHostRef = useRef(editorHost)
    editorHostRef.current = editorHost

    const t = useCallback(
      (entry: (typeof MARKDOWN_EDITOR_COPY)[keyof typeof MARKDOWN_EDITOR_COPY]) =>
        resolveLocalizedText(entry, locale),
      [locale],
    )

    const fieldControlProps = useFieldControlProps({
      id,
      required,
      invalid,
      'aria-invalid': ariaInvalidProp,
      'aria-describedby': ariaDescribedByProp,
    })

    const resolvedControlId = variant === 'field' ? fieldControlProps.id : id
    const resolvedRequired = variant === 'field' ? fieldControlProps.required === true : required === true
    const resolvedInvalid =
      variant === 'field'
        ? fieldControlProps['aria-invalid'] === true || fieldControlProps['aria-invalid'] === 'true'
        : invalid === true || ariaInvalidProp === true || ariaInvalidProp === 'true'
    const resolvedDescribedBy =
      variant === 'field' ? fieldControlProps['aria-describedby'] : ariaDescribedByProp
    const resolvedAriaLabel = ariaLabelProp ?? (resolvedControlId === undefined ? t(MARKDOWN_EDITOR_COPY.defaultEditorAriaLabel) : undefined)

    const effectiveHardBreakStyle: MarkdownHardBreakStyle =
      hardBreakStyle ?? (variant === 'composer' ? 'newline' : 'backslash')
    const showToolbar = toolbarVisible ?? variant !== 'composer'
    const canEdit = !disabled && !readOnly
    const supportsFrontmatter = variant !== 'composer'
    const slashCommandsEnabled = enableSlashCommands ?? variant === 'document'
    const findReplaceEnabled = enableFindReplace ?? variant === 'document'

    const initialParsedRef = useRef<{ frontmatter: FrontmatterEditorState; body: string } | null>(null)
    if (initialParsedRef.current === null) {
      initialParsedRef.current = parseEditorFrontmatter(value, supportsFrontmatter)
    }
    const [frontmatter, setFrontmatter] = useState<FrontmatterEditorState>(
      () => initialParsedRef.current!.frontmatter,
    )
    const frontmatterRef = useRef<FrontmatterEditorState>(frontmatter)
    frontmatterRef.current = frontmatter
    const bodyValueRef = useRef<string>(initialParsedRef.current.body)
    const supportsFrontmatterRef = useRef<boolean>(supportsFrontmatter)
    supportsFrontmatterRef.current = supportsFrontmatter
    const frontmatterTextareaRef = useRef<HTMLTextAreaElement | null>(null)

    const syncFrontmatterState = useCallback((nextFm: FrontmatterEditorState): void => {
      frontmatterRef.current = nextFm
      setFrontmatter((prev) => (frontmatterStatesEqual(prev, nextFm) ? prev : nextFm))
    }, [])

    const [uncontrolledMode, setUncontrolledMode] = useState<MarkdownEditorMode>(() =>
      forceSourceFallback ? 'source' : !allowSourceMode ? 'wysiwyg' : defaultMode,
    )
    const [fallbackError, setFallbackError] = useState<string | null>(null)
    const requestedMode = controlledMode ?? uncontrolledMode
    const effectiveMode: MarkdownEditorMode = forceSourceFallback
      ? 'source'
      : !allowSourceMode && fallbackError === null
        ? 'wysiwyg'
        : requestedMode
    const [editorLoading, setEditorLoading] = useState<boolean>(false)
    const [editorReadySeq, setEditorReadySeq] = useState<number>(0)
    const [activeState, setActiveState] = useState<MarkdownEditorActiveState>(INITIAL_ACTIVE_STATE)
    const [linkOpen, setLinkOpen] = useState<boolean>(false)
    const [linkDraft, setLinkDraft] = useState<string>('')
    const [linkTextDraft, setLinkTextDraft] = useState<string>('')
    const linkInitialTextRef = useRef<string>('')
    const [findOpen, setFindOpen] = useState<boolean>(false)
    const [replaceExpanded, setReplaceExpanded] = useState<boolean>(false)
    const [findQuery, setFindQuery] = useState<string>('')
    const [replaceDraft, setReplaceDraft] = useState<string>('')
    const [findMatchCase, setFindMatchCase] = useState<boolean>(false)
    const [wysiwygFindMatch, setWysiwygFindMatch] = useState<MarkdownFindMatchState>({
      count: 0,
      activeIndex: -1,
    })
    const [sourceFindActiveIndex, setSourceFindActiveIndex] = useState<number>(-1)
    const findInputRef = useRef<HTMLInputElement | null>(null)
    const replaceInputRef = useRef<HTMLInputElement | null>(null)
    const [builderOpen, setBuilderOpen] = useState<boolean>(false)
    const [codeLangPicker, setCodeLangPicker] = useState<CodeLanguagePickerRequest | null>(null)
    const [codePreviewSlots, setCodePreviewSlots] = useState<ReadonlyArray<CodeBlockPreviewSlot>>([])
    const [quickPickOpen, setQuickPickOpen] = useState<boolean>(false)
    const [quickPickDismissedPrefix, setQuickPickDismissedPrefix] = useState<string | null>(null)
    const [slashOpen, setSlashOpen] = useState<boolean>(false)
    const [slashQuery, setSlashQuery] = useState<string>('')
    const lastSlashCaretRectRef = useRef<CompletionPopoverRectLike | null>(null)
    const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
    const [internalUploadingCount, setInternalUploadingCount] = useState<number>(0)
    const [isDragOver, setIsDragOver] = useState<boolean>(false)

    const linkInputId = useId()
    const linkTextInputId = useId()

    const hostRef = useRef<HTMLDivElement | null>(null)
    const surfaceAnchorRef = useRef<HTMLDivElement | null>(null)
    const fileInputRef = useRef<HTMLInputElement | null>(null)
    const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
    const sourceSelectionRef = useRef<{ start: number; end: number }>({
      start: value.length,
      end: value.length,
    })
    const dragDepthRef = useRef<number>(0)
    const editorRef = useRef<MarkdownWysiwygEditorInstance | null>(null)
    const activeAbortControllerRef = useRef<AbortController | null>(null)
    const keepAliveRegistrationRef = useRef<{
      boundary: KeepAliveBoundaryHandle
      unregister: () => void
      touch: () => void
    } | null>(null)
    const mountedHostRef = useRef<HTMLDivElement | null>(null)
    const mountedConfigKeyRef = useRef<string>('')
    const mountedLoaderRef = useRef<MarkdownEditorLoader | null>(null)
    const pendingFocusRef = useRef<{ pos?: 'start' | 'end' } | null>(null)
    const lastEmittedValueRef = useRef<string | null>(null)
    const prevSyncedValueRef = useRef<string>(value)
    const prevSyncedModeRef = useRef<MarkdownEditorMode>(effectiveMode)

    const valueRef = useRef(value)
    valueRef.current = value
    const effectiveModeRef = useRef(effectiveMode)
    effectiveModeRef.current = effectiveMode
    const editorLoadingRef = useRef(editorLoading)
    editorLoadingRef.current = editorLoading
    const canEditRef = useRef(canEdit)
    canEditRef.current = canEdit
    const showToolbarRef = useRef(showToolbar)
    showToolbarRef.current = showToolbar
    const linkOpenRef = useRef(linkOpen)
    linkOpenRef.current = linkOpen
    const findReplaceEnabledRef = useRef(findReplaceEnabled)
    findReplaceEnabledRef.current = findReplaceEnabled
    const findOpenRef = useRef(findOpen)
    findOpenRef.current = findOpen
    const findQueryRef = useRef(findQuery)
    findQueryRef.current = findQuery
    const findMatchCaseRef = useRef(findMatchCase)
    findMatchCaseRef.current = findMatchCase
    const openFindBarRef = useRef<(opts?: { replace?: boolean }) => boolean>(() => false)
    const closeFindBarRef = useRef<() => void>(() => {})
    const toggleLinkPopoverRef = useRef<() => boolean>(() => false)
    const onChangeRef = useRef(onChange)
    onChangeRef.current = onChange
    const onModeChangeRef = useRef(onModeChange)
    onModeChangeRef.current = onModeChange
    const onSaveRef = useRef(onSave)
    onSaveRef.current = onSave
    const onLinkClickRef = useRef(onLinkClick)
    onLinkClickRef.current = onLinkClick
    const resolveImageSrcRef = useRef(resolveImageSrc)
    resolveImageSrcRef.current = resolveImageSrc
    const onUploadFilesRef = useRef(onUploadFiles)
    onUploadFilesRef.current = onUploadFiles
    const onEditorKeyDownRef = useRef(onEditorKeyDown)
    onEditorKeyDownRef.current = onEditorKeyDown
    const onCursorContextChangeRef = useRef(onCursorContextChange)
    onCursorContextChangeRef.current = onCursorContextChange
    const onReadyRef = useRef(onReady)
    onReadyRef.current = onReady
    const enableSlotInserterRef = useRef(enableTemplateSlotInserter)
    enableSlotInserterRef.current = enableTemplateSlotInserter
    const quickPickOpenRef = useRef(quickPickOpen)
    quickPickOpenRef.current = quickPickOpen
    const dismissedPrefixRef = useRef(quickPickDismissedPrefix)
    dismissedPrefixRef.current = quickPickDismissedPrefix
    const slashEnabledRef = useRef(slashCommandsEnabled)
    slashEnabledRef.current = slashCommandsEnabled
    const slashOpenRef = useRef(slashOpen)
    slashOpenRef.current = slashOpen
    const slashQueryRef = useRef(slashQuery)
    slashQueryRef.current = slashQuery
    const slashDismissedPrefixRef = useRef<string | null>(null)

    const setMode = useCallback(
      (nextMode: MarkdownEditorMode): void => {
        if (forceSourceFallback && nextMode === 'wysiwyg') return
        if (!allowSourceMode && nextMode === 'source') return
        if (controlledMode === undefined) {
          setUncontrolledMode(nextMode)
        }
        onModeChangeRef.current?.(nextMode)
      },
      [allowSourceMode, controlledMode, forceSourceFallback],
    )

    const unregisterKeepAlive = useCallback((): void => {
      const reg = keepAliveRegistrationRef.current
      keepAliveRegistrationRef.current = null
      reg?.unregister()
    }, [])

    const destroyLiveEditor = useCallback((): void => {
      const ac = activeAbortControllerRef.current
      activeAbortControllerRef.current = null
      ac?.abort()
      const inst = editorRef.current
      editorRef.current = null
      mountedHostRef.current = null
      mountedConfigKeyRef.current = ''
      mountedLoaderRef.current = null
      lastEmittedValueRef.current = null
      setCodePreviewSlots([])
      unregisterKeepAlive()
      if (inst !== null) {
        inst.destroy()
      }
    }, [unregisterKeepAlive])

    const registerOrTouchKeepAlive = useCallback(
      (boundary: KeepAliveBoundaryHandle | null): void => {
        if (boundary === null) {
          unregisterKeepAlive()
          return
        }
        const existing = keepAliveRegistrationRef.current
        if (existing !== null && existing.boundary === boundary) {
          existing.touch()
          return
        }
        existing?.unregister()
        const reg = boundary.registerCleanup(destroyLiveEditor)
        keepAliveRegistrationRef.current = {
          boundary,
          unregister: reg.unregister,
          touch: reg.touch,
        }
      },
      [destroyLiveEditor, unregisterKeepAlive],
    )

    const getCurrentCursorContext = useCallback((): MarkdownEditorCursorContext => {
      if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
        return editorRef.current.getCursorContext()
      }
      const ta = sourceTextareaRef.current
      const text = valueRef.current
      const start = ta !== null ? ta.selectionStart : sourceSelectionRef.current.start
      const end = ta !== null ? ta.selectionEnd : sourceSelectionRef.current.end
      return computeSourceCursorContext(text, start, end)
    }, [])

    const commitSourceTextEdit = useCallback(
      (
        nextValue: string,
        nextStart: number,
        nextEnd: number,
        options?: { focus?: boolean; trackEmitted?: boolean },
      ): void => {
        const ta = sourceTextareaRef.current
        sourceSelectionRef.current = { start: nextStart, end: nextEnd }
        valueRef.current = nextValue
        lastEmittedValueRef.current = options?.trackEmitted === false ? null : nextValue
        onChangeRef.current(nextValue)
        if (ta !== null) {
          queueMicrotask(() => {
            try {
              if (options?.focus !== false) ta.focus()
              ta.setSelectionRange(nextStart, nextEnd)
              onCursorContextChangeRef.current?.(computeSourceCursorContext(nextValue, nextStart, nextEnd))
            } catch {
              // Ignore focus/selection errors in non-interactive DOM environments.
            }
          })
        }
      },
      [],
    )

    const replaceBeforeCursorImpl = useCallback((deleteChars: number, insertFragment: string): void => {
      const safeDelete = Math.max(0, deleteChars)
      if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
        editorRef.current.replaceBeforeCursor(safeDelete, insertFragment)
        return
      }
      const ta = sourceTextareaRef.current
      const currentText = valueRef.current
      const rawStart = ta !== null ? ta.selectionStart : sourceSelectionRef.current.start
      const rawEnd = ta !== null ? ta.selectionEnd : sourceSelectionRef.current.end
      const end = Math.max(0, Math.min(rawEnd, currentText.length))
      const start = Math.max(0, Math.min(rawStart, end) - safeDelete)
      const nextValue = `${currentText.slice(0, start)}${insertFragment}${currentText.slice(end)}`
      const nextCaret = start + insertFragment.length
      commitSourceTextEdit(nextValue, nextCaret, nextCaret)
    }, [commitSourceTextEdit])

    const insertTextImpl = useCallback((fragment: string): void => {
      if (fragment === '') return
      if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
        editorRef.current.insertText(fragment)
        return
      }
      const ta = sourceTextareaRef.current
      const currentText = valueRef.current
      const rawStart = ta !== null ? ta.selectionStart : sourceSelectionRef.current.start
      const rawEnd = ta !== null ? ta.selectionEnd : sourceSelectionRef.current.end
      const start = Math.max(0, Math.min(rawStart, currentText.length))
      const end = Math.max(start, Math.min(rawEnd, currentText.length))
      const nextValue = `${currentText.slice(0, start)}${fragment}${currentText.slice(end)}`
      const nextCaret = start + fragment.length
      commitSourceTextEdit(nextValue, nextCaret, nextCaret)
    }, [commitSourceTextEdit])

    const insertImageImpl = useCallback(
      (attrs: { src: string; alt?: string; title?: string }): void => {
        const src = attrs.src.trim()
        if (src === '') return
        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          editorRef.current.insertImage({ ...attrs, src })
          return
        }
        const safeAlt = (attrs.alt ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')
        insertTextImpl(`![${safeAlt}](${src})`)
      },
      [insertTextImpl],
    )

    const insertLinkImpl = useCallback(
      (attrs: { href: string; text: string }): void => {
        const href = attrs.href.trim()
        if (href === '') return
        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          editorRef.current.insertLink({ ...attrs, href })
          return
        }
        const safeLabel = (attrs.text.trim() || href).replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')
        insertTextImpl(`[${safeLabel}](${href})`)
      },
      [insertTextImpl],
    )

    const replaceAllPlainTextImpl = useCallback((nextText: string): void => {
      if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
        syncFrontmatterState(INACTIVE_FRONTMATTER)
        bodyValueRef.current = nextText
        editorRef.current.replaceAllPlainText(nextText)
        return
      }
      const nextCaret = nextText.length
      commitSourceTextEdit(nextText, nextCaret, nextCaret, {
        trackEmitted: sourceTextareaRef.current !== null,
      })
    }, [commitSourceTextEdit, syncFrontmatterState])

    const focusEditor = useCallback((pos?: 'start' | 'end'): void => {
      if (effectiveModeRef.current === 'wysiwyg') {
        if (editorRef.current !== null && !editorLoadingRef.current) {
          editorRef.current.focus(pos)
        } else {
          pendingFocusRef.current = { pos }
        }
        return
      }
      const ta = sourceTextareaRef.current
      if (ta === null) return
      try {
        ta.focus()
        if (pos === 'start') {
          ta.setSelectionRange(0, 0)
          sourceSelectionRef.current = { start: 0, end: 0 }
        } else if (pos === 'end') {
          const len = ta.value.length
          ta.setSelectionRange(len, len)
          sourceSelectionRef.current = { start: len, end: len }
        }
      } catch {
        // Ignore non-interactive DOM errors.
      }
    }, [])

    const focusEditorAtPoint = useCallback(
      (point: MarkdownEditorFocusPoint, options?: MarkdownEditorFocusPointOptions): boolean => {
        if (effectiveModeRef.current === 'wysiwyg') {
          if (editorRef.current !== null && !editorLoadingRef.current) {
            return editorRef.current.focusAtPoint(point, options)
          }
          return false
        }
        const ta = sourceTextareaRef.current
        if (ta === null) return false
        try {
          ta.focus({ preventScroll: true })
          return true
        } catch {
          try {
            ta.focus()
            return true
          } catch {
            return false
          }
        }
      },
      [],
    )

    const codeBlockLabels = useMemo<CodeBlockLabels>(
      () => ({
        enableWrap: t(MARKDOWN_EDITOR_COPY.codeEnableWrap),
        disableWrap: t(MARKDOWN_EDITOR_COPY.codeDisableWrap),
        copy: t(MARKDOWN_EDITOR_COPY.codeCopy),
        copied: t(MARKDOWN_EDITOR_COPY.codeCopied),
        editCode: t(MARKDOWN_EDITOR_COPY.codeEditButton),
        collapseCode: t(MARKDOWN_EDITOR_COPY.codePreviewButton),
        selectLanguage: t(MARKDOWN_EDITOR_COPY.codeSelectLanguage),
      }),
      [t],
    )

    const setCodeBlockLanguageImpl = useCallback((pos: number | undefined, language: string): void => {
      editorRef.current?.setCodeBlockLanguage(pos, language)
    }, [])

    const applyMarkdownEditImpl = useCallback((nextValue: string): void => {
      if (effectiveModeRef.current === 'wysiwyg') {
        const parsed = parseEditorFrontmatter(nextValue, supportsFrontmatterRef.current)
        syncFrontmatterState(parsed.frontmatter)
        bodyValueRef.current = parsed.body
        if (editorRef.current !== null) {
          if (parsed.body !== editorRef.current.getMarkdown()) {
            editorRef.current.applyMarkdownEdit(parsed.body)
          } else {
            const nextFull = composeEditorMarkdown(parsed.frontmatter, parsed.body)
            valueRef.current = nextFull
            lastEmittedValueRef.current = nextFull
            onChangeRef.current(nextFull)
          }
          return
        }
        valueRef.current = nextValue
        lastEmittedValueRef.current = nextValue
        onChangeRef.current(nextValue)
        return
      }
      const ta = sourceTextareaRef.current
      const rawStart = ta !== null ? ta.selectionStart : sourceSelectionRef.current.start
      const rawEnd = ta !== null ? ta.selectionEnd : sourceSelectionRef.current.end
      const nextStart = Math.max(0, Math.min(rawStart, nextValue.length))
      const nextEnd = Math.max(nextStart, Math.min(rawEnd, nextValue.length))
      commitSourceTextEdit(nextValue, nextStart, nextEnd, { focus: false })
    }, [commitSourceTextEdit, syncFrontmatterState])

    useImperativeHandle(
      ref,
      (): MarkdownEditorHandle => ({
        focus: focusEditor,
        focusAtPoint: focusEditorAtPoint,
        getCursorContext: getCurrentCursorContext,
        replaceBeforeCursor: replaceBeforeCursorImpl,
        insertText: insertTextImpl,
        insertImage: insertImageImpl,
        insertLink: insertLinkImpl,
        replaceAllPlainText: replaceAllPlainTextImpl,
        applyMarkdownEdit: applyMarkdownEditImpl,
        setCodeBlockLanguage: setCodeBlockLanguageImpl,
        getActiveState: () =>
          effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null
            ? editorRef.current.getActiveState()
            : INITIAL_ACTIVE_STATE,
        getMode: () => effectiveModeRef.current,
        setMode,
        getMarkdown: () =>
          effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null
            ? composeEditorMarkdown(frontmatterRef.current, editorRef.current.getMarkdown())
            : valueRef.current,
      }),
      [
        focusEditor,
        focusEditorAtPoint,
        getCurrentCursorContext,
        replaceBeforeCursorImpl,
        insertTextImpl,
        insertImageImpl,
        insertLinkImpl,
        replaceAllPlainTextImpl,
        applyMarkdownEditImpl,
        setCodeBlockLanguageImpl,
        setMode,
      ],
    )

    const syncQuickPickForContext = useCallback(
      (ctx: MarkdownEditorCursorContext, options?: { allowOpen?: boolean }): void => {
        const allowOpen = options?.allowOpen === true
        if (!enableSlotInserterRef.current || !canEditRef.current || ctx.hasSelection === true) {
          if (quickPickOpenRef.current) {
            quickPickOpenRef.current = false
            setQuickPickOpen(false)
          }
          return
        }
        if (hasTrailingDoubleBraceTrigger(ctx.textBeforeCursor, ctx.textAfterCursor)) {
          if (allowOpen && dismissedPrefixRef.current !== ctx.textBeforeCursor) {
            quickPickOpenRef.current = true
            setQuickPickOpen(true)
          }
        } else {
          if (dismissedPrefixRef.current !== null) {
            dismissedPrefixRef.current = null
            setQuickPickDismissedPrefix(null)
          }
          if (quickPickOpenRef.current) {
            quickPickOpenRef.current = false
            setQuickPickOpen(false)
          }
        }
      },
      [],
    )

    const visibleSlotPresets = useMemo(
      () => filterTemplateSlotPresets(templateSlotFormats),
      [templateSlotFormats],
    )
    const visibleSlotPresetsRef = useRef(visibleSlotPresets)
    visibleSlotPresetsRef.current = visibleSlotPresets
    const quickPickTotalItems = visibleSlotPresets.length + 1

    const handlePickQuickPreset = useCallback(
      (token: string): void => {
        quickPickOpenRef.current = false
        setQuickPickOpen(false)
        dismissedPrefixRef.current = null
        setQuickPickDismissedPrefix(null)
        replaceBeforeCursorImpl(2, token)
      },
      [replaceBeforeCursorImpl],
    )

    const handleOpenCustomFromQuickPick = useCallback((): void => {
      quickPickOpenRef.current = false
      setQuickPickOpen(false)
      dismissedPrefixRef.current = null
      setQuickPickDismissedPrefix(null)
      replaceBeforeCursorImpl(2, '')
      setBuilderOpen(true)
    }, [replaceBeforeCursorImpl])

    const quickPickNav = useListKeyboardNav({
      count: quickPickTotalItems,
      initialIndex: 0,
      loop: true,
      enabled: quickPickOpen && enableTemplateSlotInserter,
      onSelect: (index) => {
        const presets = visibleSlotPresetsRef.current
        if (index >= 0 && index < presets.length) {
          handlePickQuickPreset(buildPresetQuickToken(presets[index]!))
        } else if (index === presets.length) {
          handleOpenCustomFromQuickPick()
        }
      },
    })
    const quickPickNavRef = useRef(quickPickNav)
    quickPickNavRef.current = quickPickNav

    const interceptQuickPickKey = useCallback((event: KeyboardEvent, ctx: MarkdownEditorCursorContext): boolean => {
      if (!quickPickOpenRef.current || !enableSlotInserterRef.current) return false
      if (event.isComposing || event.keyCode === 229) return false
      // Never intercept modified browser/editor shortcuts (e.g. Ctrl+End, Cmd+Enter, Shift+Home).
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false

      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End' ||
        event.key === 'Enter'
      ) {
        quickPickNavRef.current.onKeyDown(event)
        return true
      }

      if (event.key === 'Tab') {
        const idx = quickPickNavRef.current.activeIndex
        const presets = visibleSlotPresetsRef.current
        if (idx >= 0 && idx < presets.length) {
          event.preventDefault()
          handlePickQuickPreset(buildPresetQuickToken(presets[idx]!))
          return true
        }
        if (idx === presets.length) {
          event.preventDefault()
          handleOpenCustomFromQuickPick()
          return true
        }
      }

      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        quickPickOpenRef.current = false
        setQuickPickOpen(false)
        dismissedPrefixRef.current = ctx.textBeforeCursor
        setQuickPickDismissedPrefix(ctx.textBeforeCursor)
        return true
      }

      return false
    }, [handlePickQuickPreset, handleOpenCustomFromQuickPick])

    const interceptQuickPickKeyRef = useRef(interceptQuickPickKey)
    interceptQuickPickKeyRef.current = interceptQuickPickKey
    const syncQuickPickRef = useRef(syncQuickPickForContext)
    syncQuickPickRef.current = syncQuickPickForContext

    const visibleSlashItems = useMemo(
      () =>
        filterMarkdownSlashCommands(slashQuery, {
          allowUpload: onUploadFiles !== undefined,
        }),
      [slashQuery, onUploadFiles],
    )
    const visibleSlashItemsRef = useRef(visibleSlashItems)
    visibleSlashItemsRef.current = visibleSlashItems

    const closeSlashMenu = useCallback((): void => {
      slashOpenRef.current = false
      setSlashOpen(false)
      slashQueryRef.current = ''
      setSlashQuery('')
      lastSlashCaretRectRef.current = null
    }, [])

    const dismissSlashMenu = useCallback((): void => {
      if (slashOpenRef.current) {
        slashDismissedPrefixRef.current = `/${slashQueryRef.current}`
      }
      closeSlashMenu()
    }, [closeSlashMenu])

    const readLiveCaretRect = useCallback((): CompletionPopoverRectLike | null => {
      if (typeof window === 'undefined') return null
      const container = surfaceAnchorRef.current
      const sel = window.getSelection?.()
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0)
        const insideEditor =
          container === null ||
          (range.commonAncestorContainer !== null && container.contains(range.commonAncestorContainer))
        if (insideEditor) {
          const rect = range.getBoundingClientRect?.()
          if (rect && (rect.top !== 0 || rect.left !== 0 || rect.height !== 0)) {
            return {
              top: rect.top,
              left: rect.left,
              bottom: rect.bottom,
              right: rect.right,
              width: rect.width,
              height: rect.height,
            }
          }
        }
      }
      return null
    }, [])

    const slashAnchorRef = useRef<CompletionPopoverMeasurable | null>(null)
    if (slashAnchorRef.current === null) {
      slashAnchorRef.current = {
        getBoundingClientRect: () => {
          const live = readLiveCaretRect()
          if (live !== null) {
            lastSlashCaretRectRef.current = live
            return live
          }
          if (lastSlashCaretRectRef.current !== null) {
            return lastSlashCaretRectRef.current
          }
          const box = surfaceAnchorRef.current?.getBoundingClientRect?.()
          if (box && (box.width > 0 || box.height > 0 || box.top !== 0 || box.left !== 0)) {
            const top = box.top + 36
            const left = box.left + 12
            return { top, left, bottom: top + 20, right: left + 1, width: 1, height: 20 }
          }
          return { top: 0, left: 0, bottom: 20, right: 1, width: 1, height: 20 }
        },
      }
    }
    if (surfaceAnchorRef.current !== null) {
      slashAnchorRef.current.contextElement = surfaceAnchorRef.current
    }

    const syncSlashMenuForContext = useCallback(
      (ctx: MarkdownEditorCursorContext, options?: { allowOpen?: boolean }): void => {
        if (!slashEnabledRef.current || !canEditRef.current || effectiveModeRef.current !== 'wysiwyg') {
          if (slashOpenRef.current) closeSlashMenu()
          return
        }
        const query = extractSlashCommandQuery(ctx)
        if (query === null) {
          if (slashDismissedPrefixRef.current !== null) slashDismissedPrefixRef.current = null
          if (slashOpenRef.current) closeSlashMenu()
          return
        }
        const matched = filterMarkdownSlashCommands(query, {
          allowUpload: onUploadFilesRef.current !== undefined,
        })
        if (matched.length === 0) {
          if (slashOpenRef.current) closeSlashMenu()
          return
        }
        if (slashOpenRef.current || (options?.allowOpen === true && slashDismissedPrefixRef.current !== ctx.textBeforeCursor)) {
          const liveRect = readLiveCaretRect()
          if (liveRect !== null) {
            lastSlashCaretRectRef.current = liveRect
          }
          slashOpenRef.current = true
          slashQueryRef.current = query
          setSlashOpen(true)
          setSlashQuery(query)
        }
      },
      [closeSlashMenu, readLiveCaretRect],
    )

    const handlePickSlashCommand = useCallback(
      (item: MarkdownSlashCommandSpec): void => {
        const deleteChars = slashQueryRef.current.length + 1
        slashDismissedPrefixRef.current = null
        closeSlashMenu()
        const inst = editorRef.current
        if (inst === null) return
        inst.replaceBeforeCursor(deleteChars, '')
        if (item.id === 'table') {
          inst.insertTable()
        } else if (item.alertKind !== undefined) {
          inst.insertAlert(item.alertKind)
        } else if (item.id === 'mermaid') {
          inst.insertCodeBlock('mermaid')
        } else if (item.id === 'code-block') {
          inst.insertCodeBlockWithLanguagePicker()
        } else if (item.id === 'upload') {
          if (canEditRef.current && onUploadFilesRef.current !== undefined) {
            fileInputRef.current?.click()
          }
        }
      },
      [closeSlashMenu],
    )

    const slashNav = useListKeyboardNav({
      count: visibleSlashItems.length,
      initialIndex: 0,
      loop: true,
      enabled: slashOpen && slashCommandsEnabled && visibleSlashItems.length > 0,
      onSelect: (index) => {
        const picked = visibleSlashItemsRef.current[index]
        if (picked !== undefined) handlePickSlashCommand(picked)
      },
    })
    const slashNavRef = useRef(slashNav)
    slashNavRef.current = slashNav

    const setSlashActiveIndex = slashNav.setActiveIndex
    useEffect(() => {
      if (slashOpen && visibleSlashItems.length > 0) {
        setSlashActiveIndex(0)
      }
    }, [slashOpen, slashQuery, visibleSlashItems.length, setSlashActiveIndex])

    const interceptSlashMenuKey = useCallback(
      (event: KeyboardEvent, ctx: MarkdownEditorCursorContext): boolean => {
        if (!slashOpenRef.current || !slashEnabledRef.current || visibleSlashItemsRef.current.length === 0) {
          return false
        }
        if (event.isComposing || event.keyCode === 229) return false
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false

        if (
          event.key === 'ArrowDown' ||
          event.key === 'ArrowUp' ||
          event.key === 'Home' ||
          event.key === 'End' ||
          event.key === 'Enter'
        ) {
          slashNavRef.current.onKeyDown(event)
          return true
        }

        if (event.key === 'Tab') {
          const picked = visibleSlashItemsRef.current[slashNavRef.current.activeIndex]
          if (picked !== undefined) {
            event.preventDefault()
            handlePickSlashCommand(picked)
            return true
          }
        }

        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          slashDismissedPrefixRef.current = ctx.textBeforeCursor
          closeSlashMenu()
          return true
        }

        return false
      },
      [closeSlashMenu, handlePickSlashCommand],
    )

    const interceptSlashMenuKeyRef = useRef(interceptSlashMenuKey)
    interceptSlashMenuKeyRef.current = interceptSlashMenuKey
    const syncSlashMenuRef = useRef(syncSlashMenuForContext)
    syncSlashMenuRef.current = syncSlashMenuForContext

    useEffect(() => {
      if (!slashCommandsEnabled || !canEdit || effectiveMode !== 'wysiwyg') {
        closeSlashMenu()
      }
    }, [slashCommandsEnabled, canEdit, effectiveMode, closeSlashMenu])

    // Close quick-pick if template slot inserter is turned off or editor becomes read-only/disabled.
    useEffect(() => {
      if (!enableTemplateSlotInserter || !canEdit) {
        setQuickPickOpen(false)
        setBuilderOpen(false)
      }
    }, [enableTemplateSlotInserter, canEdit])

    // Support clicking an enclosing `<Field>` `<label htmlFor={resolvedControlId}>` in WYSIWYG mode.
    useEffect(() => {
      if (effectiveMode !== 'wysiwyg' || ! resolvedControlId || typeof document === 'undefined') return
      const onDocClick = (event: MouseEvent): void => {
        const target = event.target
        if (!(target instanceof Element)) return
        const label = target.closest('label')
        if (label instanceof HTMLLabelElement && label.htmlFor === resolvedControlId) {
          editorRef.current?.focus()
        }
      }
      document.addEventListener('click', onDocClick)
      return () => document.removeEventListener('click', onDocClick)
    }, [effectiveMode, resolvedControlId])

    // Sync live runtime attributes without remounting Milkdown.
    useEffect(() => {
      editorRef.current?.setEditable(canEdit)
    }, [canEdit])

    useEffect(() => {
      editorRef.current?.setPlaceholder(placeholder)
    }, [placeholder])

    useEffect(() => {
      editorRef.current?.setHighlightTemplateSlots(highlightTemplateSlots)
    }, [highlightTemplateSlots])

    useEffect(() => {
      editorRef.current?.setCodeBlockLabels(codeBlockLabels)
    }, [codeBlockLabels])

    useEffect(() => {
      editorRef.current?.refreshCodeBlockPreviews()
    }, [editorHost.hasCodeBlockPreview])

    useEffect(() => {
      if (effectiveMode !== 'wysiwyg' || !canEdit) {
        setCodeLangPicker(null)
      }
    }, [effectiveMode, canEdit])

    useEffect(() => {
      editorRef.current?.setControlAttributes({
        controlId: resolvedControlId,
        ariaLabel: resolvedAriaLabel,
        ariaDescribedBy: resolvedDescribedBy,
        ariaInvalid: resolvedInvalid,
        ariaRequired: resolvedRequired,
      })
    }, [resolvedControlId, resolvedAriaLabel, resolvedDescribedBy, resolvedInvalid, resolvedRequired])

    // Controlled `value` synchronization into live ProseMirror doc (e.g. Composer send -> "", starter prefill, rollback, recall).
    // Imperative edits followed by a same-batch reset back to the previous `value` keep `value` equal across renders, so
    // check `lastEmittedValueRef` on commit as well to reconcile optimistic clear + immediate rollback.
    useEffect(() => {
      const valueChanged = value !== prevSyncedValueRef.current
      const modeChanged = effectiveMode !== prevSyncedModeRef.current
      const pendingEmitted = lastEmittedValueRef.current
      if (!valueChanged && !modeChanged && pendingEmitted === null) {
        return
      }
      prevSyncedValueRef.current = value
      prevSyncedModeRef.current = effectiveMode
      if (effectiveMode !== 'wysiwyg') {
        lastEmittedValueRef.current = null
        return
      }
      if (
        pendingEmitted !== null &&
        (value === pendingEmitted ||
          (pendingEmitted.endsWith('\n') && value === pendingEmitted.slice(0, -1)))
      ) {
        lastEmittedValueRef.current = null
        return
      }
      lastEmittedValueRef.current = null
      const parsed = parseEditorFrontmatter(value, supportsFrontmatterRef.current)
      syncFrontmatterState(parsed.frontmatter)
      bodyValueRef.current = parsed.body
      const inst = editorRef.current
      if (inst === null) return
      if (parsed.body !== inst.getMarkdown()) {
        inst.setMarkdown(parsed.body, variant === 'document' ? { preserveSelection: true } : undefined)
      }
    })

    const runtimeSchemaKey = `${promptSafe ? 'prompt' : 'std'}:${effectiveHardBreakStyle}`

    // Lazy-load and mount Headless Milkdown whenever WYSIWYG mode is active.
    useEffect(() => {
      if (effectiveMode !== 'wysiwyg') {
        destroyLiveEditor()
        setEditorLoading(false)
        setActiveState(INITIAL_ACTIVE_STATE)
        return
      }

      const container = hostRef.current
      if (container === null) return

      const activeLoader = loader ?? defaultMarkdownEditorLoader

      // Returning from React `<Activity mode="hidden">` with an intact live Milkdown instance:
      // preserve ProseMirror EditorView + Undo/Redo history without recreating.
      if (
        editorRef.current !== null &&
        mountedHostRef.current === container &&
        mountedConfigKeyRef.current === runtimeSchemaKey &&
        mountedLoaderRef.current === activeLoader
      ) {
        editorRef.current.setEditable(canEditRef.current)
        const resumedParsed = parseEditorFrontmatter(valueRef.current, supportsFrontmatterRef.current)
        syncFrontmatterState(resumedParsed.frontmatter)
        bodyValueRef.current = resumedParsed.body
        if (resumedParsed.body !== editorRef.current.getMarkdown()) {
          lastEmittedValueRef.current = null
          editorRef.current.setMarkdown(
            resumedParsed.body,
            variant === 'document' ? { preserveSelection: true } : undefined,
          )
        }
        setActiveState(editorRef.current.getActiveState())
        setEditorLoading(false)
        setEditorReadySeq((seq) => seq + 1)
        registerOrTouchKeepAlive(keepAliveBoundary)
        return () => {
          if (keepAliveBoundary !== null && keepAliveBoundary.isHidden() && container.isConnected) {
            return
          }
          destroyLiveEditor()
        }
      }

      destroyLiveEditor()

      const abortController = new AbortController()
      let localInstance: MarkdownWysiwygEditorInstance | null = null
      const initialFullValue = valueRef.current
      const initialParsed = parseEditorFrontmatter(initialFullValue, supportsFrontmatterRef.current)
      syncFrontmatterState(initialParsed.frontmatter)
      bodyValueRef.current = initialParsed.body
      const initialMarkdown = initialParsed.body
      setEditorLoading(true)

      void (async () => {
        try {
          const runtime = await activeLoader.load()
          if (abortController.signal.aborted) return

          const instance = await runtime.createMarkdownWysiwygEditor({
            container,
            initialMarkdown,
            editable: canEditRef.current,
            placeholder,
            promptSafe,
            hardBreakStyle: effectiveHardBreakStyle,
            highlightTemplateSlots,
            controlId: resolvedControlId,
            ariaLabel: resolvedAriaLabel,
            ariaDescribedBy: resolvedDescribedBy,
            ariaInvalid: resolvedInvalid,
            ariaRequired: resolvedRequired,
            codeBlockLabels,
            hasCodeBlockPreview: (lang) => editorHostRef.current.hasCodeBlockPreview(lang),
            onCodeBlockPreviewSlotsChange: (slots) => {
              if (!abortController.signal.aborted) {
                setCodePreviewSlots(slots)
              }
            },
            signal: abortController.signal,
            onRequestCodeLanguagePicker: (req) => {
              if (!abortController.signal.aborted && canEditRef.current) {
                setCodeLangPicker(req)
              }
            },
            onRequestLinkPopover: () => {
              if (abortController.signal.aborted) return false
              return toggleLinkPopoverRef.current()
            },
            onRequestFind: (opts) => {
              if (abortController.signal.aborted) return false
              return openFindBarRef.current(opts)
            },
            onFindMatchChange: (nextMatchState) => {
              if (!abortController.signal.aborted) {
                setWysiwygFindMatch(nextMatchState)
              }
            },
            onUserMarkdownChange: (nextBody) => {
              if (abortController.signal.aborted) return
              bodyValueRef.current = nextBody
              const nextFull = composeEditorMarkdown(frontmatterRef.current, nextBody)
              lastEmittedValueRef.current = nextFull
              valueRef.current = nextFull
              onChangeRef.current(nextFull)
              if (editorRef.current !== null) {
                const cursorCtx = editorRef.current.getCursorContext()
                syncQuickPickRef.current(cursorCtx, { allowOpen: true })
                syncSlashMenuRef.current(cursorCtx, { allowOpen: true })
              }
            },
            onSelectionChange: (nextState) => {
              if (!abortController.signal.aborted) {
                setActiveState(nextState)
              }
            },
            onCursorContextChange: (ctx) => {
              if (abortController.signal.aborted) return
              syncQuickPickRef.current(ctx, { allowOpen: false })
              syncSlashMenuRef.current(ctx, { allowOpen: false })
              onCursorContextChangeRef.current?.(ctx)
            },
            onKeyDown: (event, cursorCtx) => {
              if (interceptSlashMenuKeyRef.current(event, cursorCtx)) {
                return true
              }
              if (interceptQuickPickKeyRef.current(event, cursorCtx)) {
                return true
              }
              if (
                findOpenRef.current &&
                event.key === 'Escape' &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey &&
                !event.shiftKey
              ) {
                event.preventDefault()
                event.stopPropagation()
                closeFindBarRef.current()
                return true
              }
              if (onEditorKeyDownRef.current !== undefined) {
                return onEditorKeyDownRef.current(event, {
                  ...cursorCtx,
                  mode: 'wysiwyg',
                })
              }
              return false
            },
            onSave: () => {
              onSaveRef.current?.()
            },
            onLinkClick: (href, nativeEvent) => {
              onLinkClickRef.current?.(href, nativeEvent)
            },
            ...(resolveImageSrcRef.current !== undefined
              ? {
                  resolveImageSrc: (src: string, sig: AbortSignal) =>
                    resolveImageSrcRef.current !== undefined
                      ? resolveImageSrcRef.current(src, sig)
                      : Promise.resolve(null),
                }
              : {}),
          })

          if (abortController.signal.aborted) {
            instance.destroy()
            return
          }

          // Catch up if controlled `value` changed while the async chunk was loading.
          if (valueRef.current !== initialFullValue) {
            const latestParsed = parseEditorFrontmatter(valueRef.current, supportsFrontmatterRef.current)
            syncFrontmatterState(latestParsed.frontmatter)
            bodyValueRef.current = latestParsed.body
            lastEmittedValueRef.current = null
            instance.setMarkdown(latestParsed.body)
          }

          localInstance = instance
          activeAbortControllerRef.current = abortController
          editorRef.current = instance
          mountedHostRef.current = container
          mountedConfigKeyRef.current = runtimeSchemaKey
          mountedLoaderRef.current = activeLoader
          registerOrTouchKeepAlive(keepAliveBoundary)
          setActiveState(instance.getActiveState())
          setEditorLoading(false)
          setEditorReadySeq((seq) => seq + 1)
        } catch (err: unknown) {
          if (abortController.signal.aborted) return
          const message = err instanceof Error ? err.message : String(err)
          setEditorLoading(false)
          setFallbackError(message)
          if (controlledMode === undefined) {
            setUncontrolledMode('source')
          }
          onModeChangeRef.current?.('source')
        }
      })()

      return () => {
        if (localInstance === null) {
          abortController.abort()
          return
        }
        if (keepAliveBoundary !== null && keepAliveBoundary.isHidden() && container.isConnected) {
          return
        }
        if (editorRef.current === localInstance) {
          destroyLiveEditor()
        }
        localInstance = null
      }
      // Runtime prop updates (`placeholder`, `highlightTemplateSlots`, `canEdit`, ARIA attrs, `value`)
      // are synced imperatively in dedicated effects so Milkdown never remounts on prop updates.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [effectiveMode, runtimeSchemaKey, loader, keepAliveBoundary, destroyLiveEditor, registerOrTouchKeepAlive])

    // Flush deferred focus and notify host once `editorLoading` clears and `.helmx-md-host--hidden` is removed from DOM.
    useIsomorphicLayoutEffect(() => {
      if (effectiveMode !== 'wysiwyg' || editorLoading) return
      const inst = editorRef.current
      if (inst === null) return
      if (pendingFocusRef.current !== null) {
        const pending = pendingFocusRef.current
        pendingFocusRef.current = null
        inst.focus(pending.pos)
      }
      if (findOpenRef.current && findQueryRef.current !== '') {
        setWysiwygFindMatch(
          inst.setFindQuery({
            query: findQueryRef.current,
            matchCase: findMatchCaseRef.current,
            reveal: false,
          }),
        )
      }
      onReadyRef.current?.()
    }, [effectiveMode, editorLoading, editorReadySeq])

    const sourceFindMatches = useMemo(
      () =>
        findOpen && effectiveMode === 'source'
          ? findLiteralRangesInText(value, findQuery, findMatchCase)
          : [],
      [findOpen, effectiveMode, value, findQuery, findMatchCase],
    )

    const effectiveSourceActiveIndex = useMemo(() => {
      if (sourceFindMatches.length === 0) return -1
      if (sourceFindActiveIndex >= 0 && sourceFindActiveIndex < sourceFindMatches.length) {
        return sourceFindActiveIndex
      }
      return findClosestMatchIndex(sourceFindMatches, sourceSelectionRef.current.start, 1)
    }, [sourceFindMatches, sourceFindActiveIndex])

    const activeFindMatchState: MarkdownFindMatchState =
      effectiveMode === 'source'
        ? { count: sourceFindMatches.length, activeIndex: effectiveSourceActiveIndex }
        : wysiwygFindMatch

    const focusFindInput = useCallback((target: 'find' | 'replace'): void => {
      const run = (): void => {
        const el = target === 'replace' ? replaceInputRef.current : findInputRef.current
        if (el === null) return
        el.focus()
        try {
          el.select()
        } catch {
          // Ignore selection errors in non-interactive DOM environments.
        }
      }
      if (typeof queueMicrotask === 'function') queueMicrotask(run)
      else setTimeout(run, 0)
    }, [])

    const revealSourceMatch = useCallback((from: number, to: number): void => {
      sourceSelectionRef.current = { start: from, end: to }
      const ta = sourceTextareaRef.current
      if (ta === null) return
      try {
        ta.setSelectionRange(from, to)
      } catch {
        // Ignore selection errors in non-interactive DOM environments.
      }
    }, [])

    const openFindBar = useCallback(
      (opts?: { replace?: boolean }): boolean => {
        if (!findReplaceEnabledRef.current) return false
        const wantReplace = opts?.replace === true && canEditRef.current
        let selectedText = ''
        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          selectedText = editorRef.current.getSelectedText()
        } else {
          const ta = sourceTextareaRef.current
          if (ta !== null) {
            const start = ta.selectionStart ?? 0
            const end = ta.selectionEnd ?? start
            if (end > start) selectedText = ta.value.slice(start, end)
          }
        }
        const seed = extractFindSeedFromSelection(selectedText)
        const nextQuery = seed !== '' ? seed : findQueryRef.current

        setLinkOpen(false)
        setFindOpen(true)
        if (wantReplace) {
          setReplaceExpanded(true)
        }
        if (seed !== '') {
          findQueryRef.current = seed
          setFindQuery(seed)
        }

        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          if (nextQuery !== '') {
            setWysiwygFindMatch(
              editorRef.current.setFindQuery({
                query: nextQuery,
                matchCase: findMatchCaseRef.current,
                reveal: true,
              }),
            )
          } else {
            editorRef.current.clearFind()
            setWysiwygFindMatch({ count: 0, activeIndex: -1 })
          }
        } else if (nextQuery !== '') {
          const ranges = findLiteralRangesInText(valueRef.current, nextQuery, findMatchCaseRef.current)
          const nextIdx = findClosestMatchIndex(ranges, sourceSelectionRef.current.start, 1)
          setSourceFindActiveIndex(nextIdx)
          if (nextIdx >= 0 && ranges[nextIdx] !== undefined) {
            revealSourceMatch(ranges[nextIdx]!.from, ranges[nextIdx]!.to)
          }
        } else {
          setSourceFindActiveIndex(-1)
        }

        focusFindInput(wantReplace && nextQuery !== '' ? 'replace' : 'find')
        return true
      },
      [focusFindInput, revealSourceMatch],
    )
    openFindBarRef.current = openFindBar

    const closeFindBar = useCallback((): void => {
      setFindOpen(false)
      setWysiwygFindMatch({ count: 0, activeIndex: -1 })
      setSourceFindActiveIndex(-1)
      editorRef.current?.clearFind()
      focusEditor()
    }, [focusEditor])
    closeFindBarRef.current = closeFindBar

    const handleFindQueryChange = useCallback(
      (nextQuery: string): void => {
        findQueryRef.current = nextQuery
        setFindQuery(nextQuery)
        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          if (nextQuery === '') {
            editorRef.current.clearFind()
            setWysiwygFindMatch({ count: 0, activeIndex: -1 })
          } else {
            setWysiwygFindMatch(
              editorRef.current.setFindQuery({
                query: nextQuery,
                matchCase: findMatchCaseRef.current,
                reveal: true,
              }),
            )
          }
          return
        }
        if (nextQuery === '') {
          setSourceFindActiveIndex(-1)
          return
        }
        const ranges = findLiteralRangesInText(valueRef.current, nextQuery, findMatchCaseRef.current)
        const nextIdx = findClosestMatchIndex(ranges, sourceSelectionRef.current.start, 1)
        setSourceFindActiveIndex(nextIdx)
        if (nextIdx >= 0 && ranges[nextIdx] !== undefined) {
          revealSourceMatch(ranges[nextIdx]!.from, ranges[nextIdx]!.to)
        }
      },
      [revealSourceMatch],
    )

    const handleFindMatchCaseChange = useCallback(
      (nextMatchCase: boolean): void => {
        findMatchCaseRef.current = nextMatchCase
        setFindMatchCase(nextMatchCase)
        const query = findQueryRef.current
        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          if (query === '') {
            setWysiwygFindMatch({ count: 0, activeIndex: -1 })
          } else {
            setWysiwygFindMatch(
              editorRef.current.setFindQuery({
                query,
                matchCase: nextMatchCase,
                reveal: true,
              }),
            )
          }
          return
        }
        if (query === '') {
          setSourceFindActiveIndex(-1)
          return
        }
        const ranges = findLiteralRangesInText(valueRef.current, query, nextMatchCase)
        const nextIdx = findClosestMatchIndex(ranges, sourceSelectionRef.current.start, 1)
        setSourceFindActiveIndex(nextIdx)
        if (nextIdx >= 0 && ranges[nextIdx] !== undefined) {
          revealSourceMatch(ranges[nextIdx]!.from, ranges[nextIdx]!.to)
        }
      },
      [revealSourceMatch],
    )

    const handleFindStep = useCallback(
      (direction: 1 | -1): void => {
        if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
          const next =
            direction === 1
              ? editorRef.current.findNextMatch()
              : editorRef.current.findPrevMatch()
          setWysiwygFindMatch(next)
          return
        }
        const ranges = findLiteralRangesInText(
          valueRef.current,
          findQueryRef.current,
          findMatchCaseRef.current,
        )
        if (ranges.length === 0) {
          setSourceFindActiveIndex(-1)
          return
        }
        const nextIdx = stepMatchIndex(ranges.length, effectiveSourceActiveIndex, direction)
        setSourceFindActiveIndex(nextIdx)
        if (nextIdx >= 0 && ranges[nextIdx] !== undefined) {
          revealSourceMatch(ranges[nextIdx]!.from, ranges[nextIdx]!.to)
        }
      },
      [effectiveSourceActiveIndex, revealSourceMatch],
    )

    const handleReplaceCurrent = useCallback((): void => {
      if (!canEditRef.current || findQueryRef.current === '') return
      if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
        setWysiwygFindMatch(editorRef.current.replaceCurrentMatch(replaceDraft))
        return
      }
      const currentVal = valueRef.current
      const ranges = findLiteralRangesInText(currentVal, findQueryRef.current, findMatchCaseRef.current)
      if (ranges.length === 0) return
      const targetIdx =
        effectiveSourceActiveIndex >= 0 && effectiveSourceActiveIndex < ranges.length
          ? effectiveSourceActiveIndex
          : 0
      const target = ranges[targetIdx]
      if (target === undefined) return
      const nextValue = `${currentVal.slice(0, target.from)}${replaceDraft}${currentVal.slice(target.to)}`
      lastEmittedValueRef.current = nextValue
      valueRef.current = nextValue
      onChangeRef.current(nextValue)
      const nextRanges = findLiteralRangesInText(nextValue, findQueryRef.current, findMatchCaseRef.current)
      const nextIdx = findClosestMatchIndex(nextRanges, target.from + replaceDraft.length, 1)
      setSourceFindActiveIndex(nextIdx)
      if (nextIdx >= 0 && nextRanges[nextIdx] !== undefined) {
        revealSourceMatch(nextRanges[nextIdx]!.from, nextRanges[nextIdx]!.to)
      }
    }, [effectiveSourceActiveIndex, replaceDraft, revealSourceMatch])

    const handleReplaceAll = useCallback((): void => {
      if (!canEditRef.current || findQueryRef.current === '') return
      if (effectiveModeRef.current === 'wysiwyg' && editorRef.current !== null) {
        const res = editorRef.current.replaceAllMatches(replaceDraft)
        setWysiwygFindMatch(res.state)
        return
      }
      const res = replaceAllInPlainText(
        valueRef.current,
        findQueryRef.current,
        replaceDraft,
        findMatchCaseRef.current,
      )
      if (res.count === 0) return
      lastEmittedValueRef.current = res.nextText
      valueRef.current = res.nextText
      onChangeRef.current(res.nextText)
      const remaining = findLiteralRangesInText(res.nextText, findQueryRef.current, findMatchCaseRef.current)
      const nextIdx = remaining.length > 0 ? 0 : -1
      setSourceFindActiveIndex(nextIdx)
      if (nextIdx >= 0 && remaining[0] !== undefined) {
        revealSourceMatch(remaining[0].from, remaining[0].to)
      }
    }, [replaceDraft, revealSourceMatch])

    const handleToggleFindToolbar = useCallback((): void => {
      if (findOpenRef.current) {
        closeFindBar()
      } else {
        openFindBar({ replace: false })
      }
    }, [closeFindBar, openFindBar])

    const handleModeSegmentedChange = useCallback(
      (next: string): void => {
        if (next !== 'wysiwyg' && next !== 'source') return
        if (next === effectiveMode) return
        setLinkOpen(false)
        quickPickOpenRef.current = false
        setQuickPickOpen(false)
        if (next === 'source') {
          editorRef.current?.clearFind()
        }
        if (next === 'wysiwyg') {
          if (forceSourceFallback) return
          setFallbackError(null)
        }
        setMode(next)
      },
      [effectiveMode, forceSourceFallback, setMode],
    )

    const recordSourceSelection = useCallback((ta: HTMLTextAreaElement): MarkdownEditorCursorContext => {
      const start = ta.selectionStart ?? ta.value.length
      const end = ta.selectionEnd ?? start
      sourceSelectionRef.current = { start, end }
      return computeSourceCursorContext(ta.value, start, end)
    }, [])

    const handleSourceChange = useCallback(
      (event: ChangeEvent<HTMLTextAreaElement>): void => {
        const nextValue = event.target.value
        const ctx = recordSourceSelection(event.target)
        lastEmittedValueRef.current = nextValue
        valueRef.current = nextValue
        onChangeRef.current(nextValue)
        syncQuickPickRef.current(ctx, { allowOpen: true })
        onCursorContextChangeRef.current?.(ctx)
      },
      [recordSourceSelection],
    )

    const handleSourceSelectOrMove = useCallback(
      (ta: HTMLTextAreaElement): void => {
        const ctx = recordSourceSelection(ta)
        syncQuickPickRef.current(ctx, { allowOpen: false })
        onCursorContextChangeRef.current?.(ctx)
      },
      [recordSourceSelection],
    )

    const handleSourceKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
        const native = event.nativeEvent
        if (native.isComposing || event.keyCode === 229) return
        const ctx = recordSourceSelection(event.currentTarget)

        if (interceptQuickPickKeyRef.current(native, ctx)) {
          event.preventDefault()
          event.stopPropagation()
          return
        }

        if (
          findOpenRef.current &&
          event.key === 'Escape' &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey
        ) {
          event.preventDefault()
          event.stopPropagation()
          closeFindBarRef.current()
          return
        }

        if (onEditorKeyDownRef.current !== undefined) {
          const handled = onEditorKeyDownRef.current(native, { ...ctx, mode: 'source' })
          if (handled === true || native.defaultPrevented || event.defaultPrevented) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
        }

        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
          if (onSaveRef.current !== undefined) {
            event.preventDefault()
            event.stopPropagation()
            onSaveRef.current()
            return
          }
        }
        if (findReplaceEnabledRef.current) {
          if (isFindShortcut(event)) {
            event.preventDefault()
            event.stopPropagation()
            openFindBarRef.current({ replace: false })
            return
          }
          if (isReplaceShortcut(event)) {
            event.preventDefault()
            event.stopPropagation()
            openFindBarRef.current({ replace: true })
          }
        }
      },
      [recordSourceSelection],
    )

    useEffect(() => {
      const el = frontmatterTextareaRef.current
      if (el === null || typeof window === 'undefined' || effectiveMode !== 'wysiwyg' || !frontmatter.active) return
      el.style.height = 'auto'
      if (el.scrollHeight > 0) {
        el.style.height = `${el.scrollHeight}px`
      }
    }, [effectiveMode, frontmatter.active, frontmatter.rawYaml])

    const handleFrontmatterChange = useCallback(
      (event: ChangeEvent<HTMLTextAreaElement>): void => {
        const nextFm: FrontmatterEditorState = {
          ...frontmatterRef.current,
          rawYaml: event.target.value,
        }
        syncFrontmatterState(nextFm)
        const currentBody = editorRef.current !== null ? editorRef.current.getMarkdown() : bodyValueRef.current
        const nextFull = composeEditorMarkdown(nextFm, currentBody)
        lastEmittedValueRef.current = nextFull
        valueRef.current = nextFull
        onChangeRef.current(nextFull)
      },
      [syncFrontmatterState],
    )

    const handleRemoveFrontmatter = useCallback((): void => {
      const nextFm: FrontmatterEditorState = {
        ...INACTIVE_FRONTMATTER,
        hasBom: frontmatterRef.current.hasBom,
        lineEnding: frontmatterRef.current.lineEnding,
      }
      syncFrontmatterState(nextFm)
      const currentBody = editorRef.current !== null ? editorRef.current.getMarkdown() : bodyValueRef.current
      const nextFull = composeEditorMarkdown(nextFm, currentBody)
      lastEmittedValueRef.current = nextFull
      valueRef.current = nextFull
      onChangeRef.current(nextFull)
      focusEditor('start')
    }, [focusEditor, syncFrontmatterState])

    const handleFrontmatterKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
        const native = event.nativeEvent
        if (native.isComposing || event.keyCode === 229) return
        if (
          event.key === 'ArrowDown' &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.currentTarget.selectionStart === event.currentTarget.value.length &&
          event.currentTarget.selectionEnd === event.currentTarget.value.length
        ) {
          event.preventDefault()
          focusEditor('start')
          return
        }
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
          if (onSaveRef.current !== undefined) {
            event.preventDefault()
            event.stopPropagation()
            onSaveRef.current()
            return
          }
        }
        if (onEditorKeyDownRef.current !== undefined) {
          const ta = event.currentTarget
          const ctx = computeSourceCursorContext(ta.value, ta.selectionStart ?? 0, ta.selectionEnd ?? 0)
          const handled = onEditorKeyDownRef.current(native, {
            ...ctx,
            inStructuredBlock: true,
            mode: 'wysiwyg',
          })
          if (handled === true || native.defaultPrevented || event.defaultPrevented) {
            event.preventDefault()
            event.stopPropagation()
          }
        }
      },
      [focusEditor],
    )

    const handleRootKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        if (onSaveRef.current !== undefined) {
          event.preventDefault()
          onSaveRef.current()
          return
        }
      }
      if (findReplaceEnabledRef.current) {
        if (isFindShortcut(event)) {
          event.preventDefault()
          event.stopPropagation()
          openFindBarRef.current({ replace: false })
          return
        }
        if (isReplaceShortcut(event)) {
          event.preventDefault()
          event.stopPropagation()
          openFindBarRef.current({ replace: true })
        }
      }
    }, [])

    const syncLinkDraftsFromEditor = useCallback((): void => {
      const linkCtx = editorRef.current?.getLinkContext()
      setLinkDraft(linkCtx?.href ?? editorRef.current?.getActiveState().linkHref ?? '')
      const initialText = linkCtx?.text ?? ''
      setLinkTextDraft(initialText)
      linkInitialTextRef.current = initialText
    }, [])

    const handleLinkOpenChange = useCallback(
      (open: boolean): void => {
        setLinkOpen(open)
        if (open) {
          syncLinkDraftsFromEditor()
        }
      },
      [syncLinkDraftsFromEditor],
    )

    toggleLinkPopoverRef.current = (): boolean => {
      if (!canEditRef.current || !showToolbarRef.current || effectiveModeRef.current !== 'wysiwyg') {
        return false
      }
      const nextOpen = !linkOpenRef.current
      setLinkOpen(nextOpen)
      if (nextOpen) {
        syncLinkDraftsFromEditor()
      }
      return true
    }

    const applyLink = useCallback((): void => {
      const trimmedText = linkTextDraft.trim()
      const textEdited = trimmedText !== linkInitialTextRef.current.trim()
      editorRef.current?.setLink(linkDraft, {
        text: trimmedText,
        replaceText: textEdited,
      })
      setLinkOpen(false)
    }, [linkDraft, linkTextDraft])

    const removeLink = useCallback((): void => {
      editorRef.current?.setLink('')
      setLinkDraft('')
      setLinkTextDraft('')
      linkInitialTextRef.current = ''
      setLinkOpen(false)
    }, [])

    const trimmedLinkDraft = linkDraft.trim()
    const canOpenLinkDraft =
      trimmedLinkDraft !== '' &&
      (onLinkClick !== undefined || /^https?:\/\//i.test(trimmedLinkDraft))

    const handleOpenLinkInPopover = useCallback(
      (event: ReactMouseEvent<HTMLButtonElement>): void => {
        const href = linkDraft.trim()
        if (href === '') return
        if (onLinkClickRef.current !== undefined) {
          onLinkClickRef.current(href, event.nativeEvent)
          setLinkOpen(false)
          return
        }
        if (/^https?:\/\//i.test(href) && typeof window !== 'undefined') {
          window.open(href, '_blank', 'noopener,noreferrer')
          setLinkOpen(false)
        }
      },
      [linkDraft],
    )

    const handleLinkKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') {
          event.preventDefault()
          applyLink()
        } else if (
          event.key === 'Escape' ||
          (isStrictModModifier(event) &&
            event.shiftKey &&
            !event.altKey &&
            resolveEditorShortcutKeyLower(event) === 'k')
        ) {
          event.preventDefault()
          event.stopPropagation()
          setLinkOpen(false)
          editorRef.current?.focus()
        }
      },
      [applyLink],
    )

    const preventFocusLoss = useCallback((event: ReactMouseEvent<HTMLButtonElement>): void => {
      event.preventDefault()
    }, [])

    const dispatchFilesUpload = useCallback(async (files: File[]): Promise<void> => {
      const uploader = onUploadFilesRef.current
      if (uploader === undefined || !canEditRef.current || files.length === 0) return
      setInternalUploadingCount((c) => c + 1)
      try {
        await uploader(files)
      } finally {
        setInternalUploadingCount((c) => Math.max(0, c - 1))
      }
    }, [])

    const handleFileInputChange = useCallback(
      (event: ChangeEvent<HTMLInputElement>): void => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        if (files.length > 0) {
          void dispatchFilesUpload(files)
        }
      },
      [dispatchFilesUpload],
    )

    const handleTriggerFileUpload = useCallback((): void => {
      if (!canEditRef.current || onUploadFilesRef.current === undefined) return
      fileInputRef.current?.click()
    }, [])

    const handlePaste = useCallback(
      (event: ClipboardEvent<HTMLElement>): void => {
        if (!canEditRef.current || onUploadFilesRef.current === undefined) return
        const dt = event.clipboardData
        if (!dt) return
        const imageFiles: File[] = []
        for (const f of Array.from(dt.files ?? [])) {
          if (f.type.startsWith('image/')) {
            imageFiles.push(f)
          }
        }
        if (imageFiles.length === 0 && dt.items) {
          for (const item of Array.from(dt.items)) {
            if (item.kind === 'file' && item.type.startsWith('image/')) {
              const file = item.getAsFile()
              if (file !== null) imageFiles.push(file)
            }
          }
        }
        if (imageFiles.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        void dispatchFilesUpload(imageFiles)
      },
      [dispatchFilesUpload],
    )

    const hasDraggedFiles = (dt: DataTransfer | null): boolean => {
      if (!dt) return false
      if (dt.files && dt.files.length > 0) return true
      if (dt.types && Array.from(dt.types).includes('Files')) return true
      return false
    }

    const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>): void => {
      if (!canEditRef.current || onUploadFilesRef.current === undefined) return
      if (!hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      dragDepthRef.current += 1
      setIsDragOver(true)
    }, [])

    const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
      if (!canEditRef.current || onUploadFilesRef.current === undefined) return
      if (!hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy'
      }
      setIsDragOver(true)
    }, [])

    const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>): void => {
      if (onUploadFilesRef.current === undefined) return
      if (!hasDraggedFiles(event.dataTransfer)) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) {
        setIsDragOver(false)
      }
    }, [])

    const handleDrop = useCallback(
      (event: DragEvent<HTMLDivElement>): void => {
        dragDepthRef.current = 0
        setIsDragOver(false)
        if (!canEditRef.current || onUploadFilesRef.current === undefined) return
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (files.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        void dispatchFilesUpload(files)
      },
      [dispatchFilesUpload],
    )

    const isUploading = externalUploading || internalUploadingCount > 0
    const toolbarDisabled = !canEdit || (effectiveMode === 'wysiwyg' && editorLoading)
    const toolbarNav = useArrowItemNavigation<HTMLDivElement>({
      itemSelector: '.helmx-md-toolbar-controls button, .helmx-md-toolbar-actions button',
      orientation: 'horizontal',
      roving: true,
      enabled: showToolbar,
    })

    const modeItems = useMemo(
      () => [
        { value: 'wysiwyg', label: t(MARKDOWN_EDITOR_COPY.modeWysiwyg) },
        { value: 'source', label: t(MARKDOWN_EDITOR_COPY.modeSource) },
      ],
      [t],
    )

    const rootStyle = useMemo<CSSProperties | undefined>(() => {
      const vars: Record<string, string | number> = {}
      if (minRows !== undefined && Number.isFinite(minRows) && minRows > 0) {
        vars['--helmx-md-min-rows'] = Math.trunc(minRows)
      }
      if (maxHeight !== undefined) {
        vars['--helmx-md-max-height'] = typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight
      }
      return Object.keys(vars).length > 0 ? (vars as CSSProperties) : undefined
    }, [minRows, maxHeight])

    const rootClassName = joinClass(
      'helmx-md-root',
      variant === 'document'
        ? 'helmx-md-root--document'
        : variant === 'composer'
          ? 'helmx-md-root--composer'
          : 'helmx-md-root--field',
      isDragOver ? 'is-drag-over' : undefined,
      resolvedInvalid ? 'is-invalid' : undefined,
      disabled ? 'is-disabled' : undefined,
      readOnly ? 'is-readonly' : undefined,
      className,
    )

    return (
      <div
        ref={setPortalContainer}
        className={rootClassName}
        style={rootStyle}
        data-variant={variant}
        data-mode={effectiveMode}
        onKeyDown={handleRootKeyDown}
        onPaste={handlePaste}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {onUploadFiles !== undefined ? (
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="helmx-md-file-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={handleFileInputChange}
          />
        ) : null}

        {showToolbar ? (
          <div
            ref={toolbarNav.containerRef}
            className="helmx-md-toolbar"
            role="toolbar"
            tabIndex={-1}
            aria-label={t(MARKDOWN_EDITOR_COPY.toolbarLabel)}
            onKeyDown={toolbarNav.onKeyDown}
            onFocusCapture={toolbarNav.onFocusCapture}
          >
            <div className="helmx-md-toolbar-controls">
              {effectiveMode === 'wysiwyg' ? (
                <>
                  {MARKDOWN_TOOLBAR_GROUPS.map((group, groupIdx) => (
                    <Fragment key={group.id}>
                      {groupIdx > 0 ? <span className="helmx-md-toolbar-sep" aria-hidden="true" /> : null}
                      <div className="helmx-md-toolbar-group">
                        {group.items.map((item) => {
                          if (item.kind === 'link') {
                            return (
                              <Popover key="link" open={linkOpen} onOpenChange={handleLinkOpenChange}>
                                <PopoverTrigger asChild>
                                  <IconButton
                                    variant="ghost"
                                    size="xs"
                                    label={t(MARKDOWN_EDITOR_COPY.link)}
                                    title={formatMarkdownToolbarTooltip(
                                      t(MARKDOWN_EDITOR_COPY.link),
                                      MARKDOWN_TOOLBAR_LINK_SHORTCUT,
                                    )}
                                    active={activeState.linkHref !== null}
                                    disabled={toolbarDisabled}
                                    icon="link"
                                  />
                                </PopoverTrigger>
                                <PopoverPortal container={portalContainer}>
                                  <PopoverContent
                                    portalled={false}
                                    align="start"
                                    sideOffset={6}
                                    className="helmx-md-link-popover"
                                    onCloseAutoFocus={(event) => {
                                      event.preventDefault()
                                      editorRef.current?.focus()
                                    }}
                                  >
                                    <label className="helmx-md-link-label" htmlFor={linkInputId}>
                                      {t(MARKDOWN_EDITOR_COPY.linkUrlLabel)}
                                    </label>
                                    <Input
                                      id={linkInputId}
                                      size="sm"
                                      mono
                                      value={linkDraft}
                                      placeholder={t(MARKDOWN_EDITOR_COPY.linkUrlPlaceholder)}
                                      onChange={(e) => setLinkDraft(e.target.value)}
                                      onKeyDown={handleLinkKeyDown}
                                    />
                                    <label className="helmx-md-link-label" htmlFor={linkTextInputId}>
                                      {t(MARKDOWN_EDITOR_COPY.linkTextLabel)}
                                    </label>
                                    <Input
                                      id={linkTextInputId}
                                      size="sm"
                                      value={linkTextDraft}
                                      placeholder={t(MARKDOWN_EDITOR_COPY.linkTextPlaceholder)}
                                      onChange={(e) => setLinkTextDraft(e.target.value)}
                                      onKeyDown={handleLinkKeyDown}
                                    />
                                    <div className="helmx-md-link-actions">
                                      {canOpenLinkDraft ? (
                                        <IconButton
                                          variant="ghost"
                                          size="xs"
                                          icon="external-link"
                                          label={t(MARKDOWN_EDITOR_COPY.linkOpen)}
                                          onClick={handleOpenLinkInPopover}
                                        />
                                      ) : null}
                                      <span className="helmx-md-link-actions-spacer" aria-hidden="true" />
                                      {activeState.linkHref !== null ? (
                                        <Button variant="ghost" size="xs" onClick={removeLink}>
                                          {t(MARKDOWN_EDITOR_COPY.linkRemove)}
                                        </Button>
                                      ) : null}
                                      <Button variant="primary" size="xs" onClick={applyLink}>
                                        {t(MARKDOWN_EDITOR_COPY.linkApply)}
                                      </Button>
                                    </div>
                                  </PopoverContent>
                                </PopoverPortal>
                              </Popover>
                            )
                          }
                          if (item.kind === 'upload') {
                            return onUploadFiles !== undefined ? (
                              <IconButton
                                key="upload"
                                variant="ghost"
                                size="xs"
                                label={t(MARKDOWN_EDITOR_COPY.attachFile)}
                                disabled={toolbarDisabled || isUploading}
                                pending={isUploading}
                                icon="paperclip"
                                onMouseDown={preventFocusLoss}
                                onClick={handleTriggerFileUpload}
                              />
                            ) : null
                          }
                          const itemLabel = t(MARKDOWN_EDITOR_COPY[item.labelKey])
                          return (
                            <IconButton
                              key={item.id}
                              variant="ghost"
                              size="xs"
                              label={itemLabel}
                              title={formatMarkdownToolbarTooltip(itemLabel, item.shortcut)}
                              active={item.isActive?.(activeState)}
                              disabled={toolbarDisabled}
                              icon={item.icon}
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                if (editorRef.current !== null) item.run(editorRef.current)
                              }}
                            />
                          )
                        })}
                      </div>
                    </Fragment>
                  ))}
                  {findReplaceEnabled ? (
                    <>
                      <span className="helmx-md-toolbar-sep" aria-hidden="true" />
                      <div className="helmx-md-toolbar-group">
                        <IconButton
                          variant="ghost"
                          size="xs"
                          icon="search"
                          label={t(MARKDOWN_EDITOR_COPY.findAndReplace)}
                          title={formatMarkdownToolbarTooltip(
                            t(MARKDOWN_EDITOR_COPY.findAndReplace),
                            MARKDOWN_TOOLBAR_FIND_SHORTCUT,
                          )}
                          active={findOpen}
                          disabled={disabled || (effectiveMode === 'wysiwyg' && editorLoading)}
                          onMouseDown={preventFocusLoss}
                          onClick={handleToggleFindToolbar}
                        />
                      </div>
                    </>
                  ) : null}
                </>
              ) : (
                <div className="helmx-md-toolbar-group">
                  <span className="helmx-md-source-badge">{t(MARKDOWN_EDITOR_COPY.sourceBadge)}</span>
                  {onUploadFiles !== undefined ? (
                    <IconButton
                      variant="ghost"
                      size="xs"
                      label={t(MARKDOWN_EDITOR_COPY.attachFile)}
                      disabled={!canEdit || isUploading}
                      pending={isUploading}
                      icon="paperclip"
                      onClick={handleTriggerFileUpload}
                    />
                  ) : null}
                  {findReplaceEnabled ? (
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="search"
                      label={t(MARKDOWN_EDITOR_COPY.findAndReplace)}
                      title={formatMarkdownToolbarTooltip(
                        t(MARKDOWN_EDITOR_COPY.findAndReplace),
                        MARKDOWN_TOOLBAR_FIND_SHORTCUT,
                      )}
                      active={findOpen}
                      disabled={disabled}
                      onMouseDown={preventFocusLoss}
                      onClick={handleToggleFindToolbar}
                    />
                  ) : null}
                </div>
              )}
            </div>

            {enableTemplateSlotInserter ? (
              <div className="helmx-md-toolbar-actions">
                <TemplateSlotBuilderPopover
                  open={builderOpen}
                  onOpenChange={setBuilderOpen}
                  disabled={toolbarDisabled}
                  showTriggerButton
                  allowedFormats={templateSlotFormats}
                  portalContainer={portalContainer}
                  onInsertToken={insertTextImpl}
                  onCancelFocusEditor={() => focusEditor()}
                />
              </div>
            ) : null}

            {allowSourceMode ? (
              <div className="helmx-md-toolbar-mode">
                <SegmentedControl
                  size="sm"
                  aria-label={t(MARKDOWN_EDITOR_COPY.modeSwitchLabel)}
                  value={effectiveMode}
                  items={modeItems}
                  disabled={disabled || forceSourceFallback}
                  onValueChange={handleModeSegmentedChange}
                />
              </div>
            ) : null}
          </div>
        ) : enableTemplateSlotInserter ? (
          <TemplateSlotBuilderPopover
            open={builderOpen}
            onOpenChange={setBuilderOpen}
            disabled={!canEdit}
            showTriggerButton={false}
            allowedFormats={templateSlotFormats}
            portalContainer={portalContainer}
            onInsertToken={insertTextImpl}
            onCancelFocusEditor={() => focusEditor()}
          />
        ) : null}

        {findReplaceEnabled && findOpen ? (
          <MarkdownFindBar
            query={findQuery}
            replacement={replaceDraft}
            matchCase={findMatchCase}
            replaceExpanded={replaceExpanded}
            canEdit={canEdit}
            matchCount={activeFindMatchState.count}
            activeIndex={activeFindMatchState.activeIndex}
            findInputRef={findInputRef}
            replaceInputRef={replaceInputRef}
            onQueryChange={handleFindQueryChange}
            onReplacementChange={setReplaceDraft}
            onMatchCaseChange={handleFindMatchCaseChange}
            onToggleReplaceExpanded={() => {
              setReplaceExpanded((prev) => {
                const next = !prev
                if (next) focusFindInput('replace')
                return next
              })
            }}
            onRequestFindFocus={() => focusFindInput('find')}
            onRequestReplaceFocus={() => {
              setReplaceExpanded(true)
              focusFindInput('replace')
            }}
            onFindNext={() => handleFindStep(1)}
            onFindPrev={() => handleFindStep(-1)}
            onReplaceCurrent={handleReplaceCurrent}
            onReplaceAll={handleReplaceAll}
            onClose={closeFindBar}
          />
        ) : null}

        {showToolbar && !findOpen && effectiveMode === 'wysiwyg' && canEdit && activeState.table !== null ? (
          <div
            className="helmx-md-table-bar"
            role="toolbar"
            aria-label={t(MARKDOWN_EDITOR_COPY.tableToolbarLabel)}
            data-md-table-bar="true"
          >
            <div className="helmx-md-toolbar-group">
              <IconButton
                variant="ghost"
                size="xs"
                icon="arrow-up"
                label={t(MARKDOWN_EDITOR_COPY.tableAddRowBefore)}
                disabled={toolbarDisabled || activeState.table.inHeaderRow}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.addTableRowBefore()}
              />
              <IconButton
                variant="ghost"
                size="xs"
                icon="arrow-down"
                label={t(MARKDOWN_EDITOR_COPY.tableAddRowAfter)}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.addTableRowAfter()}
              />
              <IconButton
                variant="ghost"
                size="xs"
                icon="minus"
                label={t(MARKDOWN_EDITOR_COPY.tableDeleteRow)}
                disabled={toolbarDisabled || activeState.table.inHeaderRow}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.deleteTableRow()}
              />
            </div>
            <span className="helmx-md-toolbar-sep" aria-hidden="true" />
            <div className="helmx-md-toolbar-group">
              <IconButton
                variant="ghost"
                size="xs"
                icon="arrow-left"
                label={t(MARKDOWN_EDITOR_COPY.tableAddColBefore)}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.addTableColBefore()}
              />
              <IconButton
                variant="ghost"
                size="xs"
                icon="arrow-right"
                label={t(MARKDOWN_EDITOR_COPY.tableAddColAfter)}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.addTableColAfter()}
              />
              <IconButton
                variant="ghost"
                size="xs"
                icon="x"
                label={t(MARKDOWN_EDITOR_COPY.tableDeleteCol)}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.deleteTableCol()}
              />
            </div>
            <span className="helmx-md-toolbar-sep" aria-hidden="true" />
            <div className="helmx-md-toolbar-group">
              <IconButton
                variant="ghost"
                size="xs"
                icon="align-left"
                label={t(MARKDOWN_EDITOR_COPY.tableAlignLeft)}
                active={activeState.table.alignment === 'left'}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.setTableColumnAlignment('left')}
              />
              <IconButton
                variant="ghost"
                size="xs"
                icon="align-center"
                label={t(MARKDOWN_EDITOR_COPY.tableAlignCenter)}
                active={activeState.table.alignment === 'center'}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.setTableColumnAlignment('center')}
              />
              <IconButton
                variant="ghost"
                size="xs"
                icon="align-right"
                label={t(MARKDOWN_EDITOR_COPY.tableAlignRight)}
                active={activeState.table.alignment === 'right'}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.setTableColumnAlignment('right')}
              />
            </div>
            <span className="helmx-md-toolbar-sep" aria-hidden="true" />
            <div className="helmx-md-toolbar-group">
              <IconButton
                variant="ghost"
                size="xs"
                icon="trash-2"
                className="helmx-md-table-bar-danger"
                label={t(MARKDOWN_EDITOR_COPY.tableDelete)}
                disabled={toolbarDisabled}
                onMouseDown={preventFocusLoss}
                onClick={() => editorRef.current?.deleteTable()}
              />
            </div>
          </div>
        ) : null}

        {warningSlot !== undefined && warningSlot !== null ? (
          <div className="helmx-md-warnings">{warningSlot}</div>
        ) : null}

        {fallbackError !== null ? (
          <div className="helmx-md-warnings">
            <Callout tone="warn" title={t(MARKDOWN_EDITOR_COPY.fallbackTitle)}>
              <div>{t(MARKDOWN_EDITOR_COPY.fallbackBody)}</div>
              <div className="mono break-word">{fallbackError}</div>
            </Callout>
          </div>
        ) : null}

        {headerSlot !== undefined && headerSlot !== null ? (
          <div className="helmx-md-header-slot">{headerSlot}</div>
        ) : null}

        <div ref={surfaceAnchorRef} className="helmx-md-surface-anchor">
          {effectiveMode === 'wysiwyg' ? (
            <div
              className="helmx-md-surface"
              onClick={(e) => {
                if (!canEdit) return
                const target = e.target
                if (!(target instanceof Element)) return
                if (target.closest('.helmx-md-prosemirror, .helmx-md-frontmatter, button, a, input, textarea, select, [role="button"]')) {
                  return
                }
                focusEditor('end')
              }}
            >
              {frontmatter.active ? (
                <div className="helmx-md-codeblock helmx-md-frontmatter">
                  <div className="helmx-md-codeblock-header helmx-md-frontmatter-header">
                    <span className="helmx-md-frontmatter-lang">
                      <span className="helmx-md-frontmatter-title">{t(MARKDOWN_EDITOR_COPY.frontmatterTitle)}</span>
                      <span className="helmx-md-frontmatter-sep" aria-hidden="true">·</span>
                      <span className="helmx-md-frontmatter-format mono" aria-hidden="true">yaml</span>
                    </span>
                    {canEdit ? (
                      <div className="helmx-md-codeblock-actions">
                        <Button
                          variant="ghost"
                          size="xs"
                          icon="trash-2"
                          className="helmx-md-frontmatter-remove"
                          onClick={handleRemoveFrontmatter}
                        >
                          {t(MARKDOWN_EDITOR_COPY.frontmatterRemove)}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <textarea
                    ref={frontmatterTextareaRef}
                    rows={Math.max(1, frontmatter.rawYaml.split('\n').length)}
                    spellCheck={false}
                    disabled={disabled}
                    readOnly={readOnly}
                    aria-label={t(MARKDOWN_EDITOR_COPY.frontmatterTextareaLabel)}
                    className="helmx-md-frontmatter-textarea mono"
                    value={frontmatter.rawYaml}
                    onChange={handleFrontmatterChange}
                    onKeyDown={handleFrontmatterKeyDown}
                  />
                </div>
              ) : null}
              {editorLoading ? (
                <div className="helmx-md-loading">
                  <LoadingState label={t(MARKDOWN_EDITOR_COPY.loadingEditor)} />
                </div>
              ) : null}
              <div
                ref={hostRef}
                className={editorLoading ? 'helmx-md-host helmx-md-host--hidden' : 'helmx-md-host'}
              />
            </div>
          ) : (
            <Textarea
              ref={sourceTextareaRef}
              mono
              id={resolvedControlId}
              required={resolvedRequired ? true : undefined}
              invalid={resolvedInvalid}
              aria-label={ariaLabelProp ?? (resolvedControlId === undefined ? t(MARKDOWN_EDITOR_COPY.sourceTextareaLabel) : undefined)}
              aria-describedby={resolvedDescribedBy}
              placeholder={placeholder}
              disabled={disabled}
              readOnly={readOnly}
              rows={minRows}
              className="helmx-md-source-textarea"
              value={value}
              onChange={handleSourceChange}
              onKeyDown={handleSourceKeyDown}
              onKeyUp={(e) => handleSourceSelectOrMove(e.currentTarget)}
              onClick={(e) => handleSourceSelectOrMove(e.currentTarget)}
              onSelect={(e) => handleSourceSelectOrMove(e.currentTarget)}
            />
          )}

          {slashCommandsEnabled ? (
            <MarkdownSlashMenu
              open={slashOpen}
              query={slashQuery}
              items={visibleSlashItems}
              activeIndex={slashNav.activeIndex}
              anchor={slashAnchorRef.current}
              inputRef={surfaceAnchorRef}
              onActiveIndexChange={slashNav.setActiveIndex}
              getItemRef={slashNav.getItemRef}
              onPickCommand={handlePickSlashCommand}
              onClose={dismissSlashMenu}
            />
          ) : null}

          {enableTemplateSlotInserter ? (
            <TemplateSlotQuickPick
              open={quickPickOpen}
              activeIndex={quickPickNav.activeIndex}
              allowedFormats={templateSlotFormats}
              onActiveIndexChange={quickPickNav.setActiveIndex}
              getItemRef={quickPickNav.getItemRef}
              onPickPresetToken={handlePickQuickPreset}
              onOpenCustomBuilder={handleOpenCustomFromQuickPick}
            />
          ) : null}

          <CodeLanguagePicker
            open={codeLangPicker !== null}
            anchorEl={codeLangPicker?.anchorEl ?? null}
            currentLanguage={codeLangPicker?.language ?? ''}
            portalContainer={portalContainer}
            onSelectLanguage={(nextLang) => {
              const targetPos = codeLangPicker?.pos
              setCodeLangPicker(null)
              editorRef.current?.setCodeBlockLanguage(targetPos, nextLang)
            }}
            onClose={() => {
              const anchor = codeLangPicker?.anchorEl
              setCodeLangPicker(null)
              if (anchor == null || !anchor.isConnected) {
                editorRef.current?.focus()
              }
            }}
          />
        </div>

        {belowEditorSlot !== undefined && belowEditorSlot !== null ? (
          <div className="helmx-md-below-slot">{belowEditorSlot}</div>
        ) : null}

        {footerSlot !== undefined && footerSlot !== null ? (
          <div className="helmx-md-footer-slot">{footerSlot}</div>
        ) : null}

        {typeof window !== 'undefined'
          ? codePreviewSlots.map((slot) =>
              createPortal(
                editorHost.renderCodeBlockPreview({ language: slot.language, code: slot.code }),
                slot.container,
                slot.id,
              ),
            )
          : null}
      </div>
    )
  },
)
MarkdownEditor.displayName = 'MarkdownEditor'
