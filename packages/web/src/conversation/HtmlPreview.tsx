import { useState } from 'react'
import { Button, Callout, DropdownMenu, HelmxIcon, HtmlSandbox, IconButton, Input, LoadingState, Popover } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { HtmlPreviewState } from './use-html-preview.js'

function ViewportPicker({ html }: { html: HtmlPreviewState }) {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const choose = (width: number) => { html.setWidth(width); setOpen(false) }
  const label = t('conv.html.width')
  const presets = [[0, t('conv.html.auto')], [390, t('conv.html.phone')], [768, t('conv.html.tablet')], [1440, t('conv.html.desktop')]] as const
  return (
    <Popover open={open} onOpenChange={value => { setOpen(value); setDraft(html.width ? String(html.width) : '') }}>
      <Popover.Trigger asChild>
        <IconButton size="sm" icon="monitor" active={html.width > 0} label={label} title={html.width ? `${label} · ${html.width}px` : label} />
      </Popover.Trigger>
      <Popover.Content portalled aria-label={label} align="start" className="html-preview-sizes">
        <Popover.Header title={label} />
        {presets.map(([width, title]) => (
          <Popover.Item key={width} selected={width === html.width} onClick={() => choose(width)}
            trailing={width ? `${width}px` : undefined}>{title}</Popover.Item>
        ))}
        <form onSubmit={event => { event.preventDefault(); choose(Number(draft)) }}>
          <Input type="number" required min={240} max={3840} size="sm" suffix="px" value={draft} onChange={event => setDraft(event.target.value)}
            placeholder={t('conv.html.custom')} aria-label={t('conv.html.custom')} />
          <IconButton type="submit" size="sm" variant="secondary" icon="check" label={t('conv.html.apply')} />
        </form>
      </Popover.Content>
    </Popover>
  )
}

export function HtmlPreviewControls({ html, source }: { html: HtmlPreviewState; source: boolean }) {
  const { t } = useWebLocale()
  const label = t(html.running ? 'conv.html.stop' : 'conv.html.run')
  return <>
    {html.pages.length > 1 && <DropdownMenu>
      <DropdownMenu.Trigger asChild>
        <IconButton size="sm" icon="layers" label={t('conv.html.pages')} title={html.path} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content portalled align="start" aria-label={t('conv.html.pages')}>
        {html.pages.map(path => <DropdownMenu.Item key={path} checked={html.path === path} onSelect={() => html.setPath(path)}>
          <span className="truncate" title={path}>{path}</span>
        </DropdownMenu.Item>)}
      </DropdownMenu.Content>
    </DropdownMenu>}
    {!source && <>
      <Button size="sm" variant={html.running ? 'secondary' : 'primary'} disabled={!html.page || html.busy}
        aria-label={label} title={html.running ? label : t('conv.html.trust')} onClick={() => { if (html.error) html.reload(); html.setRunning(!html.running) }}
        icon={<HelmxIcon name={html.running ? 'square' : 'play'} size={13} />}>
        <span className="pane-action-label">{label}</span>
      </Button>
      <ViewportPicker html={html} />
    </>}
  </>
}

export function HtmlPreviewStage({ html }: { html: HtmlPreviewState }) {
  const { t } = useWebLocale()
  const { page, error } = html
  if (error) return <Callout tone="err"><span role="alert">{t(html.invalidArchive ? 'conv.html.archiveFailed' : 'conv.html.failed', { message: error })}</span></Callout>
  if (!page) return <LoadingState label={t('common.loadingPreview')} />
  return <>
    {page.missing.length > 0 && <Callout tone="warn"><span role="status">{t('conv.html.missing', {
      files: page.missing.slice(0, 3).join(', ') + (page.missing.length > 3 ? ' …' : ''),
    })}</span></Callout>}
    <div className="html-preview-stage" data-swipe-ignore="true">
      <div className="html-preview-viewport" style={{ width: html.width || '100%' }}>
        <HtmlSandbox key={html.revision} html={page.html} title={page.path} active={html.active} running={html.running}
          onNavigate={html.onNavigate} onError={html.onError} />
      </div>
    </div>
  </>
}
