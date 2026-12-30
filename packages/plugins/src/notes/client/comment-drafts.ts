import { usePersistedState, useUiStateScope, useUiStateStore } from '@helmx/ui'
import { containsSensitiveCredentialPattern, isPosInt, MAX_CONTEXT_REFERENCES_PER_INPUT } from '@helmx/plugin-client'
import { isCommentAnchor, type NoteCommentAnchor } from './comment-anchor.ts'

export const MAX_NOTE_COMMENTS = MAX_CONTEXT_REFERENCES_PER_INPUT - 1
export type NoteComment = { anchor: NoteCommentAnchor; comment: string }
export type CommentDraft = {
  comments: NoteComment[]
  summary: string
  conversationId?: number
  sending?: boolean
  requestId?: string
}

export function sourceConversationId(value?: string) {
  const id = Number(value)
  return value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(id) ? id : undefined
}

function parseDraft(raw: unknown): CommentDraft | undefined {
  if (!raw || typeof raw !== 'object') return
  const { summary, comments, conversationId, requestId } = raw as Partial<CommentDraft>
  if (typeof summary !== 'string' || !Array.isArray(comments) || !comments.length || comments.length > MAX_NOTE_COMMENTS
    || comments.some(c => !c || typeof c.comment !== 'string' || !isCommentAnchor(c.anchor))
    || (conversationId !== undefined && !isPosInt(conversationId))
    || (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)))) return
  // Keep the idempotency key after a reload, never the in-flight UI lock.
  return { comments, summary, conversationId, requestId }
}

function canPersist(draft: CommentDraft) {
  return !containsSensitiveCredentialPattern(draft.summary) && !draft.comments.some(({ anchor, comment }) =>
    containsSensitiveCredentialPattern(comment) || containsSensitiveCredentialPattern(anchor.quote)
    || containsSensitiveCredentialPattern(anchor.prefix + anchor.quote + anchor.suffix))
}

export function useCommentDrafts(vault: string | undefined, path: string, source?: number, protectedInput = false) {
  const store = useUiStateStore()
  const { owner } = useUiStateScope()
  const key = `comment-draft:${vault}`
  const scopeKey = `${source ?? 'standalone'}:${path}`
  const options = {
    tier: 'local' as const, scopeKey, parse: parseDraft, maxBytes: 256 * 1024, maxScopes: 100,
    serialize: (draft?: CommentDraft) => !protectedInput && draft && canPersist(draft) ? draft : undefined,
  }
  const [draft, set, clear] = usePersistedState<CommentDraft | undefined>(key, undefined, options)
  const address = { owner, key, scopeKey }
  const scopes = () => store?.scopes(address, 'local') ?? []
  function removeCommentDrafts(paths: ReadonlySet<string>) {
    for (const s of scopes()) if (paths.has(s.slice(s.indexOf(':') + 1))) store?.clear({ owner, key, scopeKey: s })
  }
  function moveCommentDraft(from: string, to: string) {
    if (!store) return
    for (const s of scopes()) {
      const start = s.indexOf(':') + 1
      if (s.slice(start) !== from) continue
      const old = { owner, key, scopeKey: s }
      const next = { owner, key, scopeKey: s.slice(0, start) + to }
      const current = store.get(old, undefined, options)
      if (!current || store.has(next, options)) continue
      store.set(next, current, options)
      store.clear(old)
    }
  }
  function updateCommentDraft(_path: string, previous: CommentDraft | undefined, next?: CommentDraft) {
    const value = next?.comments.length ? next : undefined
    if (!store) { if (value) set(value); else clear(); return }
    let target = address
    // A save may have moved this draft with the renamed note. A late receipt must
    // never erase another editor's newer draft, including after a tab switch.
    if (store.get(target, undefined, options) !== previous) {
      if (!previous) return
      const moved = scopes().find(s => store.get({ owner, key, scopeKey: s }, undefined, options) === previous)
      if (!moved) return
      target = { owner, key, scopeKey: moved }
    }
    if (value) store.set(target, value, options)
    else store.clear(target)
  }
  return {
    commentSource: source, commentsReady: !!vault, commentDraft: (current: string) => current === path ? draft : undefined,
    commentMemoryOnly: !!draft && (!store?.isSaved(address, 'local') || protectedInput || !canPersist(draft)),
    updateCommentDraft, moveCommentDraft, removeCommentDrafts,
  }
}
