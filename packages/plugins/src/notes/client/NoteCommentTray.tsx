import { useId, useRef, useState } from 'react'
import { Button, Callout, ConfirmDialog, Field, IconButton, Select, Stack, Textarea, useIsomorphicLayoutEffect } from '@helmx/ui'
import { PluginQueryState, useConversationLink, useConversationQuery, useConversationSummaries } from '@helmx/plugin-client'
import type { useNoteComments } from './use-note-comments.ts'
import { noteLineAnchor } from './models.ts'

type Comments = ReturnType<typeof useNoteComments>

function ConversationTarget({ state }: { state: Comments }) {
  const { draft, source, t, update } = state
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const page = useConversationQuery(open ? { q: query.trim() || undefined, rootsOnly: false } : undefined)
  const id = draft?.conversationId
  const { byId } = useConversationSummaries(id ? [id] : [])
  const option = (id: number, title?: string) => ({ value: String(id), label: [`#${id}`, title].filter(Boolean).join(' · ') })
  const options = (page.rows ?? []).map(row => row.childMatch ?? row.root).filter(c => !c.archived).map(c => option(c.id, c.title))
  const newTarget = { value: 'new', label: t('New Notes assistant', '新建笔记助手') }
  if (!query.trim()) {
    if (source && !options.some(o => o.value === String(source))) options.unshift(option(source, t('Source conversation', '来源会话')))
    options.unshift(newTarget)
  }
  return <Select size="sm" className="notes-comment-target" aria-label={t('Send to', '目标会话')} disabled={draft?.sending}
    value={String(id ?? 'new')} options={options} selectedOption={id ? option(id, byId.get(id)?.summary?.title) : newTarget}
    open={open} onOpenChange={value => { setOpen(value); if (!value) setQuery('') }}
    remoteSearch={{ value: query, onChange: value => setQuery(value.slice(0, 256)),
      footer: page.error || page.pending ? <PluginQueryState query={page} /> : (page.previous || page.next) && (
        <Stack direction="horizontal" gap="xs">
          <Button size="sm" variant="inline" disabled={!page.previous} onClick={page.previous}>{t('Previous', '上一页')}</Button>
          <Button size="sm" variant="inline" disabled={!page.next} onClick={page.next}>{t('Next', '下一页')}</Button>
        </Stack>),
    }} onChange={e => draft && update({ ...draft, conversationId: e.target.value === 'new' ? undefined : Number(e.target.value) })} />
}

export function NoteCommentTray({ state }: { state: Comments }) {
  const { draft, t, expanded, setExpanded, focusRequest, setActive, error, delivered, setDelivered, invalid, locations, stale, jump, update, send } = state
  const open = useConversationLink()
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  const [deleting, setDeleting] = useState<number>()
  useIsomorphicLayoutEffect(() => {
    if (!focusRequest) return
    const input = list.current?.querySelectorAll('textarea')[focusRequest.index]
    input?.focus({ preventScroll: true })
    input?.scrollIntoView?.({ block: 'nearest' })
  }, [focusRequest])

  if (!draft) return delivered ? (
    <div className="notes-comment-bar" role="status">
      <span className="text-muted">{t('Comments sent', '批注已发送')}</span>
      <Button size="sm" variant="inline" icon="external-link" onClick={() => open(`conversation:${delivered}`)}>
        {t(`Open #${delivered}`, `打开会话 #${delivered}`)}
      </Button>
      <IconButton size="sm" icon="x" label={t('Dismiss', '关闭')} onClick={() => setDelivered(undefined)} />
    </div>
  ) : null

  const { comments, sending } = draft
  const remove = deleting === undefined ? undefined : comments[deleting]
  const title = t('Comments', '批注')
  return <section className="notes-comment-tray flex-col min-w-0" aria-label={title}>
    {expanded && <div className="notes-comment-list" id={listId} ref={list}>
      {comments.map(({ anchor, comment }, index) => {
        const location = locations[index]
        const label = `${t('Comment', '批注')} ${index + 1}`
        return <div className="notes-comment-entry" key={JSON.stringify(anchor)}>
          <div className="flex-row min-w-0 gap-1">
            <Button size="sm" variant="ghost" icon="search" disabled={!location} title={t('Locate passage', '定位原文')}
              aria-label={`${t('Locate', '定位')} ${label}`} onClick={() => jump(index)}>
              {location ? noteLineAnchor(location.startLine, location.endLine) : t('Outdated', '已失效')}
            </Button>
            <blockquote className="notes-comment-quote flex-1 break-word">{anchor.quote}</blockquote>
            <IconButton size="sm" icon="trash-2" label={`${t('Delete', '删除')} ${label}`} disabled={sending} onClick={() => setDeleting(index)} />
          </div>
          <Textarea rows={2} aria-label={label} placeholder={t('Write a comment', '填写批注')} disabled={sending} value={comment}
            onFocus={() => setActive(anchor)} onChange={event => update({ ...draft, comments: comments.map((c, i) => i === index ? { ...c, comment: event.target.value } : c) })} />
        </div>
      })}
      <Field label={t('Overall instructions (optional)', '整体要求（可选）')}>
        <Textarea rows={2} disabled={sending} value={draft.summary} onChange={event => update({ ...draft, summary: event.target.value })} />
      </Field>
    </div>}
    {expanded && (error || invalid) && <div className="notes-comment-issue break-word" role="alert">
      <Callout tone={error ? 'err' : 'warn'}>{error || stale}</Callout>
    </div>}
    <div className="notes-comment-bar">
      <Button size="sm" variant="ghost" icon={!expanded && (invalid || error) ? 'message-square-warning' : expanded ? 'chevron-down' : 'chevron-up'}
        title={error || (invalid ? stale : title)} aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded(!expanded)}>{title} {comments.length}</Button>
      <ConversationTarget state={state} />
      <Button size="sm" variant="primary" icon="send" pending={sending} disabled={invalid || comments.some(c => !c.comment.trim())}
        onClick={() => void send()}>{t('Send', '发送')}</Button>
    </div>
    {remove && <ConfirmDialog open danger title={t('Delete this comment?', '删除这条批注？')}
      description={comments.length === 1 && draft.summary ? t('This also removes the overall instructions.', '整体要求也会一并删除。') : remove.comment || remove.anchor.quote}
      confirmText={t('Delete', '删除')} cancelText={t('Cancel', '取消')} onOpenChange={value => { if (!value) setDeleting(undefined) }}
      onConfirm={() => { update({ ...draft, comments: comments.filter(c => c !== remove) }); setDeleting(undefined) }} />}
  </section>
}
