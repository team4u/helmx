import { useCallback, useRef, useState, type ReactNode } from 'react'
import { CodeBlockView, usePluginTranslator } from '@helmx/plugin-client'
import { Button, HtmlSandbox, IconButton, PaneToolbar, useVisibleSubscription } from '@helmx/ui'
import { copy as C } from './copy.ts'

export function HtmlPreview({ code, title, readOnlyPreview, inlineMenu, covered = false }: {
  code: string; title: string; readOnlyPreview?: boolean; inlineMenu?: ReactNode; covered?: boolean
}) {
  const t = usePluginTranslator()
  const host = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<'hidden' | 'static' | 'running'>('hidden')
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState<string>()
  // A run belongs to one visible instance. Returning to a hidden tab or a scrolled-away card requires a new click.
  const subscribe = useCallback((signal: AbortSignal) => {
    const hide = () => setMode('hidden')
    const show = () => setMode(current => current === 'hidden' ? 'static' : current)
    signal.addEventListener('abort', hide, { once: true })
    if (!host.current) return
    if (typeof IntersectionObserver !== 'function') { show(); return }
    const observer = new IntersectionObserver(entries => {
      if (signal.aborted) return
      if (entries.at(-1)?.isIntersecting) show()
      else hide()
    })
    observer.observe(host.current)
    signal.addEventListener('abort', () => observer.disconnect(), { once: true })
  }, [])
  useVisibleSubscription({ active: !covered, subscribe })
  const active = mode !== 'hidden' && !covered && error === undefined
  const playing = active && !readOnlyPreview && mode === 'running'
  const onError = useCallback((message: string) => {
    setMode(current => current === 'running' ? 'static' : current)
    setError(message)
  }, [])
  return <div className={inlineMenu ? 'visual-demo' : 'visual-demo visual-demo-expanded'}>
    <PaneToolbar density="compact" label={t(C.demo)}
      meta={<span className="helmx-pane-toolbar-title" role="status">{t(playing ? C.running : C.static)}</span>}
      actions={<>
        {!readOnlyPreview && <>
          <IconButton size="sm" icon="refresh-cw" label={t(C.reload)} disabled={!active} onClick={() => setRevision(value => value + 1)} />
          <Button size="sm" icon={playing ? 'square' : 'play'} disabled={!active} onClick={() => setMode(playing ? 'static' : 'running')}>
            {t(playing ? C.stop : C.run)}
          </Button>
        </>}
        {inlineMenu}
      </>} />
    <div className="visual-demo-viewport" ref={host}>
      {error !== undefined ? <CodeBlockView.Failure language="html-preview" code={code} readOnlyPreview={readOnlyPreview}
        summary={t(C.failed)} diagnostic="html_preview_failed" localDetail={error} retry={() => setError(undefined)} />
        : <HtmlSandbox key={revision} html={code} title={title} active={active} running={playing} onError={onError} />}
    </div>
  </div>
}
