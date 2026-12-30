import { useEffect, useMemo, useRef, useState } from 'react'
import {
  copyToClipboard, highlightTextRanges, indexTextRanges, useIsomorphicLayoutEffect, type SelectionTextAction,
} from '@helmx/ui'
import { asRecord, formatErrorMessage, newConversationRequestId } from '@helmx/plugin-client'
import { commentOffset, createCommentAnchor, indexCommentSource, type NoteCommentAnchor } from './comment-anchor.ts'
import { MAX_NOTE_COMMENTS, type CommentDraft } from './comment-drafts.ts'
import { sendNoteComments } from './comment-send.ts'
import { noteLineAnchor } from './models.ts'
import type { NotesLibraryModel } from './useNotesLibraryModel.ts'

const EXCLUDE = 'button, [aria-hidden="true"], [data-note-block-controls], .md-frontmatter-card, .helmx-md-codeblock-header, .helmx-md-code-preview, .code-block-header'

function proseIndex(scroller: HTMLElement | null, editing: boolean) {
  const root = scroller?.querySelector<HTMLElement>(editing ? '.helmx-md-prosemirror' : '.notes-reader-prose-host')
  return root && indexTextRanges(root, EXCLUDE)
}

function findRange(index: ReturnType<typeof proseIndex>, anchor: NoteCommentAnchor) {
  if (!index) return null
  const offset = commentOffset(index.text, anchor)
  return offset === null ? null : index.range(offset, offset + anchor.quote.length)
}

export function useNoteComments(model: NotesLibraryModel, deliver = sendNoteComments) {
  const { ctx, locale, store, activeSession: session, readerRef, hostTabActive, updateCommentDraft } = model
  const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
  const source = model.commentSource
  const path = session?.path ?? ''
  const draft = session?.vaultId === model.activeVaultId ? model.commentDraft(path) : undefined
  const editing = !!session?.editing
  const content = session?.editing ? session.draftContent : session?.note?.content
  const [expanded, setExpanded] = useState(false)
  const [focusRequest, setFocusRequest] = useState<{ index: number }>()
  const [active, setActive] = useState<NoteCommentAnchor>()
  const [error, setError] = useState<string>()
  const [lastTarget, setLastTarget] = useState<number>()
  const inFlight = useRef<symbol | null>(null)
  const unavailable = t('Cannot identify this passage. Select more surrounding text.', '无法明确定位，请扩大选区后重试。')
  const stale = t('Some passages have changed or are ambiguous. Remove those comments and select the text again.', '部分原文已变化或无法唯一定位，请删除对应批注并重新划词。')
  // Typing in a comment leaves both the source index and the highlighted DOM ranges intact.
  const [anchors, setAnchors] = useState<NoteCommentAnchor[]>([])
  if (anchors.length !== (draft?.comments.length ?? 0) || anchors.some((anchor, i) => anchor !== draft?.comments[i]?.anchor)) {
    setAnchors(draft?.comments.map(c => c.anchor) ?? [])
  }
  const hasComments = anchors.length > 0
  const [settled, setSettled] = useState(content)
  const defer = editing && hasComments && (content?.length ?? 0) > 16_384
  useEffect(() => {
    if (!defer) return
    const timer = setTimeout(() => setSettled(content), 350)
    return () => clearTimeout(timer)
  }, [defer, content])
  const indexed = defer ? settled : content
  const locate = useMemo(() => hasComments && indexed ? indexCommentSource(indexed) : undefined, [indexed, hasComments])
  const locations = useMemo(() => anchors.map(anchor => locate?.(anchor)), [anchors, locate])
  const invalid = locations.some(location => !location)

  useIsomorphicLayoutEffect(() => {
    setExpanded(false)
    setFocusRequest(undefined)
    setActive(undefined)
    setError(undefined)
    setLastTarget(undefined)
    inFlight.current = null
  }, [session?.mountId, source])

  useIsomorphicLayoutEffect(() => {
    const scroller = readerRef.current
    if (!scroller || !hostTabActive || !anchors.length || !locate) return
    let dispose = () => {}
    function paint() {
      dispose()
      const index = proseIndex(scroller, editing)
      const normal: Range[] = [], selected: Range[] = []
      anchors.forEach((anchor, i) => {
        const range = locations[i] && findRange(index, anchor)
        if (range) (anchor === active ? selected : normal).push(range)
      })
      const clear = highlightTextRanges(normal)
      const clearActive = highlightTextRanges(selected, 'active')
      dispose = () => { clear(); clearActive() }
    }
    paint()
    // Both the Markdown renderer and the rich editor can mount or replace text after layout.
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new MutationObserver(() => {
      if (!defer) return paint()
      clearTimeout(timer)
      timer = setTimeout(paint, 400)
    })
    observer.observe(scroller, { childList: true, characterData: true, subtree: true })
    return () => { observer.disconnect(); clearTimeout(timer); dispose() }
  }, [readerRef, hostTabActive, editing, anchors, active, locations, locate, defer])

  function update(next?: CommentDraft) {
    if (draft?.sending) return
    setError(undefined)
    updateCommentDraft(path, draft, next && { ...next, requestId: undefined })
  }

  function add(text: string, range: Range) {
    if (draft?.sending || !session?.note || !content || session.vaultId !== model.activeVaultId) return
    if (!model.commentsReady) {
      ctx.notify(t('Wait for the vault to load before commenting.', '笔记库信息尚未就绪，请稍后再批注。'), 'warning')
      return
    }
    const index = proseIndex(readerRef.current, editing)
    const selection = index?.offsets(range)
    const anchor = index && selection && createCommentAnchor(index.text, selection.start, selection.end)
    const key = (value: string) => value.replace(/\s/g, '')
    const resolve = indexed === content && locate ? locate : indexCommentSource(content)
    if (!index || !anchor || key(anchor.quote) !== key(text) || !resolve(anchor)) {
      ctx.notify(unavailable, 'warning')
      return
    }
    if (editing && indexed !== content) setSettled(content)
    const previous = draft?.comments.findIndex(c => c.anchor.quote === anchor.quote && commentOffset(index.text, c.anchor) === selection?.start) ?? -1
    const comments = draft?.comments ?? []
    if (previous < 0 && comments.length >= MAX_NOTE_COMMENTS) {
      ctx.notify(t(`Send or delete a comment before adding more. The limit is ${MAX_NOTE_COMMENTS}.`, `一次最多批注 ${MAX_NOTE_COMMENTS} 处，请先发送或删除部分批注。`), 'warning')
      return
    }
    if (previous < 0) update({ ...(draft ?? { conversationId: lastTarget ?? source, summary: '' }), comments: [...comments, { anchor, comment: '' }] })
    setExpanded(true)
    setActive(comments[previous]?.anchor ?? anchor)
    setFocusRequest({ index: previous < 0 ? comments.length : previous })
    model.pinHostTab?.()
  }

  const textActions: SelectionTextAction[] = [
    { id: 'copy', label: t('Copy', '复制'), icon: 'copy', onSelect: text => {
      void copyToClipboard(text).then(ok => ctx.notify(ok ? t('Copied', '已复制') : t('Copy failed', '复制失败'), ok ? 'success' : 'error'))
    } },
    { id: 'comment', label: t('Comment', '批注'), icon: 'message-square', disabled: draft?.sending, onSelect: add },
  ]

  function jump(index: number) {
    const anchor = draft?.comments[index]?.anchor
    const location = locations[index]
    if (!anchor || !location || !session) return
    const scroller = readerRef.current
    const range = findRange(proseIndex(scroller, editing), anchor)
    if (!scroller || !range) { ctx.notify(unavailable, 'warning'); return }
    setActive(anchor)
    setExpanded(false)
    if (!editing && range.startContainer.parentElement?.closest('[data-note-folded]')) {
      store.openNoteTarget(session.vaultId, path, noteLineAnchor(location.startLine, location.endLine))
    }
    requestAnimationFrame(() => {
      if (!scroller.contains(range.startContainer)) return
      const rect = range.getClientRects?.()[0] ?? range.getBoundingClientRect?.()
      if (rect) scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3
      else range.startContainer.parentElement?.scrollIntoView?.({ block: 'center' })
    })
  }

  async function send() {
    if (!draft || !session || invalid || draft.sending || inFlight.current || draft.comments.some(c => !c.comment.trim())) return
    const request = Symbol()
    inFlight.current = request
    setError(undefined)
    let pending = { ...draft, sending: true, requestId: draft.requestId ?? newConversationRequestId() }
    updateCommentDraft(path, draft, pending)
    try {
      const saved = await store.saveForComments(session.key)
      if (!saved) throw new Error(t('Save the note title and body before sending.', '标题或正文未保存，请先处理保存问题。'))
      const id = await deliver(ctx, {
        vault: saved.vaultId, path: saved.note.path, note: saved.note, requestId: pending.requestId,
        ...(draft.conversationId && { conversationId: draft.conversationId }),
        comments: draft.comments.map(c => ({ anchor: c.anchor, comment: c.comment.trim() })), summary: draft.summary.trim() || undefined,
        onCreated: (conversationId, requestId) => {
          const created = { ...pending, conversationId, requestId }
          updateCommentDraft(path, pending, created)
          pending = created
        },
      })
      if (!Number.isSafeInteger(id) || id < 1) throw new Error(t('Delivery was not confirmed.', '未确认送达。'))
      updateCommentDraft(path, pending)
      if (inFlight.current === request) { setLastTarget(id); setExpanded(false) }
      ctx.notify(t(`Comments sent to #${id}`, `批注已发送至 #${id}`), 'success', { view: `conversation:${id}` })
    } catch (reason) {
      const code = asRecord(reason)?.['code']
      const rejected = typeof code === 'string' && ['notes_stale_reference', 'node_offline', 'node_draining', 'pending_ask', 'input_blocked', 'validation_error'].includes(code)
      updateCommentDraft(path, pending, { ...pending, sending: false, requestId: rejected ? undefined : pending.requestId })
      if (inFlight.current === request) {
        setError(formatErrorMessage(reason))
        setExpanded(true)
      } else ctx.notify(formatErrorMessage(reason), 'error')
    } finally { if (inFlight.current === request) inFlight.current = null }
  }

  const memoryOnly = model.commentMemoryOnly
  return { t, source, draft, memoryOnly, textActions, locations, invalid, stale, expanded, setExpanded, focusRequest, setActive, error, jump, update, send }
}
