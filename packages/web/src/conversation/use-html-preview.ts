import { useCallback, useMemo, useState } from 'react'
import { pathRulesForShape, targetPathShape } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect, useTopOverlayContent, useVisibleSubscription } from '@helmx/ui'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import type { HtmlPage, HtmlPrototype, ReadPrototypeFile } from './html-prototype.js'
import type { PreviewControllerState } from './preview-blob-hooks.js'

function workspaceReader(conversationId: number, entryPath: string, resolvedPath: string): ReadPrototypeFile {
  const root = entryPath.slice(0, entryPath.lastIndexOf('/') + 1)
  const rules = pathRulesForShape(targetPathShape(resolvedPath))
  const directory = rules.dirname(resolvedPath)
  return async (path, signal) => {
    const target = root + path
    const expectedResolvedPath = rules.join(directory, path)
    const file = await conversationsApi.fetchWorkspaceFile(conversationId, target, { scope: 'workspace', signal, expectedResolvedPath })
    if (!file.insideCwd || file.workspacePath !== target || file.resolvedPath !== expectedResolvedPath) throw new Error(path)
    return new Uint8Array(await file.blob.arrayBuffer())
  }
}

interface PageState {
  path: string
  source?: string
  page?: HtmlPage
  error?: string
}

export function useHtmlPreview(preview: PreviewControllerState, active: boolean) {
  const { document: doc, state, html: type, text } = preview
  // ZIP entries own their paths. Late artifact metadata must not reopen the archive at index.html.
  const name = type === 'zip' ? '' : preview.name
  const workspacePath = state.phase === 'loaded' && 'workspacePath' in state && state.insideCwd ? state.workspacePath : undefined
  const resolvedPath = 'resolvedPath' in preview ? preview.resolvedPath : undefined
  const conversationId = doc.conversationId
  const blob = type && state.phase === 'loaded' ? state.blob : undefined
  const line = doc.kind === 'workspace-file' && doc.startLine !== undefined ? `${doc.startLine}:${doc.endLine ?? ''}` : undefined
  const input = useMemo(() => {
    if (!type || !blob || (type === 'html' && text === null)) return
    return { type, blob, name, text, workspacePath, resolvedPath, conversationId, line }
  }, [type, blob, name, text, workspacePath, resolvedPath, conversationId, line])
  const [bundle, setBundle] = useState<HtmlPrototype>()
  const [path, setPath] = useState('')
  const [result, setResult] = useState<PageState>()
  const [approved, setApproved] = useState<HtmlPage>()
  const overlay = useTopOverlayContent()
  const body = preview.modalBodyRef
  useIsomorphicLayoutEffect(() => {
    // A modal can cover a reader without unmounting it. Resuming never implies script consent.
    if (approved && overlay && !overlay.contains(body.current)) setApproved(undefined)
  }, [approved, overlay, body])
  const [width, setWidth] = useState(0)
  const [revision, setRevision] = useState(0)
  const [previous, setPrevious] = useState(input)
  if (input !== previous) {
    setPrevious(input)
    setApproved(undefined)
    setBundle(undefined)
    setPath('')
    setResult(undefined)
  }
  const rich = preview.view === 'rich'
  const subscribe = useCallback((signal: AbortSignal) => {
    if (!input) return
    signal.addEventListener('abort', () => {
      setApproved(undefined)
      setResult(undefined)
    }, { once: true })
    async function load(value: NonNullable<typeof input>) {
      const { openHtmlArchive, prepareHtmlPage, readHtmlSource } = await import('./html-prototype.js')
      signal.throwIfAborted()
      if (!bundle) {
        const read = value.conversationId && value.workspacePath && value.resolvedPath
          ? workspaceReader(value.conversationId, value.workspacePath, value.resolvedPath) : undefined
        const next = value.type === 'zip' ? await openHtmlArchive(value.blob)
          : { entry: value.name, source: value.text!, pages: [value.name], read }
        if (!signal.aborted) { setBundle(next); setPath(next.entry) }
        return
      }
      const source = await readHtmlSource(bundle, path, signal)
      if (signal.aborted) return
      if (!rich) { setResult({ path, source }); return }
      try {
        const page = await prepareHtmlPage(bundle, path, source, signal)
        if (!signal.aborted) setResult({ path, source, page })
      } catch (error) {
        if (!signal.aborted) setResult({ path, source, error: errorText(error) })
      }
    }
    void load(input).catch(error => {
      if (!signal.aborted) setResult({ path, error: errorText(error) })
    })
  }, [input, bundle, path, rich, revision])
  useVisibleSubscription({ active: !!input && active, subscribe })
  const current = result?.path === path ? result : undefined
  const page = current?.page
  const pages = useMemo(() => bundle ? [...new Set([...bundle.pages, path, ...(page?.links.values() ?? [])])] : [], [bundle, path, page])
  const onError = useStableCallback((message: string) => {
    setApproved(undefined)
    setResult(last => last && { ...last, error: message })
  })
  const onNavigate = useStableCallback((href: string) => {
    // Never turn an arbitrary string sent by a frame into a file read.
    const target = page?.links.get(href)
    if (target && active && rich) setPath(target)
  })
  if (!input) return
  // A click authorizes exactly one prepared document, including its resolved scripts.
  const running = !!page && approved === page
  return {
    page, path, pages, setPath, running, width, setWidth, error: current?.error,
    active: active && rich, onNavigate, onError,
    invalidArchive: !bundle && type === 'zip' && !!current?.error,
    toggleRunning() {
      if (current?.error) setResult({ ...current, error: undefined })
      setApproved(running ? undefined : page)
    },
    reload: () => setRevision(v => v + 1),
    source: current?.source ?? (!path || path === bundle?.entry ? input.text : null),
    nested: input.type === 'zip' || (!!path && path !== bundle?.entry),
  }
}

export type HtmlPreviewState = NonNullable<ReturnType<typeof useHtmlPreview>>
