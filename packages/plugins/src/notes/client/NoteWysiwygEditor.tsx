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
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  Callout,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Input,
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
  type WysiwygResolvedImage,
} from './editor-loader.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
import { startsWithMarkdownH1 } from './models.ts'
import {
  joinNoteSegments,
  splitNoteSegments,
  updateFrontmatterTitle,
} from './note-segments.ts'

export type NoteEditorMode = 'wysiwyg' | 'source'

export interface NoteWysiwygEditorProps {
  notePath?: string
  noteTitle?: string
  originalContent: string
  draftContent: string
  saving: boolean
  isDirty: boolean
  portalContainer?: HTMLElement | null
  onDraftChange: (nextFullContent: string) => void
  onSave: () => void
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  resolveImageSrc?: (src: string, signal: AbortSignal) => Promise<WysiwygResolvedImage | null>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  /**
   * Optional screen-level teardown hook for React `<Activity>` keep-alive:
   * when provided, hiding the editor via `<Activity mode="hidden">` preserves
   * the live Milkdown instance & Undo/Redo history while the parent guarantees
   * `destroy()` on tab close, edit exit, eviction, or screen unmount.
   */
  registerEditorCleanup?: (cleanup: (() => void) | null) => void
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
  notePath,
  noteTitle,
  originalContent,
  draftContent,
  saving,
  isDirty,
  portalContainer: portalContainerProp,
  onDraftChange,
  onSave,
  onLinkClick,
  resolveImageSrc,
  onUploadAsset,
  registerEditorCleanup,
  loader,
}: NoteWysiwygEditorProps): ReactNode {
  const locale = usePluginLocale()
  const t = useCallback(
    (entry: (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]) => resolveLocalizedText(entry, locale),
    [locale],
  )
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
  const [localPortalContainer, setLocalPortalContainer] = useState<HTMLDivElement | null>(null)
  const effectivePortalContainer = portalContainerProp ?? localPortalContainer
  const [uploadingCount, setUploadingCount] = useState<number>(0)
  const [isDragOver, setIsDragOver] = useState<boolean>(false)

  const hostRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const dragDepthRef = useRef<number>(0)
  const editorRef = useRef<WysiwygEditorInstance | null>(null)
  const mountedHostRef = useRef<HTMLDivElement | null>(null)
  const mountedKeyRef = useRef<number>(-1)
  const mountedLoaderRef = useRef<NoteWysiwygLoader | null>(null)
  const segmentsRef = useRef(segments)
  segmentsRef.current = segments
  const draftContentRef = useRef(draftContent)
  draftContentRef.current = draftContent
  const modeRef = useRef(mode)
  modeRef.current = mode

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
  const resolveImageSrcRef = useRef(resolveImageSrc)
  resolveImageSrcRef.current = resolveImageSrc
  const onUploadAssetRef = useRef(onUploadAsset)
  onUploadAssetRef.current = onUploadAsset
  const registerEditorCleanupRef = useRef(registerEditorCleanup)
  registerEditorCleanupRef.current = registerEditorCleanup

  const destroyLiveEditor = useCallback((): void => {
    const inst = editorRef.current
    editorRef.current = null
    mountedHostRef.current = null
    mountedKeyRef.current = -1
    mountedLoaderRef.current = null
    registerEditorCleanupRef.current?.(null)
    if (inst !== null) {
      inst.destroy()
    }
  }, [])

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
      destroyLiveEditor()
      setEditorLoading(false)
      setActiveState(INITIAL_ACTIVE_STATE)
      return
    }

    const container = hostRef.current
    if (container === null) return

    const currentSegments = segmentsRef.current
    if (currentSegments.hasUnclosedFrontmatter) {
      destroyLiveEditor()
      setUnclosedWarning(true)
      setMode('source')
      return
    }

    const activeLoader = loader ?? defaultNoteWysiwygLoader

    // Returning from `<Activity mode="hidden">` with an intact live Milkdown instance:
    // keep the exact ProseMirror EditorView + Undo/Redo history without re-creating.
    if (
      editorRef.current !== null &&
      mountedHostRef.current === container &&
      mountedKeyRef.current === mountKey &&
      mountedLoaderRef.current === activeLoader
    ) {
      editorRef.current.setEditable(!savingRef.current)
      setActiveState(editorRef.current.getActiveState())
      setEditorLoading(false)
      registerEditorCleanupRef.current?.(destroyLiveEditor)
      return () => {
        if (registerEditorCleanupRef.current === undefined) {
          destroyLiveEditor()
        }
      }
    }

    // Tear down any stale instance (e.g. mountKey bumped or loader changed) before remounting.
    destroyLiveEditor()

    const abortController = new AbortController()
    let localInstance: WysiwygEditorInstance | null = null
    const initialBody = currentSegments.body
    mountedBodyRef.current = initialBody
    setEditorLoading(true)

    void (async () => {
      try {
        const runtime = await activeLoader.load()
        if (abortController.signal.aborted) return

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

        localInstance = instance
        editorRef.current = instance
        mountedHostRef.current = container
        mountedKeyRef.current = mountKey
        mountedLoaderRef.current = activeLoader
        registerEditorCleanupRef.current?.(destroyLiveEditor)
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
      // If still loading asynchronously, abort so a hidden/unmounted effect never races.
      if (localInstance === null) {
        abortController.abort()
        return
      }
      // Without keep-alive parent teardown management, destroy eagerly on unmount/cleanup.
      if (registerEditorCleanupRef.current === undefined) {
        abortController.abort()
        if (editorRef.current === localInstance) {
          editorRef.current = null
          mountedHostRef.current = null
          mountedKeyRef.current = -1
          mountedLoaderRef.current = null
        }
        localInstance.destroy()
        localInstance = null
      }
    }
  }, [mode, mountKey, loader, destroyLiveEditor])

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

  const insertUploadedAsset = useCallback((uploaded: UploadedVaultAsset, originalName: string): void => {
    const href = uploaded.relativePath ?? uploaded.path
    const label = originalName.trim() !== '' ? originalName.trim() : uploaded.name
    const isSafeInlineImage = uploaded.inlineSafe && uploaded.mime.startsWith('image/')
    const markdownSnippet =
      uploaded.markdownLink ?? (isSafeInlineImage ? `![${label}](${href})` : `[${label}](${href})`)

    if (modeRef.current === 'wysiwyg' && editorRef.current !== null) {
      if (isSafeInlineImage) {
        editorRef.current.insertImage({ src: href, alt: label })
      } else {
        editorRef.current.insertLink({ href, text: label })
      }
      return
    }

    // Source mode (or fallback if WYSIWYG instance is not yet ready): insert at Textarea caret.
    const textarea = sourceTextareaRef.current
    const currentText = draftContentRef.current
    const rawStart = textarea !== null ? textarea.selectionStart : currentText.length
    const rawEnd = textarea !== null ? textarea.selectionEnd : rawStart
    const start = Math.max(0, Math.min(rawStart, currentText.length))
    const end = Math.max(start, Math.min(rawEnd, currentText.length))
    const nextValue = `${currentText.slice(0, start)}${markdownSnippet}${currentText.slice(end)}`
    draftContentRef.current = nextValue
    lastEmittedDraftRef.current = nextValue
    onDraftChangeRef.current(nextValue)
    if (textarea !== null) {
      const nextCursor = start + markdownSnippet.length
      queueMicrotask(() => {
        try {
          textarea.focus()
          textarea.setSelectionRange(nextCursor, nextCursor)
        } catch {
          // Ignore focus/selection errors in non-interactive DOM environments.
        }
      })
    }
  }, [])

  const uploadFiles = useCallback(
    async (files: readonly File[]): Promise<void> => {
      const uploader = onUploadAssetRef.current
      if (uploader === undefined || savingRef.current || files.length === 0) return
      setUploadingCount((c) => c + files.length)
      try {
        for (const file of files) {
          try {
            const uploaded = await uploader(file)
            insertUploadedAsset(uploaded, file.name || uploaded.name)
          } catch {
            // Caller notifies via ctx.notify; never insert broken links on upload failure.
          } finally {
            setUploadingCount((c) => Math.max(0, c - 1))
          }
        }
      } catch {
        setUploadingCount(0)
      }
    },
    [insertUploadedAsset],
  )

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>): void => {
      const files = Array.from(event.target.files ?? [])
      event.target.value = ''
      if (files.length > 0) {
        void uploadFiles(files)
      }
    },
    [uploadFiles],
  )

  const handleTriggerFileUpload = useCallback((): void => {
    if (savingRef.current || onUploadAssetRef.current === undefined) return
    fileInputRef.current?.click()
  }, [])

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLElement>): void => {
      if (savingRef.current || onUploadAssetRef.current === undefined) return
      const dt = event.clipboardData
      if (!dt) return
      const imageFiles: File[] = []
      const directFiles = Array.from(dt.files ?? [])
      for (const f of directFiles) {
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
      void uploadFiles(imageFiles)
    },
    [uploadFiles],
  )

  const hasDraggedFiles = (dt: DataTransfer | null): boolean => {
    if (!dt) return false
    if (dt.files && dt.files.length > 0) return true
    if (dt.types && Array.from(dt.types).includes('Files')) return true
    return false
  }

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (savingRef.current || onUploadAssetRef.current === undefined) return
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }, [])

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (savingRef.current || onUploadAssetRef.current === undefined) return
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy'
    }
    setIsDragOver(true)
  }, [])

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (onUploadAssetRef.current === undefined) return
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
      if (savingRef.current || onUploadAssetRef.current === undefined) return
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (files.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      void uploadFiles(files)
    },
    [uploadFiles],
  )

  const toolbarDisabled = saving || editorLoading
  const uploading = uploadingCount > 0
  const fallbackReadOnlyTitle = noteTitle ?? notePath ?? ''
  const showFallbackReadOnlyTitle =
    mode === 'wysiwyg' &&
    !segments.hasFrontmatterTitle &&
    !startsWithMarkdownH1(segments.body) &&
    fallbackReadOnlyTitle !== ''

  const modeItems = useMemo(
    () => [
      { value: 'wysiwyg', label: t(NOTES_EDITOR_COPY.modeWysiwyg) },
      { value: 'source', label: t(NOTES_EDITOR_COPY.modeSource) },
    ],
    [t],
  )

  return (
    <div
      ref={setLocalPortalContainer}
      className={`notes-wysiwyg-root${isDragOver ? ' is-drag-over' : ''}`}
      onKeyDown={handleRootKeyDown}
      onPaste={handlePaste}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {onUploadAsset !== undefined ? (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="notes-wysiwyg-file-input"
          tabIndex={-1}
          aria-hidden="true"
          onChange={handleFileInputChange}
        />
      ) : null}
      <div className="notes-wysiwyg-toolbar" role="toolbar" aria-label={t(NOTES_EDITOR_COPY.toolbarLabel)}>
        <div className="notes-wysiwyg-toolbar-controls">
          {mode === 'wysiwyg' ? (
            <>
              <div className="notes-wysiwyg-toolbar-group">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={toolbarDisabled}
                      aria-label={t(NOTES_EDITOR_COPY.headingMenu)}
                      className={`notes-wysiwyg-heading-trigger${activeState.headingLevel > 0 ? ' is-active' : ''}`}
                      onMouseDown={preventFocusLoss}
                    >
                      <span className="notes-wysiwyg-glyph">
                        {activeState.headingLevel > 0 ? `H${activeState.headingLevel}` : 'H'}
                      </span>
                      <HelmxIcon name="chevron-down" size={11} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuPortal container={effectivePortalContainer ?? undefined}>
                    <DropdownMenuContent
                      portalled={false}
                      align="start"
                      sideOffset={4}
                      onCloseAutoFocus={(ev) => {
                        ev.preventDefault()
                        editorRef.current?.focus()
                      }}
                    >
                      <DropdownMenuItem
                        checked={activeState.headingLevel === 0}
                        onSelect={() => {
                          if (activeState.headingLevel > 0) {
                            editorRef.current?.toggleHeading(activeState.headingLevel as 1 | 2 | 3)
                          }
                        }}
                      >
                        {t(NOTES_EDITOR_COPY.paragraph)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        checked={activeState.headingLevel === 1}
                        onSelect={() => editorRef.current?.toggleHeading(1)}
                      >
                        {t(NOTES_EDITOR_COPY.heading1)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        checked={activeState.headingLevel === 2}
                        onSelect={() => editorRef.current?.toggleHeading(2)}
                      >
                        {t(NOTES_EDITOR_COPY.heading2)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        checked={activeState.headingLevel === 3}
                        onSelect={() => editorRef.current?.toggleHeading(3)}
                      >
                        {t(NOTES_EDITOR_COPY.heading3)}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenuPortal>
                </DropdownMenu>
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
                  <PopoverPortal container={effectivePortalContainer ?? undefined}>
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
              </div>

              <span className="notes-wysiwyg-toolbar-sep" aria-hidden="true" />

              <div className="notes-wysiwyg-toolbar-group">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="plus"
                      label={t(NOTES_EDITOR_COPY.insertMenu)}
                      disabled={toolbarDisabled}
                      onMouseDown={preventFocusLoss}
                    />
                  </DropdownMenuTrigger>
                  <DropdownMenuPortal container={effectivePortalContainer ?? undefined}>
                    <DropdownMenuContent
                      portalled={false}
                      align="start"
                      sideOffset={4}
                      onCloseAutoFocus={(ev) => {
                        ev.preventDefault()
                        editorRef.current?.focus()
                      }}
                    >
                      <DropdownMenuItem
                        icon={<BlockquoteGlyph />}
                        checked={activeState.blockquote}
                        onSelect={() => editorRef.current?.toggleBlockquote()}
                      >
                        {t(NOTES_EDITOR_COPY.blockquote)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        icon="file-code"
                        checked={activeState.codeBlock}
                        onSelect={() => editorRef.current?.insertCodeBlock()}
                      >
                        {t(NOTES_EDITOR_COPY.codeBlock)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        icon={<TableGlyph />}
                        onSelect={() => editorRef.current?.insertTable()}
                      >
                        {t(NOTES_EDITOR_COPY.table)}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        icon="minus"
                        onSelect={() => editorRef.current?.insertHr()}
                      >
                        {t(NOTES_EDITOR_COPY.horizontalRule)}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenuPortal>
                </DropdownMenu>

                {onUploadAsset !== undefined ? (
                  <IconButton
                    variant="ghost"
                    size="xs"
                    label={t(NOTES_EDITOR_COPY.attachFile)}
                    disabled={toolbarDisabled || uploading}
                    pending={uploading}
                    icon="paperclip"
                    onMouseDown={preventFocusLoss}
                    onClick={handleTriggerFileUpload}
                  />
                ) : null}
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
            <div className="notes-wysiwyg-toolbar-group">
              <span className="notes-wysiwyg-source-label">{t(NOTES_EDITOR_COPY.sourceBadge)}</span>
              {onUploadAsset !== undefined ? (
                <IconButton
                  variant="ghost"
                  size="xs"
                  label={t(NOTES_EDITOR_COPY.attachFile)}
                  disabled={saving || uploading}
                  pending={uploading}
                  icon="paperclip"
                  onClick={handleTriggerFileUpload}
                />
              ) : null}
            </div>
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
              <input
                type="text"
                className="notes-wysiwyg-title-input"
                value={segments.frontmatterTitle ?? ''}
                disabled={saving}
                placeholder={t(NOTES_EDITOR_COPY.titlePlaceholder)}
                aria-label={t(NOTES_EDITOR_COPY.titleLabel)}
                onChange={handleTitleChange}
              />
            </div>
          ) : showFallbackReadOnlyTitle ? (
            <div className="notes-wysiwyg-fallback-title" title={fallbackReadOnlyTitle}>
              {fallbackReadOnlyTitle}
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
                    resolveImage={resolveImageSrc}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <Textarea
          ref={sourceTextareaRef}
          mono
          className="notes-wysiwyg-source-textarea"
          aria-label={t(NOTES_EDITOR_COPY.sourceTextareaLabel)}
          value={draftContent}
          disabled={saving}
          onChange={handleSourceChange}
        />
      )}

      {uploading || isDragOver ? (
        <div className="notes-wysiwyg-status">
          <span className="notes-wysiwyg-uploading">
            {uploading
              ? t(NOTES_EDITOR_COPY.uploadingAttachment)
              : t(NOTES_EDITOR_COPY.dropFilesHint)}
          </span>
        </div>
      ) : null}
    </div>
  )
}
