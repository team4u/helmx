/**
 * Headless Milkdown WYSIWYG + Markdown Source dual-mode editor for `builtin:notes`.
 *
 * - Lazy-loads the Milkdown runtime chunk on demand via `editor-loader.ts`;
 * - Preserves frontmatter (comments, custom fields, BOM, CRLF/LF) and trailing
 *   `### 原始记录` verbatim via lossless 3-segment splitting (`note-segments.ts`);
 * - Zero false-dirty on mount/hydration or zero-edit mode switching;
 * - Guards against unclosed YAML frontmatter and gracefully falls back to Source
 *   mode if the WYSIWYG runtime fails to load or initialize.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './editor.css'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  Callout,
  HelmxIcon,
  IconButton,
  Input,
  Kbd,
  LoadingState,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  SegmentedControl,
  Textarea,
  resolveLocalizedText,
} from '@helmx/ui'
import { MarkdownView, usePluginLocale } from '@helmx/plugin-client'
import { NOTES_EDITOR_COPY } from './editor-copy.ts'
import {
  defaultNoteWysiwygLoader,
  type NoteWysiwygLoader,
  type WysiwygActiveState,
  type WysiwygEditorInstance,
} from './editor-loader.ts'
import {
  joinNoteSegments,
  splitNoteSegments,
  updateFrontmatterTitle,
} from './note-segments.ts'

export type NoteEditorMode = 'wysiwyg' | 'source'

export interface NoteWysiwygEditorProps {
  originalContent: string
  draftContent: string
  saving: boolean
  isDirty: boolean
  onDraftChange: (nextFullContent: string) => void
  onSave: () => void
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  loader?: NoteWysiwygLoader
}

const INITIAL_ACTIVE_STATE: WysiwygActiveState = {
  headingLevel: 0,
  bold: false,
  italic: false,
  strike: false,
  inlineCode: false,
  codeBlock: false,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  linkHref: null,
}

function BulletListGlyph(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="9" y1="6" x2="20" y2="6" />
      <line x1="9" y1="12" x2="20" y2="12" />
      <line x1="9" y1="18" x2="20" y2="18" />
      <circle cx="4.5" cy="6" r="1" fill="currentColor" />
      <circle cx="4.5" cy="12" r="1" fill="currentColor" />
      <circle cx="4.5" cy="18" r="1" fill="currentColor" />
    </svg>
  )
}

function OrderedListGlyph(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="10" y1="6" x2="21" y2="6" />
      <line x1="10" y1="12" x2="21" y2="12" />
      <line x1="10" y1="18" x2="21" y2="18" />
      <path d="M4 6h1v4" />
      <path d="M4 10h2" />
      <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" />
    </svg>
  )
}

function BlockquoteGlyph(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V21z" />
      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3z" />
    </svg>
  )
}

function LinkGlyph(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  )
}

function TableGlyph(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="3" y1="10" x2="21" y2="10" />
      <line x1="9" y1="4" x2="9" y2="20" />
      <line x1="15" y1="4" x2="15" y2="20" />
    </svg>
  )
}

export function NoteWysiwygEditor({
  originalContent,
  draftContent,
  saving,
  isDirty,
  onDraftChange,
  onSave,
  onLinkClick,
  loader,
}: NoteWysiwygEditorProps): ReactNode {
  const locale = usePluginLocale()
  const t = useCallback(
    (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale),
    [locale],
  )
  const titleInputId = useId()
  const linkInputId = useId()

  const segments = useMemo(() => splitNoteSegments(draftContent), [draftContent])

  const [mode, setMode] = useState<NoteEditorMode>(() =>
    splitNoteSegments(draftContent).hasUnclosedFrontmatter ? 'source' : 'wysiwyg',
  )
  const [unclosedWarning, setUnclosedWarning] = useState<boolean>(() =>
    splitNoteSegments(draftContent).hasUnclosedFrontmatter,
  )
  const [fallbackError, setFallbackError] = useState<string | null>(null)
  const [editorLoading, setEditorLoading] = useState<boolean>(false)
  const [activeState, setActiveState] = useState<WysiwygActiveState>(INITIAL_ACTIVE_STATE)
  const [rawOpen, setRawOpen] = useState<boolean>(false)
  const [linkOpen, setLinkOpen] = useState<boolean>(false)
  const [linkDraft, setLinkDraft] = useState<string>('')
  const [mountKey, setMountKey] = useState<number>(0)
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)

  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<WysiwygEditorInstance | null>(null)
  const segmentsRef = useRef(segments)
  segmentsRef.current = segments

  const originalTrailingNewlineRef = useRef<boolean>(
    splitNoteSegments(originalContent).body.endsWith('\n'),
  )
  const lastEmittedDraftRef = useRef<string | null>(null)
  const mountedBodyRef = useRef<string>(segments.body)
  const prevOriginalRef = useRef<string>(originalContent)

  const savingRef = useRef(saving)
  savingRef.current = saving
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty
  const onDraftChangeRef = useRef(onDraftChange)
  onDraftChangeRef.current = onDraftChange
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onLinkClickRef = useRef(onLinkClick)
  onLinkClickRef.current = onLinkClick

  // Reset editor state cleanly when parent reloads from disk or switches to a different note.
  useEffect(() => {
    if (originalContent === prevOriginalRef.current) return
    prevOriginalRef.current = originalContent
    lastEmittedDraftRef.current = null
    originalTrailingNewlineRef.current = splitNoteSegments(originalContent).body.endsWith('\n')
    setRawOpen(false)
    setLinkOpen(false)
    setFallbackError(null)
    const nextUnclosed = splitNoteSegments(draftContent).hasUnclosedFrontmatter
    setUnclosedWarning(nextUnclosed)
    if (nextUnclosed) {
      setMode('source')
    } else {
      setMountKey((prev) => prev + 1)
    }
  }, [originalContent, draftContent])

  // Clear unclosed YAML warning once fixed in Source mode.
  useEffect(() => {
    if (unclosedWarning && !segments.hasUnclosedFrontmatter) {
      setUnclosedWarning(false)
    }
  }, [unclosedWarning, segments.hasUnclosedFrontmatter])

  // Re-hydrate WYSIWYG only when `draftContent` is reset externally (never on our own edits or title edits).
  useEffect(() => {
    if (mode !== 'wysiwyg') return
    if (draftContent === lastEmittedDraftRef.current) return
    if (segments.body !== mountedBodyRef.current) {
      setMountKey((prev) => prev + 1)
    }
  }, [mode, draftContent, segments.body])

  // Sync read-only state while saving without remounting Milkdown.
  useEffect(() => {
    editorRef.current?.setEditable(!saving)
  }, [saving])

  // Lazy-load and mount Headless Milkdown whenever WYSIWYG mode is active.
  useEffect(() => {
    if (mode !== 'wysiwyg') {
      editorRef.current?.destroy()
      editorRef.current = null
      setEditorLoading(false)
      setActiveState(INITIAL_ACTIVE_STATE)
      return
    }

    const container = hostRef.current
    if (container === null) return

    const currentSegments = segmentsRef.current
    if (currentSegments.hasUnclosedFrontmatter) {
      setUnclosedWarning(true)
      setMode('source')
      return
    }

    const abortController = new AbortController()
    let localInstance: WysiwygEditorInstance | null = null
    const initialBody = currentSegments.body
    mountedBodyRef.current = initialBody
    setEditorLoading(true)

    const activeLoader = loader ?? defaultNoteWysiwygLoader

    void (async () => {
      try {
        const runtime = await activeLoader.load()
        if (abortController.signal.aborted) return

        container.replaceChildren()
        const instance = await runtime.createWysiwygEditor({
          container,
          initialMarkdown: initialBody,
          editable: !savingRef.current,
          signal: abortController.signal,
          onUserMarkdownChange: (nextBody) => {
            if (abortController.signal.aborted) return
            const latest = segmentsRef.current
            const normalizedBody =
              latest.rawRecordSuffix === '' &&
              !originalTrailingNewlineRef.current &&
              nextBody.endsWith('\n')
                ? nextBody.slice(0, -1)
                : nextBody
            mountedBodyRef.current = normalizedBody
            const nextFull = joinNoteSegments({
              bom: latest.bom,
              eol: latest.eol,
              frontmatterPrefix: latest.frontmatterPrefix,
              body: normalizedBody,
              rawRecordSuffix: latest.rawRecordSuffix,
            })
            lastEmittedDraftRef.current = nextFull
            onDraftChangeRef.current(nextFull)
          },
          onSelectionChange: (nextState) => {
            if (!abortController.signal.aborted) {
              setActiveState(nextState)
            }
          },
          onSave: () => {
            if (isDirtyRef.current && !savingRef.current) {
              onSaveRef.current()
            }
          },
          onLinkClick: (href, nativeEvent) => {
            onLinkClickRef.current?.(href, nativeEvent as unknown as MouseEvent<HTMLAnchorElement>)
          },
        })

        if (abortController.signal.aborted) {
          instance.destroy()
          container.replaceChildren()
          return
        }

        localInstance = instance
        editorRef.current = instance
        setActiveState(instance.getActiveState())
        setEditorLoading(false)
      } catch (err: unknown) {
        if (abortController.signal.aborted) return
        const message = err instanceof Error ? err.message : String(err)
        setEditorLoading(false)
        setFallbackError(message)
        setMode('source')
      }
    })()

    return () => {
      abortController.abort()
      if (localInstance !== null) {
        localInstance.destroy()
        localInstance = null
      }
      if (editorRef.current !== null) {
        editorRef.current.destroy()
        editorRef.current = null
      }
      container.replaceChildren()
    }
  }, [mode, mountKey, loader])

  const triggerSaveShortcut = useCallback((): void => {
    if (isDirtyRef.current && !savingRef.current) {
      onSaveRef.current()
    }
  }, [])

  const handleRootKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        triggerSaveShortcut()
      }
    },
    [triggerSaveShortcut],
  )

  const handleModeChange = useCallback(
    (nextMode: string): void => {
      if (nextMode !== 'wysiwyg' && nextMode !== 'source') return
      if (nextMode === mode) return
      setLinkOpen(false)
      if (nextMode === 'wysiwyg') {
        const parsed = splitNoteSegments(draftContent)
        if (parsed.hasUnclosedFrontmatter) {
          setUnclosedWarning(true)
          return
        }
        setUnclosedWarning(false)
        setFallbackError(null)
        setMode('wysiwyg')
        return
      }
      setMode('source')
    },
    [mode, draftContent],
  )

  const handleTitleChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const latest = segmentsRef.current
    const nextPrefix = updateFrontmatterTitle(latest.frontmatterPrefix, event.target.value)
    const nextFull = joinNoteSegments({
      bom: latest.bom,
      eol: latest.eol,
      frontmatterPrefix: nextPrefix,
      body: latest.body,
      rawRecordSuffix: latest.rawRecordSuffix,
    })
    lastEmittedDraftRef.current = nextFull
    onDraftChangeRef.current(nextFull)
  }, [])

  const handleSourceChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    const nextValue = event.target.value
    lastEmittedDraftRef.current = nextValue
    onDraftChangeRef.current(nextValue)
  }, [])

  const handleLinkOpenChange = useCallback((open: boolean): void => {
    setLinkOpen(open)
    if (open) {
      const currentHref = editorRef.current?.getActiveState().linkHref ?? ''
      setLinkDraft(currentHref)
    }
  }, [])

  const applyLink = useCallback((): void => {
    editorRef.current?.setLink(linkDraft)
    setLinkOpen(false)
  }, [linkDraft])

  const removeLink = useCallback((): void => {
    editorRef.current?.setLink('')
    setLinkDraft('')
    setLinkOpen(false)
  }, [])

  const handleLinkKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>): void => {
      if (event.key === 'Enter') {
        event.preventDefault()
        applyLink()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        setLinkOpen(false)
        editorRef.current?.focus()
      }
    },
    [applyLink],
  )

  const preventFocusLoss = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
  }, [])

  const toolbarDisabled = saving || editorLoading

  const modeItems = useMemo(
    () => [
      { value: 'wysiwyg', label: t(NOTES_EDITOR_COPY.modeWysiwyg) },
      { value: 'source', label: t(NOTES_EDITOR_COPY.modeSource) },
    ],
    [t],
  )

  return (
    <div ref={setPortalContainer} className="notes-wysiwyg-root" onKeyDown={handleRootKeyDown}>
      <div className="notes-wysiwyg-toolbar" role="toolbar" aria-label={t(NOTES_EDITOR_COPY.toolbarLabel)}>
        <div className="notes-wysiwyg-toolbar-controls">
          {mode === 'wysiwyg' ? (
            <>
              <div className="notes-wysiwyg-toolbar-group">
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.heading1)}
                  active={activeState.headingLevel === 1}
                  disabled={toolbarDisabled}
                  icon={<span className="notes-wysiwyg-glyph">H1</span>}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleHeading(1)}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.heading2)}
                  active={activeState.headingLevel === 2}
                  disabled={toolbarDisabled}
                  icon={<span className="notes-wysiwyg-glyph">H2</span>}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleHeading(2)}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.heading3)}
                  active={activeState.headingLevel === 3}
                  disabled={toolbarDisabled}
                  icon={<span className="notes-wysiwyg-glyph">H3</span>}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleHeading(3)}
                />
              </div>

              <span className="notes-wysiwyg-toolbar-sep" aria-hidden="true" />

              <div className="notes-wysiwyg-toolbar-group">
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.bold)}
                  active={activeState.bold}
                  disabled={toolbarDisabled}
                  icon={<span className="notes-wysiwyg-glyph notes-wysiwyg-glyph--bold">B</span>}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleBold()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.italic)}
                  active={activeState.italic}
                  disabled={toolbarDisabled}
                  icon={<span className="notes-wysiwyg-glyph notes-wysiwyg-glyph--italic">I</span>}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleItalic()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.strike)}
                  active={activeState.strike}
                  disabled={toolbarDisabled}
                  icon={<span className="notes-wysiwyg-glyph notes-wysiwyg-glyph--strike">S</span>}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleStrike()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.inlineCode)}
                  active={activeState.inlineCode}
                  disabled={toolbarDisabled}
                  icon="code"
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleInlineCode()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.codeBlock)}
                  active={activeState.codeBlock}
                  disabled={toolbarDisabled}
                  icon="file-code"
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.insertCodeBlock()}
                />
              </div>

              <span className="notes-wysiwyg-toolbar-sep" aria-hidden="true" />

              <div className="notes-wysiwyg-toolbar-group">
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.bulletList)}
                  active={activeState.bulletList}
                  disabled={toolbarDisabled}
                  icon={<BulletListGlyph />}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleBulletList()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.orderedList)}
                  active={activeState.orderedList}
                  disabled={toolbarDisabled}
                  icon={<OrderedListGlyph />}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleOrderedList()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.taskList)}
                  active={activeState.taskList}
                  disabled={toolbarDisabled}
                  icon="check-square"
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleTaskList()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.blockquote)}
                  active={activeState.blockquote}
                  disabled={toolbarDisabled}
                  icon={<BlockquoteGlyph />}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.toggleBlockquote()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.horizontalRule)}
                  disabled={toolbarDisabled}
                  icon="minus"
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.insertHr()}
                />
                <Popover open={linkOpen} onOpenChange={handleLinkOpenChange}>
                  <PopoverTrigger asChild>
                    <IconButton
                      variant="ghost"
                      size="xs"
                      label={t(NOTES_EDITOR_COPY.link)}
                      active={activeState.linkHref !== null}
                      disabled={toolbarDisabled}
                      icon={<LinkGlyph />}
                    />
                  </PopoverTrigger>
                  <PopoverPortal container={portalContainer}>
                    <PopoverContent
                      portalled={false}
                      align="start"
                      sideOffset={6}
                      className="notes-wysiwyg-link-popover"
                    >
                      <label className="notes-wysiwyg-link-popover-label" htmlFor={linkInputId}>
                        {t(NOTES_EDITOR_COPY.linkUrlLabel)}
                      </label>
                      <Input
                        id={linkInputId}
                        size="sm"
                        mono
                        value={linkDraft}
                        placeholder={t(NOTES_EDITOR_COPY.linkUrlPlaceholder)}
                        onChange={(e) => setLinkDraft(e.target.value)}
                        onKeyDown={handleLinkKeyDown}
                      />
                      <div className="notes-wysiwyg-link-popover-actions">
                        {activeState.linkHref !== null ? (
                          <Button variant="ghost" size="xs" onClick={removeLink}>
                            {t(NOTES_EDITOR_COPY.linkRemove)}
                          </Button>
                        ) : null}
                        <Button variant="primary" size="xs" onClick={applyLink}>
                          {t(NOTES_EDITOR_COPY.linkApply)}
                        </Button>
                      </div>
                    </PopoverContent>
                  </PopoverPortal>
                </Popover>
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.table)}
                  disabled={toolbarDisabled}
                  icon={<TableGlyph />}
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.insertTable()}
                />
              </div>

              <span className="notes-wysiwyg-toolbar-sep" aria-hidden="true" />

              <div className="notes-wysiwyg-toolbar-group">
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.undo)}
                  disabled={toolbarDisabled}
                  icon="rotate-ccw"
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.undo()}
                />
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.redo)}
                  disabled={toolbarDisabled}
                  icon="rotate-cw"
                  onMouseDown={preventFocusLoss}
                  onClick={() => editorRef.current?.redo()}
                />
              </div>
            </>
          ) : (
            <span className="notes-wysiwyg-source-label">{t(NOTES_EDITOR_COPY.sourceBadge)}</span>
          )}
        </div>

        <div className="notes-wysiwyg-toolbar-mode">
          <SegmentedControl
            size="sm"
            aria-label={t(NOTES_EDITOR_COPY.modeSwitchLabel)}
            value={mode}
            items={modeItems}
            disabled={saving}
            onValueChange={handleModeChange}
          />
        </div>
      </div>

      {unclosedWarning ? (
        <Callout tone="warn" title={t(NOTES_EDITOR_COPY.unclosedFrontmatterTitle)}>
          <div>{t(NOTES_EDITOR_COPY.unclosedFrontmatterBody)}</div>
        </Callout>
      ) : null}

      {fallbackError !== null ? (
        <Callout tone="warn" title={t(NOTES_EDITOR_COPY.fallbackTitle)}>
          <div>{t(NOTES_EDITOR_COPY.fallbackBody)}</div>
          <div className="mono break-word">{fallbackError}</div>
        </Callout>
      ) : null}

      {mode === 'wysiwyg' ? (
        <>
          {segments.hasFrontmatterTitle ? (
            <div className="notes-wysiwyg-title-row">
              <label className="notes-wysiwyg-title-label" htmlFor={titleInputId}>
                {t(NOTES_EDITOR_COPY.titleLabel)}
              </label>
              <Input
                id={titleInputId}
                size="sm"
                className="notes-wysiwyg-title-input"
                value={segments.frontmatterTitle ?? ''}
                disabled={saving}
                placeholder={t(NOTES_EDITOR_COPY.titlePlaceholder)}
                aria-label={t(NOTES_EDITOR_COPY.titleLabel)}
                onChange={handleTitleChange}
              />
            </div>
          ) : null}

          <div className="notes-wysiwyg-surface-wrap">
            {editorLoading ? (
              <div className="notes-wysiwyg-loading">
                <LoadingState label={t(NOTES_EDITOR_COPY.loadingEditor)} />
              </div>
            ) : null}
            <div
              ref={hostRef}
              className={editorLoading ? 'notes-wysiwyg-host notes-wysiwyg-host--hidden' : 'notes-wysiwyg-host'}
            />
          </div>

          {segments.rawRecord !== undefined && segments.rawRecord !== '' ? (
            <div className="notes-wysiwyg-raw-record">
              <div className="notes-wysiwyg-raw-head">
                <button
                  type="button"
                  className="notes-wysiwyg-raw-toggle"
                  aria-expanded={rawOpen}
                  onClick={() => setRawOpen((open) => !open)}
                >
                  <HelmxIcon name={rawOpen ? 'chevron-down' : 'chevron-right'} size={13} />
                  <span>{t(NOTES_EDITOR_COPY.rawRecordHeading)}</span>
                </button>
                <span className="notes-wysiwyg-raw-note">{t(NOTES_EDITOR_COPY.rawRecordReadOnly)}</span>
              </div>
              {rawOpen ? (
                <div className="notes-wysiwyg-raw-body">
                  <MarkdownView
                    text={segments.rawRecord}
                    className="notes-wysiwyg-raw-markdown"
                    onLinkClick={onLinkClick}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <Textarea
          mono
          className="notes-wysiwyg-source-textarea"
          aria-label={t(NOTES_EDITOR_COPY.sourceTextareaLabel)}
          value={draftContent}
          disabled={saving}
          onChange={handleSourceChange}
        />
      )}

      <div className="notes-wysiwyg-footer">
        <Kbd size="sm">Cmd/Ctrl+S</Kbd>
        <span>{t(NOTES_EDITOR_COPY.shortcutSaveHint)}</span>
        {mode === 'wysiwyg' ? (
          <span className="notes-wysiwyg-link-hint">{t(NOTES_EDITOR_COPY.modClickLinkHint)}</span>
        ) : null}
        {isDirty ? (
          <span className="notes-wysiwyg-dirty">{t(NOTES_EDITOR_COPY.unsavedChanges)}</span>
        ) : null}
      </div>
    </div>
  )
}
