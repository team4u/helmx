import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ConversationDetail, ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
import { asRecord, formatErrorMessage, isPosInt, PluginQueryState, truncateText, useConversation, useConversationPreview, usePluginAction } from '@helmx/plugin-client'
import { Button, Callout, Checkbox, ConfirmDialog, EditorActions, Field, ModalDialog, Select, Stack, Textarea, usePersistedState } from '@helmx/ui'
import { useConversationLink, useText } from './model.ts'
import { useConclusion } from './use-conclusion.ts'
import { ArtifactChoices } from './choices.tsx'
import { topicKey, type DiscussionTopic, type Inbound } from './topic-model.ts'

type Props = {
  conversation: ConversationSummary; inbound: Inbound[]; mobile: boolean
  group?: string; ready: boolean; refresh: () => void
}
type Answer = { entryId: number; text: string }
type ReplyOption = Answer & { truncated: boolean }
type Draft = { artifact?: NonNullable<DiscussionTopic['conclusion']>['artifact']; text: string; entryId?: number; remember: boolean; expectedCreatedAt: number | null; requestId?: string }

function changesConclusion(value: Draft, current: NonNullable<DiscussionTopic['conclusion']>) {
  // Remembering is a fresh opt-in for each submission, even if the previous revision was remembered.
  return value.remember || value.text !== current.text || value.entryId !== current.entryId
    || value.artifact?.id !== current.artifact?.id || value.artifact?.conversationId !== current.artifact?.conversationId
}

function parseDraft(raw: unknown): Draft | undefined {
  const d = asRecord(raw)
  if (d?.artifact !== undefined) {
    const a = asRecord(d.artifact)
    if (!a || !isPosInt(a.conversationId) || typeof a.name !== 'string' || typeof a.id !== 'string') return
  }
  if (d && typeof d.text === 'string' && typeof d.remember === 'boolean' && (d.entryId === undefined || isPosInt(d.entryId))
    && (d.expectedCreatedAt === null || Number.isSafeInteger(d.expectedCreatedAt)) && (d.requestId === undefined || typeof d.requestId === 'string')) return d as Draft
}

function answers(entries: ConversationEntry[]) {
  const result: ReplyOption[] = []
  for (const entry of entries) {
    if (entry.kind !== 'pi.assistant' || !isPosInt(entry.id)) continue
    let truncated = asRecord(entry.data)?.truncated === true
    const text = entry.model?.flatMap(raw => {
      const message = asRecord(raw)
      if (message?.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') return []
      if (message.truncated) truncated = true
      if (typeof message.content === 'string') return [message.content]
      if (!Array.isArray(message.content)) return []
      return message.content.flatMap(value => {
        const block = asRecord(value)
        if (block?.type === 'text' && block.truncated) truncated = true
        return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
      })
    }).join('\n').trim()
    // The file picker carries references separately from the editable excerpt.
    const excerpt = text?.replace(/!?\[([^\]\n]*)\]\(artifact:(?:\/\/)?[\w.:-]+\)/g, '$1').trim()
    if (truncated || excerpt) result.push({ entryId: entry.id, text: excerpt ?? '', truncated })
  }
  return result.reverse()
}

// Mount a separate read for each selection so a late response cannot replace a newer choice or typed draft.
function OriginalReply({ conversationId, entryId, accept }: { conversationId: number; entryId: number; accept: (reply: Answer) => void }) {
  const t = useText()
  const [invalid, setInvalid] = useState(false)
  const { run, error } = usePluginAction<ConversationEntry>({
    onSuccess: entry => {
      const reply = entry.id === entryId && answers([entry])[0]
      if (!reply || reply.truncated) { setInvalid(true); return }
      accept({ entryId, text: reply.text })
    },
  })
  const load = useCallback(() => {
    setInvalid(false)
    void run('entry', { conversationId, entryId }, { pluginId: 'core:conversations' })
  }, [run, conversationId, entryId])
  useEffect(load, [load])
  return <PluginQueryState query={{
    error: error ?? (invalid ? t('Full reply unavailable.', '无法读取完整回答。') : undefined),
    retry: load,
  }} />
}

export function BringBack(props: Props) {
  const { inbound, ready } = props
  const t = useText()
  const [selected, setSelected] = useState<string>()
  const pending = inbound.find(b => !b.relation.conclusion)
  const initial = pending ?? inbound[0]
  const active = inbound.find(b => topicKey(b.relation) === selected)
  if (!initial) return null
  const label = pending ? t('Bring back', '带回') : t('Revise conclusion', '修订结论')
  const launch = () => setSelected(topicKey(initial.relation))
  return <>
    <Button size="sm" variant="ghost" icon="corner-up-left" disabled={!ready} aria-haspopup="dialog" title={label} onClick={launch}>
      {t('Bring back', '带回')}
    </Button>
    {active && <Editor key={selected} {...props} active={active} choose={setSelected} close={() => setSelected(undefined)} />}
  </>
}

type EditorProps = Props & { active: Inbound; choose: (key: string) => void; close: () => void }
export function Editor({ active, conversation, inbound, mobile, ready, refresh, group, choose, close }: EditorProps) {
  const t = useText()
  const jump = useConversationLink()
  const preview = useConversationPreview()
  const { peer, relation: topic } = active
  const { id } = conversation
  const { conclusion, canRemember } = topic
  const key = topicKey(topic)
  const [draft, setDraft, clear] = usePersistedState<Draft | undefined>(`bring-back/${key}`, undefined,
    { tier: 'session', scopeKey: `conv:${id}`, parse: parseDraft, debounceMs: 150 })
  const [confirm, setConfirm] = useState<'close' | Answer>()
  const [saved, setSaved] = useState<DiscussionTopic>()
  const [invalid, setInvalid] = useState(false)
  const { detail, loadError, reload } = useConversation(id, { includeLive: false })
  const [tail, setTail] = useState<ConversationDetail>()
  const latest = usePluginAction<ConversationDetail>({ onSuccess: data => { if (data.id === id) setTail(data) } })
  const options = useMemo(() => {
    const entries = new Map<number, ConversationEntry>()
    let reset = 0
    for (const page of [detail, tail]) {
      if (page?.id !== id) continue
      reset = Math.max(reset, page.latestResetEntryId ?? 0)
      for (const entry of page.entries) {
        if (entry.kind === 'pi.reset') reset = Math.max(reset, entry.id)
        entries.set(entry.id, entry)
      }
    }
    return answers([...entries.values()].filter(e => e.id > reset).sort((a, b) => a.id - b.id))
  }, [detail, tail, id])
  const last = Math.max(detail?.entries.at(-1)?.id ?? 0, tail?.entries.at(-1)?.id ?? 0)
  const latestMissing = (!tail && !!detail?.newerCursor) || (conversation.lastEntryId ?? 0) > last
  const runLatest = latest.run
  const loadLatest = useCallback(() => {
    void runLatest('get', { conversationId: id, turns: 10, view: 'full' }, { pluginId: 'core:conversations' })
  }, [runLatest, id])
  const needTail = !!detail && latestMissing && !tail && !draft && !conclusion && !saved
  useEffect(() => { if (needTail) loadLatest() }, [needTail, loadLatest])
  const first = latestMissing ? undefined : options[0]
  const version = conclusion?.createdAt ?? null
  const stored = useConclusion(topic, !saved)
  const loadingConclusion = !!conclusion && !stored.data && !saved
  const [requested, setRequested] = useState<number>()
  const [loaded, setLoaded] = useState<Answer>()
  const requestedReply = options.find(a => a.entryId === requested)
  const prefill = first?.truncated ? (loaded?.entryId === first.entryId ? loaded : undefined) : first
  const readId = requestedReply?.entryId ?? (!prefill && !draft && !conclusion && !saved ? first?.entryId : undefined)
  const value: Draft = draft ?? {
    text: conclusion ? stored.data?.text ?? '' : prefill?.text ?? '', entryId: conclusion ? conclusion.entryId : prefill?.entryId,
    artifact: conclusion?.artifact, remember: false, expectedCreatedAt: version,
  }
  const unavailable = value.remember && !canRemember
  const conflict = value.expectedCreatedAt !== version
  const answer = options.find(a => a.entryId === value.entryId)
  const action = usePluginAction<DiscussionTopic>({
    formatError: error => asRecord(error)?.code === 'memory_limit_exceeded'
      ? t('Project memory is full. Uncheck “Also save as a project decision” to bring back the full text.', '项目记忆容量不足。取消勾选「同时记为项目约定」即可带回全文。')
      : formatErrorMessage(error),
    onSuccess: result => {
      if (topicKey(result) !== key || !result.conclusion) { setInvalid(true); return }
      clear()
      setSaved(result)
      if (ready && version === value.expectedCreatedAt) refresh()
    },
    onError: () => { if (ready) refresh() },
  })
  const busy = action.pending
  const waitingForText = loadingConclusion || readId !== undefined || needTail
  const update = (patch: Partial<Draft>) => {
    action.clearError()
    setInvalid(false)
    const next = { ...value, ...patch, requestId: undefined }
    if (stored.data && next.expectedCreatedAt === version && !changesConclusion(next, stored.data)) clear()
    else setDraft(next)
  }
  const selectReply = (reply: Answer) => {
    const { text, entryId } = reply
    if (value.text && (draft || conclusion)) setConfirm({ text, entryId })
    else update({ text, entryId })
  }
  const text = value.text.trim()
  const changed = !conclusion || (!!stored.data && changesConclusion({ ...value, text }, stored.data))
  const canSubmit = ready && !busy && !waitingForText && !unavailable && !conflict && !!text && !saved && changed
  const submit = () => {
    if (!canSubmit) return
    const requestId = value.requestId ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
    setDraft({ ...value, requestId })
    void action.run('bring_back', {
      conversationId: id, sourceConversationId: peer.id, scope: topic.scope, ...(topic.targetScope && { targetScope: topic.targetScope }), text,
      ...(value.entryId && { entryId: value.entryId }), remember: value.remember,
      ...(value.artifact && { artifact: { id: value.artifact.id, conversationId: value.artifact.conversationId } }),
      expectedCreatedAt: value.expectedCreatedAt, requestId,
    })
  }
  const dismiss = () => {
    if (busy) return
    if (!saved && draft) setConfirm('close')
    else close()
  }
  const openOriginal = () => {
    close()
    jump(`conversation:${peer.id}${topic.sourceEntryId ? `?entry=${topic.sourceEntryId}` : ''}`)
  }
  const title = saved ? t('Conclusion brought back', '已带回结论') : conclusion ? t('Revise conclusion', '修订结论') : t('Bring back a conclusion', '带回结论')
  const destination = `${peer.title} #${peer.id}`
  const cancelLabel = draft ? t('Keep draft', '保留草稿') : t('Cancel', '再想想')
  const footer = saved ? <>
    <Button size="sm" variant="ghost" onClick={close}>{t('Close', '关闭')}</Button>
    <Button size="sm" variant="primary" onClick={openOriginal}>{t('Open original conversation', '打开原会话')}</Button>
  </> : conclusion ? <EditorActions onCancel={close} cancelLabel={cancelLabel} saving={busy}
    onSave={submit} saveDisabled={!canSubmit} saveLabel={t('Save', '保存')} /> : <>
    <Button size="sm" variant="ghost" disabled={busy} onClick={close}>{cancelLabel}</Button>
    <Button size="sm" icon="corner-up-left" variant="primary" pending={busy} disabled={!canSubmit} onClick={submit}>{t('Confirm', '确认带回')}</Button>
  </>
  const body = saved ? <Stack gap="sm">
    <span>{t(`Returned to ${destination}`, `已带回至「${destination}」`)}</span>
    <div className="collab-excerpt">{truncateText(saved.conclusion!.text, 320)}</div>
    {saved.conclusion?.artifact && <span>{saved.conclusion.artifact.name}</span>}
  </Stack> : <Stack gap="md">
    <div className="text-muted">{group && `${group} / `}{t(`From ${conversation.title} #${id}`, `来自「${conversation.title}」#${id}`)}</div>
    <Field label={t('Return to', '带回至')}>
      <Select value={key} disabled={busy || inbound.length < 2} options={inbound.map(b => ({ value: topicKey(b.relation), label: `${b.peer.title} #${b.peer.id}`,
        meta: b.relation.conclusion ? t('Brought back', '已带回') : undefined }))} onChange={e => choose(e.target.value)} />
    </Field>
    <Stack direction="horizontal" wrap gap="sm">
      <Button size="sm" variant="inline" disabled={busy} onClick={() => { close(); preview(peer.id, topic.sourceEntryId) }}>{t('Check original conversation', '核对原会话')}</Button>
      {value.entryId && <Button size="sm" variant="inline" disabled={busy} onClick={() => { close(); preview(id, value.entryId) }}>{t('View original reply', '查看回答原文')}</Button>}
    </Stack>
    {loadError && <Callout tone="err">{loadError} <Button size="xs" onClick={reload}>{t('Retry', '重试')}</Button></Callout>}
    {(latestMissing || !options.length) && <Button size="sm" disabled={busy} pending={latest.pending} onClick={loadLatest}>{t('Load recent replies', '加载最新回答')}</Button>}
    {loadingConclusion && <PluginQueryState query={stored} />}
    {readId !== undefined && <OriginalReply key={readId} conversationId={id} entryId={readId} accept={reply => {
      setLoaded(reply)
      if (requestedReply) {
        setRequested(undefined)
        selectReply(reply)
      }
    }} />}
    {latest.error && <Callout tone="err">{latest.error}</Callout>}
    {(options.length > 0 || value.entryId) && <Field label={t('Reply source', '回答来源')}>
      <Select value={String(readId ?? value.entryId ?? 'manual')} disabled={busy || loadingConclusion} options={[
        { value: 'manual', label: t('Manual text', '自行填写') },
        ...(value.entryId && !answer ? [{ value: String(value.entryId), label: `#${value.entryId}` }] : []),
        ...options.map(a => ({ value: String(a.entryId), label: `${a === first ? t('Latest reply · ', '最新回答 · ') : ''}#${a.entryId} ${truncateText(a.text, 60)}` })),
      ]} onChange={e => {
        const next = options.find(a => String(a.entryId) === e.target.value)
        setRequested(undefined)
        if (!next) update({ entryId: undefined })
        else if (!next.truncated) selectReply(next)
        else if (loaded?.entryId === next.entryId) selectReply(loaded)
        else setRequested(next.entryId)
      }} />
    </Field>}
    <ArtifactChoices conversationId={id} value={value.artifact} disabled={busy || waitingForText} onChoose={artifact => update({ artifact })} />
    <Field label={t('Text to bring back', '带回内容')}>
      <Textarea rows={mobile ? 4 : 6} value={value.text} disabled={busy || loadingConclusion} onChange={e => { setRequested(undefined); update({ text: e.target.value }) }} />
    </Field>
    {unavailable && <Callout tone="warn">{t('Project memory is unavailable. Restore it or uncheck the option to return only the conclusion.', '项目记忆不可用。请恢复记忆，或取消勾选后仅带回结论。')}</Callout>}
    {(canRemember || value.remember) && <Checkbox label={t('Also save as a project decision', '同时记为项目约定')} checked={value.remember} disabled={busy || waitingForText} onChange={remember => update({ remember })} />}
    {conflict && <Callout tone="warn">
      {t('The conclusion changed. Review it before revising.', '结论已变更，请核对后再修订。')}
      {stored.data && <ToolText text={stored.data.text} />}
      <Button size="sm" disabled={busy || loadingConclusion} onClick={() => update({ expectedCreatedAt: version })}>{t('Revise with my draft', '用当前草稿修订')}</Button>
    </Callout>}
    {(action.error || invalid) && <Callout tone="err">{action.error || t('Could not verify the destination.', '无法核对带回目标。')}</Callout>}
  </Stack>
  return <>
    <ModalDialog open sheet={mobile} title={title} initialFocus={mobile || saved ? 'container' : 'first-field'}
      dirty={!!draft && !saved} closeDisabled={busy} onClose={dismiss} onSubmit={saved ? undefined : submit} footer={footer}>{body}</ModalDialog>
    {confirm && <ConfirmDialog open title={confirm === 'close' ? t('Close and keep this draft?', '保留草稿并关闭？') : t('Replace the text with this reply?', '用这条回答替换当前内容？')}
      confirmText={confirm === 'close' ? t('Keep draft', '保留草稿') : t('Replace', '替换')} cancelText={t('Keep editing', '继续编辑')}
      onOpenChange={open => { if (!open) setConfirm(undefined) }} onConfirm={() => { if (confirm === 'close') close(); else update(confirm) }} />}
  </>
}

function ToolText({ text }: { text: string }) {
  return <div className="collab-quote">{text}</div>
}
