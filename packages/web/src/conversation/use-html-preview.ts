import { useCallback, useEffect, useMemo, useState } from 'react'
import { useVisibleSubscription } from '@helmx/ui'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import type { HtmlPage, HtmlPrototype, ReadPrototypeFile } from './html-prototype.js'
import type { PreviewControllerState } from './preview-blob-hooks.js'

function workspaceReader(conversationId: number, entryPath: string, resolvedPath: string): ReadPrototypeFile {
  const root = entryPath.slice(0, entryPath.lastIndexOf('/') + 1)
  const canonical = resolvedPath.replaceAll('\\', '/')
  const directory = canonical.slice(0, canonical.lastIndexOf('/') + 1)
  return async (path, signal) => {
    const target = root + path
    const file = await conversationsApi.fetchWorkspaceFile(conversationId, target, { scope: 'workspace', signal })
    // A symlink inside the workspace can still point out of the prototype directory.
    if (!file.insideCwd || file.workspacePath !== target || file.resolvedPath?.replaceAll('\\', '/') !== directory + path) throw new Error(path)
    return new Uint8Array(await file.blob.arrayBuffer())
  }
}

interface PageState {
  page?: HtmlPage
  error?: string
  busy?: boolean
}

export function useHtmlPreview(preview: PreviewControllerState, active: boolean) {
  const { document: doc, state, html: type, name, text } = preview
  const workspacePath = state.phase === 'loaded' && 'workspacePath' in state && state.insideCwd ? state.workspacePath : undefined
  const resolvedPath = 'resolvedPath' in preview ? preview.resolvedPath : undefined
  const conversationId = doc.conversationId
  const blob = type && state.phase === 'loaded' ? state.blob : undefined
  const input = useMemo(() => {
    if (!type || !blob || (type === 'html' && text === null)) return
    return { type, blob, name, text, workspacePath, resolvedPath, conversationId }
  }, [type, blob, name, text, workspacePath, resolvedPath, conversationId])
  const [bundle, setBundle] = useState<HtmlPrototype>()
  const [path, setPath] = useState('')
  const [result, setResult] = useState<PageState>({})
  const [running, setRunning] = useState(false)
  const [width, setWidth] = useState(0)
  const [revision, setRevision] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [previous, setPrevious] = useState(input)
  if (input !== previous) {
    setPrevious(input)
    setRunning(false)
    setBundle(undefined)
    setPath('')
    setResult({})
  }
  useEffect(() => {
    if (!input) return
    let cancelled = false
    async function open(value: NonNullable<typeof input>): Promise<HtmlPrototype> {
      if (value.type === 'zip') return (await import('./html-prototype.js')).openHtmlArchive(value.blob)
      const read = value.conversationId && value.workspacePath && value.resolvedPath
        ? workspaceReader(value.conversationId, value.workspacePath, value.resolvedPath) : undefined
      return { entry: value.name, source: value.text!, pages: [value.name], read }
    }
    void open(input).then(next => {
      if (!cancelled) { setBundle(next); setPath(next.entry) }
    }, error => { if (!cancelled) setResult({ error: errorText(error) }) })
    return () => { cancelled = true }
  }, [input, attempt])

  const visible = active && preview.view === 'rich'
  const [mounted, setMounted] = useState(false)
  const subscribe = useCallback((signal: AbortSignal) => {
    setMounted(true)
    signal.addEventListener('abort', () => { setMounted(false); setRunning(false) }, { once: true })
  }, [])
  useVisibleSubscription({ active: !!input && visible, subscribe })
  useEffect(() => {
    if (!bundle || !active || (!visible && bundle.source !== undefined && path === bundle.entry)) return
    const controller = new AbortController()
    const { signal } = controller
    setResult({ busy: true })
    void import('./html-prototype.js').then(({ prepareHtmlPage }) => prepareHtmlPage(bundle, path, signal)).then(page => {
      if (!signal.aborted) setResult({ page })
    }, error => {
      if (!signal.aborted) setResult({ error: errorText(error) })
    })
    return () => controller.abort()
  }, [active, visible, bundle, path, revision])
  const page = result.page?.path === path ? result.page : undefined
  const pages = useMemo(() => bundle ? [...new Set([...bundle.pages, path, ...(page?.links.values() ?? [])])] : [], [bundle, path, page])
  const onError = useStableCallback((message: string) => {
    setRunning(false)
    setResult(last => ({ ...last, error: message }))
  })
  const onNavigate = useStableCallback((href: string) => {
    // Never turn an arbitrary string sent by a frame into a file read.
    const target = page?.links.get(href)
    if (target && visible) setPath(target)
  })
  if (!input) return
  return {
    page, path, pages, setPath, running, setRunning, width, setWidth, error: result.error,
    active: visible && mounted, revision, onNavigate, onError, busy: result.busy,
    invalidArchive: !bundle && type === 'zip' && !!result.error,
    reload: () => {
      setResult({})
      if (bundle) setRevision(v => v + 1)
      else setAttempt(v => v + 1)
    },
    source: page?.source ?? (path === bundle?.entry ? input.text : null),
    nested: input.type === 'zip' || (!!path && path !== bundle?.entry),
  }
}

export type HtmlPreviewState = NonNullable<ReturnType<typeof useHtmlPreview>>
