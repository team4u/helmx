import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect } from '../../use-isomorphic-layout-effect.js'
import { useKeepAliveBoundary, useKeepAliveCleanup } from '../keep-alive-context.js'
import { EMPTY_ACTIVE_STATE } from './config.js'
import {
  defaultMarkdownEditorLoader, type CodeBlockLabels, type CodeBlockPreviewSlot, type GitHubAlertLabels,
  type MarkdownControlAttributes, type MarkdownEditorLoader, type MarkdownHardBreakStyle,
  type MarkdownWysiwygEditorInstance, type MarkdownWysiwygEditorOptions,
} from './loader.js'

interface Settings {
  editable: boolean
  placeholder?: string
  highlightTemplateSlots: boolean
  codeBlockLabels: CodeBlockLabels
  alertLabels: GitHubAlertLabels
  attributes: MarkdownControlAttributes
  hasCodeBlockPreview: (language: string) => boolean
}

interface EditorInput extends Pick<MarkdownWysiwygEditorOptions,
  'onUserMarkdownChange' | 'onCursorContextChange' | 'onKeyDown' | 'onRequestCodeLanguagePicker' |
  'onRequestLinkPopover' | 'onRequestFind' | 'onFindMatchChange' | 'onSave' | 'onLinkClick' | 'resolveImageSrc'> {
  enabled: boolean
  loader?: MarkdownEditorLoader
  documentShortcuts: boolean
  promptSafe: boolean
  hardBreakStyle: MarkdownHardBreakStyle
  settings: Settings
  readBody: () => string
  onReady: (instance: MarkdownWysiwygEditorInstance) => void
  onError: (error: unknown) => void
}

interface EditorMount {
  container: HTMLElement
  loader: MarkdownEditorLoader
  schema: Pick<EditorInput, 'documentShortcuts' | 'promptSafe' | 'hardBreakStyle'>
  controller: AbortController
  applied?: EditorSnapshot
}

interface EditorSnapshot {
  settings: Settings
  body: string
}

// An editor can span several renders before creation completes, or while Activity is hidden.
// Compare against what this instance received, including its own edits, to avoid re-parsing echoes.
function syncEditor(editor: MarkdownWysiwygEditorInstance, applied: EditorSnapshot, input: EditorInput, initial = false) {
  const prev = applied.settings, next = input.settings
  applied.settings = next
  if (prev.editable !== next.editable) editor.setEditable(next.editable)
  if (prev.placeholder !== next.placeholder) editor.setPlaceholder(next.placeholder)
  if (prev.highlightTemplateSlots !== next.highlightTemplateSlots) editor.setHighlightTemplateSlots(next.highlightTemplateSlots)
  if (prev.codeBlockLabels !== next.codeBlockLabels) editor.setCodeBlockLabels(next.codeBlockLabels)
  if (prev.alertLabels !== next.alertLabels) editor.setAlertLabels(next.alertLabels)
  if (prev.attributes !== next.attributes) editor.setControlAttributes(next.attributes)
  if (prev.hasCodeBlockPreview !== next.hasCodeBlockPreview) editor.refreshCodeBlockPreviews()
  const body = input.readBody()
  if (applied.body !== body) {
    applied.body = body
    if (initial) editor.setMarkdown(body)
    else if (body !== editor.getMarkdown()) editor.setMarkdown(body, input.documentShortcuts ? { preserveSelection: true } : undefined)
  }
}

export function useWysiwygEditor(input: EditorInput) {
  const { enabled, loader = defaultMarkdownEditorLoader, promptSafe, hardBreakStyle, documentShortcuts } = input
  const schema = useMemo(() => ({ promptSafe, hardBreakStyle, documentShortcuts }), [promptSafe, hardBreakStyle, documentShortcuts])
  const boundary = useKeepAliveBoundary()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MarkdownWysiwygEditorInstance | null>(null)
  const mountRef = useRef<EditorMount | null>(null)
  const [activeState, setActiveState] = useState(EMPTY_ACTIVE_STATE)
  const [codePreviewSlots, setCodePreviewSlots] = useState<readonly CodeBlockPreviewSlot[]>([])
  const [status, setStatus] = useState<'idle' | 'loading' | MarkdownWysiwygEditorInstance>('idle')
  const latest = useRef(input)
  useIsomorphicLayoutEffect(() => {
    latest.current = input
    const mount = mountRef.current
    if (enabled && editorRef.current && mount?.applied && mount.loader === loader && mount.schema === schema) {
      syncEditor(editorRef.current, mount.applied, input)
    }
  })

  const destroy = useCallback(() => {
    const mount = mountRef.current
    if (!mount) return
    const instance = editorRef.current
    mountRef.current = null
    editorRef.current = null
    mount.controller.abort()
    instance?.destroy()
    setActiveState(EMPTY_ACTIVE_STATE)
    setCodePreviewSlots(slots => slots.length ? [] : slots)
  }, [])
  useKeepAliveCleanup(destroy)

  useEffect(() => {
    if (!enabled) {
      destroy()
      setStatus('idle')
      return
    }
    const container = hostRef.current
    if (!container) return
    const release = () => {
      // Only a connected, fully created editor can survive an Activity pause.
      if (!editorRef.current || !boundary?.isHidden() || !container.isConnected) destroy()
    }
    const mount = mountRef.current
    if (editorRef.current && mount?.container === container && mount.loader === loader && mount.schema === schema) {
      setActiveState(editorRef.current.getActiveState())
      return release
    }

    destroy()
    const controller = new AbortController()
    const { signal } = controller
    const pending: EditorMount = { container, loader, schema, controller }
    mountRef.current = pending
    setStatus('loading')
    const current = () => signal.aborted ? null : latest.current
    void (async () => {
      try {
        const runtime = await loader.load()
        if (signal.aborted) return
        const applied = { body: latest.current.readBody(), settings: latest.current.settings }
        const { settings, body: initialMarkdown } = applied
        const { attributes, ...controls } = settings
        const instance = await runtime.createMarkdownWysiwygEditor({
          container, signal, initialMarkdown, ...schema, ...controls, ...attributes,
          hasCodeBlockPreview: lang => current()?.settings.hasCodeBlockPreview(lang) ?? false,
          onCodeBlockPreviewSlotsChange: slots => { if (!signal.aborted) setCodePreviewSlots(slots) },
          onSelectionChange: state => { if (!signal.aborted) setActiveState(state) },
          onRequestCodeLanguagePicker: req => current()?.onRequestCodeLanguagePicker?.(req),
          onRequestLinkPopover: () => current()?.onRequestLinkPopover?.() ?? false,
          onRequestFind: opts => current()?.onRequestFind?.(opts) ?? false,
          onFindMatchChange: state => current()?.onFindMatchChange?.(state),
          onUserMarkdownChange: body => {
            applied.body = body
            current()?.onUserMarkdownChange(body)
          },
          onCursorContextChange: ctx => current()?.onCursorContextChange?.(ctx),
          onKeyDown: (event, ctx) => current()?.onKeyDown?.(event, ctx) ?? false,
          onSave: () => current()?.onSave?.(),
          onLinkClick: (href, event) => current()?.onLinkClick?.(href, event),
          resolveImageSrc: latest.current.resolveImageSrc
            ? (src, sig) => current()?.resolveImageSrc?.(src, sig) ?? Promise.resolve(null) : undefined,
        })
        if (signal.aborted) { instance.destroy(); return }
        editorRef.current = instance
        pending.applied = applied
        syncEditor(instance, applied, latest.current, true)
        setActiveState(instance.getActiveState())
        setStatus(instance)
      } catch (error) {
        if (signal.aborted) return
        destroy()
        setStatus('idle')
        latest.current.onError(error)
      }
    })()
    return release
  }, [enabled, loader, schema, boundary, destroy])

  // Activity restores the imperative handle in layout effects. Notify after the body has also caught up.
  useEffect(() => {
    if (enabled && status === editorRef.current) latest.current.onReady(status)
  }, [enabled, status])

  return { hostRef, editorRef, editorLoading: status === 'loading', activeState, codePreviewSlots }
}
