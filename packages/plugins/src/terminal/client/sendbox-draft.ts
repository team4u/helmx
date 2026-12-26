import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useIsomorphicLayoutEffect, usePersistedState, useUiStateScope, useUiStateStore } from '@helmx/ui'
import { createTemplateSession, updateTemplateSessionValue, type TemplateSessionState } from '@helmx/plugin-client'
import {
  MAX_SENDBOX_HEIGHT, clampSendBoxHeight, extractAtMentionContext, extractSlashShortcutContext,
  parsePersistedSendBoxDraft, parsePersistedSendBoxHistory, pushSendBoxHistory, type AtMentionContext, type DispatchSendBoxTextResult,
} from './keybindings.ts'
import type { SendBoxProps } from './SendBox.tsx'

type SlotDraft = ReturnType<typeof updateTemplateSessionValue>
interface Draft { text: string; session: TemplateSessionState | null }
interface Recall { index: number; original: string }
interface EditOptions {
  caret?: number
  preserveFocus?: boolean
  mention?: AtMentionContext | null
  dismissSlash?: boolean
  recall?: Recall
}

function setCaret(el: HTMLTextAreaElement, pos: number, focus = true) {
  if (focus) el.focus()
  el.setSelectionRange(pos, pos)
}

export function useSendBoxDraft({ terminalId, autoFocus, canAutoFocus, pendingInsert, onConsumePendingInsert }: SendBoxProps) {
  const store = useUiStateStore()
  const scope = useUiStateScope()
  const address = { key: 'sendbox-draft', owner: scope.owner, scopeKey: terminalId ? `term:${terminalId}` : scope.scopeKey }
  const storage = { tier: 'local' as const, scopeKey: address.scopeKey, parse: parsePersistedSendBoxDraft, debounceMs: 150 }
  const [plainText, persist, clear] = usePersistedState(address.key, '', storage)
  const [history, setHistory] = usePersistedState<string[]>('sendbox-history', [], { tier: 'local', parse: parsePersistedSendBoxHistory })
  const [editor, setEditor] = useState<{
    template?: SlotDraft
    mention?: AtMentionContext | null
    dismissedSlashText?: string
    recall?: Recall
    confirmation?: { text: string; submit: boolean }
  }>({})
  const { template, mention, dismissedSlashText, confirmation } = editor
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const pendingCaret = useRef<Pick<EditOptions, 'caret' | 'preserveFocus'> | null>(null)
  const text = template?.text ?? plainText
  const session = template?.session ?? null
  // Uploads can resolve in the same React batch, before the textarea reflects the first edit.
  const latest = useRef<Draft>({ text, session })

  function edit(next: string | SlotDraft, options: EditOptions = {}) {
    const slots = typeof next === 'string' ? undefined : next
    const value = typeof next === 'string' ? next : ''
    latest.current = slots ?? { text: value, session: null }
    pendingCaret.current = options
    setEditor({
      template: slots, recall: options.recall, mention: options.mention,
      dismissedSlashText: options.dismissSlash && extractSlashShortcutContext(value) ? value : undefined,
    })
    if (value) persist(value)
    else if (!slots || !template) clear()
  }

  useIsomorphicLayoutEffect(() => {
    if (latest.current.text !== text || latest.current.session !== session) latest.current = { text, session }
    const pending = pendingCaret.current
    pendingCaret.current = null
    const el = textareaRef.current
    if (pending?.caret === undefined || !el) return
    const doc = el.ownerDocument
    const focus = !pending.preserveFocus || doc.activeElement === doc.body
    setCaret(el, pending.caret, focus && canAutoFocus?.() !== false)
  })
  useIsomorphicLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const raw = el.scrollHeight
    el.style.height = `${clampSendBoxHeight(raw)}px`
    el.style.overflowY = raw > MAX_SENDBOX_HEIGHT ? 'auto' : 'hidden'
  }, [plainText, session])

  const didAutoFocus = useRef(false)
  useEffect(() => {
    if (!autoFocus) { didAutoFocus.current = false; return }
    if (didAutoFocus.current) return
    didAutoFocus.current = true
    if (textareaRef.current && canAutoFocus?.() !== false) setCaret(textareaRef.current, text.length)
  }, [autoFocus, canAutoFocus, text])

  function selection() {
    const draft = latest.current
    const el = draft.session ? null : textareaRef.current
    const start = pendingCaret.current?.caret ?? el?.selectionStart ?? draft.text.length
    return { draft, start, end: pendingCaret.current?.caret ?? el?.selectionEnd ?? start }
  }

  function insert(chunk: string, kind: 'snippet' | 'mention' | 'attachment', original?: ReturnType<typeof selection>) {
    // A second SendBox can update this terminal before React notifies this instance.
    const shared = store?.get(address, '', storage)
    const remoteEdit = shared !== undefined && !latest.current.session && shared !== latest.current.text
    const { draft, start, end } = remoteEdit
      ? { draft: { text: shared }, start: shared.length, end: shared.length }
      : original?.draft === latest.current ? original : selection()
    const prefix = draft.text.slice(0, start)
    const space = kind !== 'snippet' && /\S$/.test(prefix) ? ' ' : ''
    const before = prefix + space + chunk
    const next = before + draft.text.slice(end)
    edit(next, {
      caret: before.length, preserveFocus: kind === 'attachment',
      mention: kind === 'mention' ? extractAtMentionContext(next, before.length) : null,
    })
  }

  const lastInsertSeq = useRef(0)
  useEffect(() => {
    if (!pendingInsert || pendingInsert.seq === lastInsertSeq.current) return
    lastInsertSeq.current = pendingInsert.seq
    onConsumePendingInsert?.(pendingInsert.seq)
    if (!pendingInsert.text) return
    const created = !session && !text && createTemplateSession(pendingInsert.text)
    if (created) edit(created)
    else insert(pendingInsert.text, 'snippet')
  }, [pendingInsert, onConsumePendingInsert, session, text])

  function applySnippet(snippet: string) {
    const created = createTemplateSession(snippet)
    if (created) edit(created)
    else edit(snippet, { caret: snippet.length, dismissSlash: true })
    return !!created
  }

  function changeSlot(name: string, value: string) {
    const active = latest.current.session
    if (active) edit(updateTemplateSessionValue(active, name, value))
  }

  function recallHistory(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false
    const { selectionStart: pos, selectionEnd } = e.currentTarget
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || pos !== selectionEnd || !history.length) return false
    const previous = editor.recall
    const up = e.key === 'ArrowUp'
    if (up && !previous && text.slice(0, pos).includes('\n')) return false
    if (!up && (!previous || text.slice(pos).includes('\n'))) return false
    const index = (previous?.index ?? history.length) + (up ? -1 : 1)
    if (index < 0) return false
    const original = previous?.original ?? text
    const entry = history[index]
    e.preventDefault()
    if (entry === undefined) edit(original)
    else edit(entry, { recall: { index, original } })
    return true
  }

  function finishDispatch(snapshot: Draft, submit: boolean, result: DispatchSendBoxTextResult) {
    if (result.dispatched) setHistory(prev => pushSendBoxHistory(prev, snapshot.text))
    if (snapshot !== latest.current) return
    // A reopened editor may have replaced the persisted draft after this one unsubscribed.
    if (store && store.get(address, '', storage) !== plainText) return
    if (result.multiLineNoBracketedWarning) setEditor(prev => ({ ...prev, confirmation: { text: snapshot.text, submit } }))
    if (result.dispatched) edit('')
  }

  return {
    text, session, textareaRef, snapshot: () => latest.current, edit, insert, selection, applySnippet, changeSlot, recallHistory, finishDispatch,
    mention, dismissedSlashText,
    dismissSlash: () => setEditor(prev => ({ ...prev, dismissedSlashText: text })),
    dismissMention: () => setEditor(prev => ({ ...prev, mention: null })),
    pendingMultiLineSubmit: confirmation?.text === text ? confirmation.submit : null,
    cancelMultiLine: () => setEditor(prev => ({ ...prev, confirmation: undefined })),
  }
}
