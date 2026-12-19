import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button, Callout, Dialog, DialogTitle, EmptyState, IconButton, LoadingState, MobileSheet, PaneToolbar,
  Popover, PopoverAnchor, PopoverContent, PopoverPortal, useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import { makeNoteTabKey, resolveNoteLink, type NoteLinkTarget, type NoteReadResult } from './models.ts'
import { resolveNoteDocumentTarget } from './note-document-position.ts'
import { NoteOutlinePopover } from './NoteOutlinePopover.tsx'
import { extractMarkdownHeadings } from './toc.ts'
import { NoteMarkdownView } from './NoteMarkdownView.tsx'
import { NOTES_COPY } from './copy.ts'

export interface NotePreviewRequest {
  link: HTMLAnchorElement
  target: NoteLinkTarget
  mobile: boolean
  note?: NoteReadResult
}

export interface NotePreviewResources {
  resolveImage: (tabKey: string) => MarkdownViewProps['resolveImage']
  onLinkClick: (tabKey: string, ...args: Parameters<NonNullable<MarkdownViewProps['onLinkClick']>>) => void | Promise<void>
  verify: (target: NoteLinkTarget, accept: (note: NoteReadResult) => void, preview: { source: HTMLElement }) => Promise<boolean>
  open: (target: NoteLinkTarget, preview: { source: HTMLElement; note?: NoteReadResult }) => Promise<boolean>
}

export function NoteInternalLinkPreview({ request, read, onClose, onEnter, onLeave, onReturnFocus, focusRef, resources, portalContainer }: {
  request: NotePreviewRequest
  read: (target: NoteLinkTarget) => Promise<NoteReadResult>
  onClose: () => void
  onEnter: () => void
  onLeave: () => void
  onReturnFocus: (link: HTMLAnchorElement) => void
  focusRef: RefObject<HTMLDivElement | null>
  resources: NotePreviewResources
  portalContainer?: HTMLElement | null
}): ReactNode {
  const t = usePluginTranslator()
  const locale = usePluginLocale()
  const [result, setResult] = useState<{ request: NotePreviewRequest; note?: NoteReadResult; error?: string } | null>(null)
  const [outlinePortal, setOutlinePortal] = useState<HTMLDivElement | null>(null)
  const setDesktopContent = useCallback((element: HTMLDivElement | null) => {
    focusRef.current = element
    setOutlinePortal(element)
  }, [focusRef])
  const proseRef = useRef<HTMLDivElement>(null)
  const [missingAnchor, setMissingAnchor] = useState(false)
  const returnFocus = useRef(false)
  // A deliberate interaction keeps the preview open when an outline or image overlay takes focus.
  const interactedWithPreview = useRef<NotePreviewRequest | null>(null)
  useEffect(() => {
    if (request.note) return
    let active = true
    void read(request.target).then(
      (note) => { if (active) setResult({ request, note }) },
      (error: unknown) => { if (active) setResult({ request, error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { active = false }
  }, [request, read])

  const current = request.note ? { request, note: request.note } : result?.request === request ? result : null
  const note = current?.note
  const title = note?.title ?? t(NOTES_COPY.previewLink)
  const headings = useMemo(() => note ? extractMarkdownHeadings(note.content) : [], [note])
  const tabKey = makeNoteTabKey(request.target.vaultId, request.target.relPath)
  const resolveImage = useMemo(() => resources.resolveImage(tabKey), [resources.resolveImage, tabKey])

  const jumpToAnchor = useCallback((anchor: string, revision?: string): void => {
    const prose = proseRef.current
    if (!note || !prose) return
    const target = resolveNoteDocumentTarget(prose, note, anchor, revision)
    setMissingAnchor(target === undefined)
    const scroller = prose.closest<HTMLElement>('.notes-link-preview-scroll, .helmx-mobile-sheet-body')
    if (target && scroller) scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12
  }, [note])

  useIsomorphicLayoutEffect(() => {
    setMissingAnchor(false)
    if (request.target.anchor) jumpToAnchor(request.target.anchor, request.target.revision)
  }, [request, jumpToAnchor, outlinePortal])

  const open = async (target: NoteLinkTarget, source: HTMLElement, loadedNote?: NoteReadResult): Promise<void> => {
    if (!await resources.open(target, { source, note: loadedNote })) return
    returnFocus.current = false
    onClose()
  }
  const clickLink: NonNullable<MarkdownViewProps['onLinkClick']> = (href, event) => {
    if (event.currentTarget.matches('[data-footnote-ref], [data-footnote-backref]')) return
    const target = resolveNoteLink(request.target, href)
    if (!target) return resources.onLinkClick(tabKey, href, event)
    event.preventDefault()
    if (target.vaultId === request.target.vaultId && target.relPath === request.target.relPath) {
      if (target.anchor) jumpToAnchor(target.anchor, target.revision)
    } else return open(target, event.currentTarget)
  }

  const actions = <>
    {note ? <NoteOutlinePopover key={tabKey} headings={headings} documentTitle={title} locale={locale} minHeadings={1}
      enableShortcut={false} containerRef={proseRef} portalContainer={outlinePortal} /> : null}
    <Button size="sm" icon="arrow-up-right" aria-label={t(NOTES_COPY.openPreviewedNote)} title={t(NOTES_COPY.openPreviewedNote)} disabled={note === undefined} onClick={(event) => { void open(request.target, event.currentTarget, note) }}>
      <span className="pane-action-label">{t(NOTES_COPY.openPreviewedNote)}</span>
    </Button>
  </>
  const body = current === null ? <LoadingState label={t(NOTES_COPY.loadingNote)} />
    : current.error !== undefined ? <Callout tone="err">{current.error}</Callout>
    : <div ref={proseRef} className="notes-reader-paper flex-col w-full min-w-0">
      {missingAnchor ? <Callout tone="warn">{t(NOTES_COPY.noAnchor)}</Callout> : null}
      {note?.content.trim() ? <NoteMarkdownView text={note.content} sourcePositions
        resolveImage={resolveImage} onLinkClick={clickLink} /> : <EmptyState compact title={t(NOTES_COPY.emptyBody)} />}
    </div>
  const titleText = <span className="truncate" title={title}>{title}</span>
  const restoreLinkFocus = () => onReturnFocus(request.link)

  if (request.mobile) {
    return (
      <Dialog open onOpenChange={(next) => { if (!next) { returnFocus.current = true; onClose() } }}>
        <MobileSheet ref={setOutlinePortal} className="notes-link-preview-sheet"
          heading={<DialogTitle className="helmx-modal-title truncate" title={title}>{title}</DialogTitle>} portalContainer={portalContainer} headerActions={actions}
          onCloseAutoFocus={(event) => { event.preventDefault(); if (returnFocus.current) restoreLinkFocus() }}>
          {body}
        </MobileSheet>
      </Dialog>
    )
  }
  return (
    <Popover open onOpenChange={(next) => { if (!next) onClose() }}>
      <PopoverAnchor virtualRef={{ current: request.link }} />
      <PopoverPortal container={portalContainer ?? undefined}>
        <PopoverContent ref={setDesktopContent} tabIndex={-1} className="notes-link-preview" aria-label={title} align="start" side="bottom" sideOffset={7}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => { event.preventDefault(); if (returnFocus.current) restoreLinkFocus() }}
          onEscapeKeyDown={() => { returnFocus.current = true }}
          onInteractOutside={(event) => { if (event.target === request.link || (event.target instanceof Node && request.link.contains(event.target))) event.preventDefault() }}
          onPointerEnter={onEnter}
          onPointerDown={() => { interactedWithPreview.current = request; onEnter() }}
          onFocus={() => { interactedWithPreview.current = request; onEnter() }}
          onPointerLeave={() => { if (interactedWithPreview.current !== request) onLeave() }}>
          <PaneToolbar density="compact" surface="transparent" meta={titleText} actions={<>
            {actions}
            <IconButton size="sm" icon="x" label={t(NOTES_COPY.closePreview)} onClick={() => { returnFocus.current = true; onClose() }} />
          </>} />
          <div className="notes-link-preview-scroll" tabIndex={0} role="region" aria-label={title}>{body}</div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
