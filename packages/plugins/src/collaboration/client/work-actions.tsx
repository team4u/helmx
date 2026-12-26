import type { DraftScope } from '@helmx/protocol/browser'
import { useRef, useState } from 'react'
import { truncateText, usePluginAction } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Field, IconButton, ModalDialog, Stack, Textarea } from '@helmx/ui'
import type { WorkView } from '../work-view.ts'
import { useText } from './model.ts'
import type { Request } from './topic-model.ts'
import { workMeta, type Report } from './work-model.ts'
import { WorkHandoff } from './work-handoff.tsx'

type Operation = 'amend' | 'pause' | 'resume' | 'cancel' | 'accept' | 'takeover'
type Props = {
  item: WorkView | Request; conversationId: number; ready: boolean; refresh: () => void
  report?: Report
  detail?: Request
  ownerIssue?: string
}

export function WorkActions({ item, conversationId, ready, refresh, report, detail, ownerIssue }: Props) {
  const t = useText()
  const [selected, setSelected] = useState<{ operation: Operation; key: string }>()
  const [text, setText] = useState('')
  const request = useRef<{ body: string; id: string } | undefined>(undefined)
  const action = usePluginAction<WorkView>({ notifyError: true, onSuccess() { request.current = undefined; setSelected(undefined); refresh() } })
  const { revision: expectedRevision, phase, ownerConversationId: owner, ownerVersion } = item
  const workId = 'workId' in item ? item.workId : item.dispatchId
  const responsible = owner === conversationId
  const worker = conversationId === item.targetConversationId
  const review = phase === 'review' && report?.kind === 'result' && !!report.reportId && report.delivery !== 'pending'
    && report.revision === expectedRevision && report.dispatchId === workId
    && (!('workId' in item) || (item.reportId === report.reportId && item.delivery !== 'pending' && !item.runIds?.length))
  const closed = phase === 'completed' || phase === 'cancelled' || (!phase && 'status' in item && (item.status === 'closed' || item.status === 'failed'))
  const operations: Operation[] = []
  const handedOff = ownerVersion > 0
  if (!closed && (responsible || (worker && !handedOff))) {
    if (responsible && review) operations.push('accept')
    if (phase === 'paused') operations.push('resume')
    else if (phase !== 'uncertain') {
      operations.push('amend')
      operations.push('pause')
    }
    if (responsible) operations.push('cancel')
  }
  const handoff = !closed && phase !== 'uncertain' && detail
  const labels = {
    amend: t('Add requirements', '追加要求'), pause: t('Pause', '暂停'), resume: t('Resume', '恢复'),
    cancel: t('Cancel work', '取消工作'), accept: t('Accept delivery', '验收通过'),
    takeover: !owner || ownerIssue ? t('Assign owner', '指定接管会话') : t('Hand off', '交接工作'),
  }
  // A confirmation or draft belongs to the version the reader actually saw.
  const key = JSON.stringify([conversationId, workId, expectedRevision, owner, ownerVersion, ownerIssue, phase, report?.reportId, report?.delivery, 'workId' in item && item.runIds])
  const operation = selected?.operation
  const current = ready && selected?.key === key && operation && (operation === 'takeover' ? !!handoff : operations.includes(operation))
  const picking = operation === 'takeover' && !!current
  const choose = (operation: Operation) => { setText(''); action.clearError(); setSelected({ operation, key }) }
  const send = (actor: number, expectedOwnerScope?: DraftScope | null) => {
    if (!current || action.pending || !operation || (operation === 'amend' && !text.trim())) return
    const input = { conversationId: actor, workId, expectedRevision, operation,
      ...(operation === 'takeover' && { expectedOwnerConversationId: owner ?? null, expectedOwnerVersion: ownerVersion, expectedOwnerScope }),
      ...(operation === 'amend' && { text: text.trim() }), ...(operation === 'accept' && { reportId: report!.reportId }) }
    const body = JSON.stringify(input)
    if (body !== request.current?.body) request.current = { body, id: `work-${crypto.getRandomValues(new Uint32Array(4)).join('-')}` }
    void action.run('work_update', { ...input, requestId: request.current.id }, { conversationId: actor })
  }
  const submit = () => send(conversationId)
  const description = {
    pause: t('Pause this work. Check its status before assuming execution has stopped.', '暂停这项工作。请核实执行状态后再判断是否已停止。'),
    resume: t('Continue this work with its existing requirements.', '按已有要求继续这项工作。'),
    cancel: t('End this work and keep its history. This cannot be undone.', '结束这项工作并保留记录。此操作不可撤销。'),
    accept: t('Accept this report and complete the work?', '确认这份回报满足当前要求并完成工作？'),
  }
  if (!operations.length && !handoff && !selected) return null
  const name = truncateText('title' in item ? item.title : item.text, 96)
  const close = () => setSelected(undefined)
  const inline = operations[0] === 'accept'
  return <>
    {inline && <Button size="sm" disabled={!ready || action.pending} onClick={() => choose('accept')}>{labels.accept}</Button>}
    {handoff && <Button size="sm" disabled={!ready || action.pending} aria-expanded={picking}
      onClick={() => picking ? close() : choose('takeover')}>{labels.takeover}</Button>}
    {!!operations.length && <DropdownMenu>
      <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Work actions', '工作操作')}
        pending={action.pending} disabled={!ready} /></DropdownMenuTrigger>
      <DropdownMenuContent portalled align="end">
        {operations.slice(inline ? 1 : 0).map(op => <DropdownMenuItem key={op} danger={op === 'cancel'} onSelect={() => choose(op)}>{labels[op]}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>}
    {picking && handoff && <WorkHandoff task={handoff} work={'workId' in item ? item : undefined}
      ownerIssue={ownerIssue} pending={action.pending} error={action.error} submit={send} close={close} />}
    {operation === 'amend' ? <ModalDialog open size="sm" title={labels.amend} initialFocus="first-field" onClose={close} closeDisabled={action.pending}
      onSubmit={submit} footer={<>
        <Button size="sm" variant="ghost" disabled={action.pending} onClick={close}>{t('Cancel', '返回')}</Button>
        <Button size="sm" variant="primary" pending={action.pending} disabled={!current || !text.trim()} onClick={submit}>{labels.amend}</Button>
      </>}>
      <Stack gap="md">
        <div>{name} · {workMeta(item, t)}</div>
        <Field label={t('What should change or be checked again?', '要补充、更正或重新验证什么？')}>
          <Textarea rows={4} value={text} maxLength={32000} disabled={action.pending} onChange={e => setText(e.target.value)} />
        </Field>
        {!current && ready && <Callout tone="warn">{t('Work changed. Review the new version before resubmitting.', '工作已变化，请核对新版后重新提交。')}</Callout>}
        {action.error && <Callout tone="err">{action.error}</Callout>}
      </Stack>
    </ModalDialog> : operation && operation !== 'takeover' && current && <ConfirmDialog open title={labels[operation]} confirmText={labels[operation]} danger={operation === 'cancel'}
      description={description[operation]} onOpenChange={open => { if (!open) close() }} onConfirm={submit}>
      <Stack gap="sm"><div>{name} · {workMeta(item, t)}</div>
        {operation === 'accept' && <div>{truncateText(report!.summary, 320)}</div>}
      </Stack>
    </ConfirmDialog>}
  </>
}
