import { useEffect, useState, type ReactNode } from 'react'
import { Button, Callout, Dialog, DialogTitle, EmptyState, LoadingState, MobileSheet, Popover, PopoverAnchor, PopoverContent, PopoverPortal } from '@helmx/ui'
import { MarkdownView, usePluginTranslator } from '@helmx/plugin-client'
import type { NoteLinkTarget, NoteReadResult } from './models.ts'
import { notePreviewText } from './note-document-position.ts'
import { NOTES_COPY } from './copy.ts'

export interface NotePreviewRequest {
  link: HTMLAnchorElement
  target: NoteLinkTarget
  mobile: boolean
}

export function NoteInternalLinkPreview({ request, read, onOpen, onClose, onEnter, onLeave, portalContainer }: {
  request: NotePreviewRequest
  read: (target: NoteLinkTarget) => Promise<NoteReadResult>
  onOpen: (target: NoteLinkTarget) => void
  onClose: () => void
  onEnter: () => void
  onLeave: () => void
  portalContainer?: HTMLElement | null
}): ReactNode {
  const t = usePluginTranslator()
  const [result, setResult] = useState<{ request: NotePreviewRequest; note?: NoteReadResult; error?: string } | null>(null)
  useEffect(() => {
    let active = true
    void read(request.target).then(
      (note) => { if (active) setResult({ request, note }) },
      (error: unknown) => { if (active) setResult({ request, error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { active = false }
  }, [request, read])

  const current = result?.request === request ? result : null
  const title = current?.note?.title ?? t(NOTES_COPY.previewLink)
  const text = current?.note && (!request.target.revision || request.target.revision === current.note.sha256)
    ? notePreviewText(current.note.content, request.target.anchor) : null
  const open = (target: NoteLinkTarget): void => { onClose(); onOpen(target) }
  const body = current === null ? <LoadingState label={t(NOTES_COPY.loadingNote)} />
    : current.error ? <Callout tone="err">{current.error}</Callout>
    : text ? <MarkdownView text={text} className="notes-link-preview-prose" onLinkClick={(_href, event) => event.preventDefault()} />
    : <EmptyState compact title={t(text === null ? NOTES_COPY.noAnchor : NOTES_COPY.emptyBody)} />
  const openButton = <Button size="sm" icon="arrow-up-right" onClick={() => open(request.target)}>{t(NOTES_COPY.openPreviewedNote)}</Button>

  if (request.mobile) {
    return (
      <Dialog open onOpenChange={(next) => { if (!next) onClose() }}>
        <MobileSheet heading={<DialogTitle>{title}</DialogTitle>} portalContainer={portalContainer} headerActions={openButton}
          onCloseAutoFocus={(event) => { event.preventDefault(); request.link.focus({ preventScroll: true }) }}>
          {body}
        </MobileSheet>
      </Dialog>
    )
  }
  return (
    <Popover open onOpenChange={(next) => { if (!next) onClose() }}>
      <PopoverAnchor virtualRef={{ current: request.link }} />
      <PopoverPortal container={portalContainer ?? undefined}>
        <PopoverContent className="notes-link-preview" aria-label={title} align="start" side="bottom" sideOffset={7}
          onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()}
          onPointerEnter={onEnter} onPointerLeave={onLeave} onFocus={onEnter}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onLeave() }}>
          <div className="notes-link-preview-head flex-between min-w-0"><strong className="truncate">{title}</strong>{openButton}</div>
          {body}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
