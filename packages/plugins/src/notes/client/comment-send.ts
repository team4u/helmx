import type { ContextReference, PluginClientContext } from '@helmx/protocol/browser'
import {
  CONTEXT_REF_MAX_TOTAL_BYTES, MAX_CONTEXT_REFERENCES_PER_INPUT, asRecord, isPosInt,
  newConversationRequestId, selectionReference, selectionSizeIssue, utf8ByteLength,
} from '@helmx/plugin-client'
import { indexCommentSource, type NoteCommentAnchor } from './comment-anchor.ts'
import { noteLocationContent, withNoteBinding } from '../navigation.js'
import {
  buildClientNoteDeepLinkTarget, formatNoteReferenceId, NOTES_PLUGIN_ID, NOTES_PROFILE_ID,
  noteLineAnchor, validateNoteRevision, type NoteReadResult,
} from './models.ts'

export interface SendNoteCommentsInput {
  note: NoteReadResult
  vault: string
  path: string
  conversationId?: number
  comments: readonly { anchor: NoteCommentAnchor; comment: string }[]
  summary?: string
  requestId?: string
  onCreated?: (conversationId: number, requestId: string) => void
}

export async function sendNoteComments(ctx: Pick<PluginClientContext, 'callAction' | 'locale'>, input: SendNoteCommentsInput): Promise<number> {
  const { vault, path, comments, note } = input
  const zh = ctx.locale === 'zh-CN'
  if (!comments.length || comments.length >= MAX_CONTEXT_REFERENCES_PER_INPUT || comments.some(c => !c.comment.trim())) {
    throw new Error(zh ? '请检查批注数量和内容。' : 'Check the number and contents of the comments.')
  }
  if (note.vault !== vault || note.path !== path || note.hasMore || !validateNoteRevision(note.sha256)) {
    throw new Error(zh ? '无法确认当前笔记版本，请重新加载。' : 'Could not verify the note version. Reload the note.')
  }
  const locate = indexCommentSource(note.content)
  const references: ContextReference[] = []
  const lines: string[] = []
  let bytes = 0
  for (const [i, { anchor, comment }] of comments.entries()) {
    const location = locate(anchor)
    if (!location) throw new Error(zh ? `第 ${i + 1} 条批注的原文已变化，请重新选择。` : `Select the passage for comment ${i + 1} again. It has changed.`)
    const range = noteLineAnchor(location.startLine, location.endLine)
    if (!range) throw new Error(zh ? '批注位置无效。' : 'Invalid selection location.')
    const source = {
      provider: NOTES_PLUGIN_ID, id: `${formatNoteReferenceId(vault, path)}#${range}`, icon: 'file-text',
      target: withNoteBinding(buildClientNoteDeepLinkTarget(path, vault, range, note.sha256), note.bindingId),
    }
    // Frozen selections bypass provider resolution. A single live location checks the
    // shared disk revision inside conversation admission, including on remote nodes.
    if (i === 0) {
      const target = `${source.target}&context=location`
      if (target.length > 512) throw new Error(zh ? '笔记来源路径过长。' : 'The note path is too long.')
      references.push({ ...source, label: note.title.slice(0, 256).trim(), target })
    }
    const label = `${i + 1} · ${range}` + (location.column ? (zh ? ` · 可见文本第 ${location.column} 列` : ` · visible column ${location.column}`) : '')
    if (location.column) source.target += `&column=${location.column}`
    const ref = selectionReference(location.quote, { ...source, label })
    const issue = selectionSizeIssue(ref, ctx.locale)
    if (issue) throw new Error(issue)
    references.push(ref)
    bytes += utf8ByteLength(location.quote)
    lines.push(`${label}\n${comment.trim()}`)
  }
  // Leave room for the live location or the host can skip resolution when out of budget.
  if (bytes + utf8ByteLength(noteLocationContent(vault, path, note.sha256)) > CONTEXT_REF_MAX_TOTAL_BYTES) {
    throw new Error(zh ? '选区总长度超限，请缩短后重试。' : 'Shorten the selections and try again.')
  }
  const text = [zh ? '笔记批注' : 'Note comments', ...lines, input.summary?.trim()].filter(Boolean).join('\n\n')
  const pluginId = 'core:conversations'
  let requestId = input.requestId ?? newConversationRequestId()
  let conversationId = input.conversationId
  if (conversationId === undefined) {
    const created = await ctx.callAction('create', { profileId: NOTES_PROFILE_ID, title: note.title, requestId }, { pluginId })
    const id = asRecord(created)?.['id']
    if (!isPosInt(id)) throw new Error(zh ? '未收到新会话编号。' : 'Missing new conversation ID.')
    conversationId = id
    requestId = newConversationRequestId()
    input.onCreated?.(id, requestId)
  }
  // The destination is part of the payload. Setting the caller conversation would mark this user input as agent-originated.
  const result = asRecord(await ctx.callAction('send', { conversationId, text, references, requestId, whenPendingAsk: 'reject' }, { pluginId }))
  if (!isPosInt(result?.['submissionId']) || result?.['status'] !== 'accepted') {
    throw new Error(zh ? '未确认批注送达，请检查目标会话。' : 'Delivery was not confirmed. Check the conversation.')
  }
  return conversationId
}
