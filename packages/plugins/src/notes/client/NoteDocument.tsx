import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Callout, EmptyState, IconButton, copyToClipboard, useIsomorphicLayoutEffect, usePersistedState } from '@helmx/ui'
import { formatNavigationTargetHash, usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import { buildClientNoteDeepLinkTarget, parseNoteLineAnchor, resolveNoteLink, type NoteTabSession, type NoteLinkTarget, type NoteReadResult } from './models.ts'
import { DOCUMENT_HEADING_SELECTOR, resolveNoteDocumentTarget, SOURCE_BLOCK_SELECTOR } from './note-document-position.ts'
import { NoteInternalLinkPreview, type NotePreviewRequest } from './NoteInternalLinkPreview.tsx'
import { recordNoteAnchorCaret } from './viewport-anchor.ts'
import { NoteMarkdownView } from './NoteMarkdownView.tsx'
import type { NotesLibraryModel } from './useNotesLibraryModel.ts'
import { NOTES_COPY } from './copy.ts'

interface FoldRegion { key: string; control: HTMLElement; contents: HTMLElement[]; heading?: string }
const EMPTY_FOLDS: readonly string[] = []
const CONTROL_SLOT_SELECTOR = ':scope > [data-note-block-controls]'
// Markdown owns the empty slot. Only the portal may manage its children.
const CONTROL_SLOT = <span className="notes-document-controls" data-note-block-controls="" contentEditable={false} />

function readFoldRegions(root: HTMLElement): FoldRegion[] {
  const regions: FoldRegion[] = []
  for (const heading of root.querySelectorAll<HTMLElement>(DOCUMENT_HEADING_SELECTOR)) {
    const control = heading.querySelector<HTMLElement>(CONTROL_SLOT_SELECTOR)
    if (!control) continue
    const contents: HTMLElement[] = []
    for (let el = heading.nextElementSibling; el instanceof HTMLElement; el = el.nextElementSibling) {
      if (el.matches(DOCUMENT_HEADING_SELECTOR) && el.tagName <= heading.tagName) break
      contents.push(el)
    }
    regions.push({ key: `h:${heading.id}`, control, contents, heading: heading.id })
  }
  for (const item of root.querySelectorAll<HTMLElement>('li[data-md-start-line]')) {
    const control = item.querySelector<HTMLElement>(CONTROL_SLOT_SELECTOR)
    if (!control) continue
    const sublists = [...item.querySelectorAll<HTMLElement>(':scope > ul, :scope > ol')]
    if (sublists.length > 0) regions.push({ key: `li:${item.dataset['mdStartLine']}:${item.firstChild?.textContent?.trim().slice(0, 48) ?? ''}`, control, contents: sublists })
  }
  return regions
}

function applyFolds(regions: FoldRegion[], folded: ReadonlySet<string>): void {
  const all = new Set<HTMLElement>()
  const hidden = new Set<HTMLElement>()
  for (const region of regions) {
    for (const el of region.contents) {
      all.add(el)
      if (folded.has(region.key)) hidden.add(el)
    }
  }
  for (const el of all) el.toggleAttribute('data-note-folded', hidden.has(el))
}

function anchorElement(target: EventTarget | null): HTMLAnchorElement | null {
  return target instanceof Element ? target.closest('a:is([href], [data-helmx-link-target]):not([data-footnote-ref]):not([data-footnote-backref])') : null
}

export function NoteDocument({ note, session, model, rootRef, portalContainer }: {
  note: NoteReadResult
  session: NoteTabSession
  model: NotesLibraryModel
  rootRef: RefObject<HTMLDivElement | null>
  portalContainer: HTMLElement | null
}): ReactNode {
  const { store, ctx, hostTabActive: active, anchor, revision, anchorRequest } = model
  const { vaultId, key } = session
  const t = usePluginTranslator()
  const onCopySection = (section: string): void => {
    const target = formatNavigationTargetHash(buildClientNoteDeepLinkTarget(session.path, vaultId, section))
    if (!target) return
    const url = new URL(target, window.location.href)
    void copyToClipboard(url.href).then((ok) => ctx.notify(t(ok ? NOTES_COPY.copySectionLinkDone : NOTES_COPY.copyContentFailed), ok ? 'success' : 'error'))
  }
  const [rendered, setRendered] = useState<HTMLDivElement | null>(null)
  const [regions, setRegions] = useState<FoldRegion[]>([])
  const [folded, setFolded] = usePersistedState<readonly string[]>('folded', EMPTY_FOLDS, {
    tier: 'local', scopeKey: `note:${vaultId}:${note.path}`,
    parse: (value) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(-200) : undefined,
  })
  const [missingAnchor, setMissingAnchor] = useState(false)
  const [preview, setPreview] = useState<NotePreviewRequest | null>(null)
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const previewFocusRef = useRef<HTMLDivElement>(null)
  const restoringLinkFocus = useRef(false)
  const touchLink = useRef<HTMLAnchorElement | null>(null)
  const lastJump = useRef<{ anchor: string; request?: number; revision?: string } | null>(null)
  const clearPreviewTimer = useCallback(() => { clearTimeout(previewTimer.current); previewTimer.current = undefined }, [])
  const closePreview = useCallback(() => { clearPreviewTimer(); setPreview(null) }, [clearPreviewTimer])
  const scheduleClose = useCallback(() => {
    clearPreviewTimer()
    previewTimer.current = setTimeout(closePreview, 180)
  }, [clearPreviewTimer, closePreview])

  useIsomorphicLayoutEffect(() => {
    if (!rendered) return
    const next = readFoldRegions(rendered)
    setRegions(next)
    return () => { applyFolds(next, new Set()) }
  }, [rendered, note.content])

  useIsomorphicLayoutEffect(() => { applyFolds(regions, new Set(folded)) }, [regions, folded])

  useIsomorphicLayoutEffect(() => {
    if (!anchor) { lastJump.current = null; setMissingAnchor(false); return }
    if (!active || !rendered) return
    const range = parseNoteLineAnchor(anchor)
    const target = resolveNoteDocumentTarget(rendered, note, anchor, revision)
    setMissingAnchor(!target)
    if (!target) {
      lastJump.current = null
      return
    }
    if (lastJump.current?.anchor === anchor && lastJump.current.request === anchorRequest && lastJump.current.revision === revision) return
    lastJump.current = { anchor, request: anchorRequest, revision }
    const rangeBlocks = range && range.endLine > range.line
      ? [...rendered.querySelectorAll<HTMLElement>(SOURCE_BLOCK_SELECTOR)].filter((block) =>
        Number(block.dataset['mdStartLine']) <= range.endLine && Number(block.dataset['mdEndLine']) >= range.line)
      : [target]
    const regionsNow = readFoldRegions(rendered)
    const nextFolded = folded.filter((key) => !regionsNow.some((region) => region.key === key
      && region.contents.some((child) => rangeBlocks.some((block) => child.contains(block)))))
    if (nextFolded.length !== folded.length) { applyFolds(regionsNow, new Set(nextFolded)); setFolded(nextFolded) }
    const highlighted = new Set([target])
    if (range) {
      for (const block of rangeBlocks) {
        if (Number(block.dataset['mdStartLine']) >= range.line && Number(block.dataset['mdEndLine']) <= range.endLine) highlighted.add(block)
      }
    }
    rendered.querySelectorAll('[data-note-jump-target]').forEach((el) => el.removeAttribute('data-note-jump-target'))
    for (const el of highlighted) el.setAttribute('data-note-jump-target', '')
    target.scrollIntoView?.({ block: 'start' })
    recordNoteAnchorCaret(target)
    clearTimeout(highlightTimer.current)
    highlightTimer.current = setTimeout(() => { for (const el of highlighted) el.removeAttribute('data-note-jump-target') }, 2100)
  }, [active, anchor, revision, anchorRequest, rendered, note.content, note.sha256, note.totalLines, folded, setFolded])

  useEffect(() => () => { clearTimeout(highlightTimer.current) }, [])

  useEffect(() => {
    if (!active) closePreview()
    return clearPreviewTimer
  }, [active, note.path, clearPreviewTimer, closePreview])

  const previewTarget = (link: HTMLAnchorElement): NoteLinkTarget | null => {
    const target = resolveNoteLink({ vaultId, relPath: note.path }, link.dataset['helmxLinkTarget'] ?? link.getAttribute('href') ?? '')
    return target && (target.vaultId !== vaultId || target.relPath !== note.path) ? target : null
  }
  const hoverLink = (link: HTMLAnchorElement): void => {
    const target = previewTarget(link)
    if (!target || preview?.mobile) return
    clearPreviewTimer()
    if (preview?.link === link) return
    previewTimer.current = setTimeout(() => setPreview({ link, target, mobile: false }), 340)
  }
  const clickLink: NonNullable<MarkdownViewProps['onLinkClick']> = (href, event) => {
    const link = event.currentTarget
    const touch = touchLink.current === link
    touchLink.current = null
    if (touch && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      const target = previewTarget(link)
      if (target) {
        event.preventDefault()
        closePreview()
        return store.verifyNoteLink(target, (note) => setPreview({ link, target, mobile: true, note }), { source: link }).then(() => undefined)
      }
    }
    closePreview()
    return store.handleMarkdownLinkClick(key, href, event)
  }
  const returnToLink = (link: HTMLAnchorElement): void => {
    if (!link.isConnected || !link.getClientRects().length || link.closest('[inert], [aria-hidden="true"]')) return
    restoringLinkFocus.current = true
    try { link.focus({ preventScroll: true }) } finally { restoringLinkFocus.current = false }
  }
  const skipFoldPointer = (event: MouseEvent): void => event.preventDefault()

  return (
    <>
      {missingAnchor ? <Callout tone="warn">{t(NOTES_COPY.noAnchor)}</Callout> : null}
      <div ref={setRendered}
        onPointerOver={(event) => { const link = anchorElement(event.target); if (link && event.pointerType === 'mouse' && !(event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) hoverLink(link) }}
        onPointerOut={(event) => { const link = anchorElement(event.target); if (link && !preview?.mobile && event.pointerType === 'mouse' && !(event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) scheduleClose() }}
        onPointerDown={(event) => { touchLink.current = event.pointerType === 'touch' ? anchorElement(event.target) : null }}
        onFocus={(event) => { const link = anchorElement(event.target); if (link && !restoringLinkFocus.current && !touchLink.current && link.matches(':focus-visible')) hoverLink(link) }}
        onBlur={(event) => {
          if (!preview?.mobile && anchorElement(event.target) && !previewFocusRef.current?.contains(event.relatedTarget)) scheduleClose()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Tab' || event.shiftKey || event.target !== preview?.link || preview.mobile || !previewFocusRef.current) return
          event.preventDefault()
          previewFocusRef.current.focus({ preventScroll: true })
        }}>
        {note.content.trim() === '' ? <EmptyState compact title={t(NOTES_COPY.emptyBody)} /> : (
          <NoteMarkdownView text={note.content} sourcePositions blockAccessory={CONTROL_SLOT} onLinkClick={clickLink} resolveImage={store.getResolveImageForNote(key)} />
        )}
      </div>
      {regions.map((region, index) => {
        const isFolded = folded.includes(region.key)
        return createPortal(
          <>
            {region.contents.length > 0 ? (
              <IconButton size="xs" icon={isFolded ? 'chevron-right' : 'chevron-down'} label={t(isFolded ? NOTES_COPY.expandSection : NOTES_COPY.collapseSection)}
                aria-expanded={!isFolded} onMouseDown={skipFoldPointer}
                onClick={() => setFolded((prev) => prev.includes(region.key) ? prev.filter((key) => key !== region.key) : [...prev, region.key].slice(-200))} />
            ) : null}
            {region.heading ? (
              <IconButton size="xs" icon="link-2" label={t(NOTES_COPY.copySectionLink)} onMouseDown={skipFoldPointer}
                onClick={() => { if (region.heading) onCopySection(region.heading) }} />
            ) : null}
          </>,
          region.control, String(index),
        )
      })}
      {preview ? (
        <NoteInternalLinkPreview request={preview} store={store} onClose={closePreview}
          focusRef={previewFocusRef} onReturnFocus={returnToLink}
          onEnter={clearPreviewTimer} onLeave={scheduleClose} portalContainer={portalContainer ?? rootRef.current} />
      ) : null}
    </>
  )
}
