import { usePersistedState } from '@helmx/ui'
import { containsSensitiveCredentialPattern, MAX_CONTEXT_REFERENCES_PER_INPUT } from '@helmx/plugin-client'
import { isCommentAnchor, type NoteCommentAnchor } from '../comment-anchor.js'

export const MAX_NOTE_COMMENTS = MAX_CONTEXT_REFERENCES_PER_INPUT - 1
export type NoteComment = { anchor: NoteCommentAnchor; comment: string }
export type CommentDraft = {
  comments: NoteComment[]
  summary: string
  conversationId?: number
  sending?: boolean
}

type Drafts = Record<string, CommentDraft>

export function sourceConversationId(value?: string) {
  const id = Number(value)
  return value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(id) ? id : undefined
}

function parseDrafts(raw: unknown): Drafts | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const drafts: Drafts = {}
  for (const [key, draft] of Object.entries(raw as Drafts)) {
    if (!/^(?:standalone|[1-9]\d*):.+\.md$/i.test(key) || !draft || typeof draft.summary !== 'string' || !Array.isArray(draft.comments)
      || !draft.comments.length || draft.comments.length > MAX_NOTE_COMMENTS
      || draft.comments.some(c => !c || typeof c.comment !== 'string' || !isCommentAnchor(c.anchor))
      || (draft.conversationId !== undefined && (!Number.isSafeInteger(draft.conversationId) || draft.conversationId < 1))) continue
    // In-flight work cannot survive a page reload. Retain its target and all user input.
    drafts[key] = { ...draft, sending: false }
  }
  return drafts
}

export function canPersistComments(draft: CommentDraft) {
  return !containsSensitiveCredentialPattern(draft.summary) && !draft.comments.some(({ anchor, comment }) =>
    containsSensitiveCredentialPattern(comment) || containsSensitiveCredentialPattern(anchor.quote)
    || containsSensitiveCredentialPattern(anchor.prefix + anchor.quote + anchor.suffix))
}

export function useCommentDrafts(vault: string, source?: number, protectedInput = false) {
  const draftKey = (path: string) => `${source ?? 'standalone'}:${path}`
  // One vault update lets an acknowledged title change move a draft before the host replaces its tab.
  const [commentDrafts, set] = usePersistedState<Drafts>('comment-drafts', {}, {
    tier: 'local', scopeKey: `vault:${vault}`, parse: parseDrafts, maxBytes: 512 * 1024,
    serialize: drafts => protectedInput ? undefined : Object.fromEntries(Object.entries(drafts).filter(([, draft]) => canPersistComments(draft))),
  })
  function removeCommentDrafts(paths: ReadonlySet<string>) {
    set(current => {
      const next = { ...current }
      for (const key of Object.keys(next)) if (paths.has(key.slice(key.indexOf(':') + 1))) delete next[key]
      return next
    })
  }
  function moveCommentDraft(from: string, to: string) {
    set(current => {
      let next = current
      for (const [key, draft] of Object.entries(current)) {
        const start = key.indexOf(':') + 1
        if (key.slice(start) !== from) continue
        const destination = key.slice(0, start) + to
        if (current[destination]) continue
        if (next === current) next = { ...current }
        next[destination] = draft
        delete next[key]
      }
      return next
    })
  }
  function updateCommentDraft(path: string, previous: CommentDraft | undefined, draft?: CommentDraft) {
    set(current => {
      // A rename may have changed the path, or another view may already own a newer draft.
      const key = previous ? Object.keys(current).find(key => current[key] === previous) : draftKey(path)
      if (!key || current[key] !== previous) return current
      const next = { ...current }
      if (draft?.comments.length) next[key] = draft
      else delete next[key]
      return next
    })
  }
  return { protectedInput, commentSource: source, commentDraft: (path: string) => commentDrafts[draftKey(path)], updateCommentDraft, moveCommentDraft, removeCommentDrafts }
}
