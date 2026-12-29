import type { DraftScope } from '@helmx/protocol/browser'
import { useRef, useState, type ReactNode } from 'react'
import { truncateText, usePluginAction } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Field, IconButton, ModalDialog, Stack, Textarea } from '@helmx/ui'
import type { WorkDetail, WorkSummary } from '../work-contracts.ts'
import { useText } from './model.ts'
import { canReviewWork, currentReport, stopRequestId, workMeta } from './work-model.ts'
import { WorkHandoff } from './work-handoff.tsx'

type Operation = WorkSummary['operations'][number]
type Props = {
  item: WorkSummary | WorkDetail; conversationId: number; ready: boolean; refresh: () => void
  ownerIssue?: string
  children?: ReactNode
}

export function WorkActions({ item, conversationId, ready, refresh, ownerIssue, children }: Props) {
  const t = useText()
  const [selected, setSelected] = useState<{ operation: Operation; key: string }>()
  const [text, setText] = useState('')
  const request = useRef<{ body: string; id: string } | undefined>(undefined)
  const action = usePluginAction<WorkSummary>({ notifyError: true, onSuccess() { request.current = undefined; setSelected(undefined); refresh() } })
  const { workId, revision: expectedRevision, phase, ownerConversationId: owner, ownerVersion } = item
  const detail = 'reports' in item ? item : undefined
  const report = detail && currentReport(detail)
  const responsible = owner === conversationId
  const worker = conversationId === item.targetConversationId
  const accept = canReviewWork(item, conversationId) && report?.kind === 'result' && report.delivery !== 'pending'
  const operations = item.operations.filter(op => {
    if (op === 'takeover' || op === 'accept') return false
    if (op === 'cancel' || op === 'stop_waiting') return responsible
    return responsible || (worker && ownerVersion === 0)
  })
  const handoff = item.operations.includes('takeover') && detail
  const labels = {
    amend: t('Add requirements', '追加要求'), pause: t('Pause', '暂停'), resume: t('Resume', '恢复'),
    stop_waiting: t('Stop waiting for report', '停止等待回报'),
    cancel: t('Cancel work', '取消工作'), accept: t('Accept delivery', '验收通过'),
    takeover: !owner || ownerIssue ? t('Assign owner', '指定接管会话') : t('Hand off', '交接工作'),
  }
  // A confirmation or draft belongs to the version the reader actually saw.
  const key = JSON.stringify([conversationId, workId, expectedRevision, owner, ownerVersion, ownerIssue, phase, item.reportId, item.delivery, item.runIds, item.ask?.askId])
  const operation = selected?.operation
  const allowed = operation === 'takeover' ? !!handoff : operation === 'accept' ? accept : operation && operations.includes(operation)
  const current = ready && selected?.key === key && allowed
  const picking = operation === 'takeover' && !!current
  const choose = (operation: Operation) => { setText(''); action.clearError(); setSelected({ operation, key }) }
  const send = (actor: number, expectedOwnerScope?: DraftScope | null) => {
    if (!current || action.pending || !operation || (operation === 'amend' && !text.trim())) return
    const input = { conversationId: actor, workId, expectedRevision, expectedOwnerVersion: ownerVersion, operation,
      ...(operation === 'takeover' && { expectedOwnerConversationId: owner ?? null, expectedOwnerScope }),
      ...(operation === 'amend' && { text: text.trim() }), ...(operation === 'accept' && { reportId: report!.reportId }) }
    const body = JSON.stringify(input)
    if (body !== request.current?.body) request.current = { body, id: operation === 'stop_waiting' ? stopRequestId(item) : `work-${crypto.getRandomValues(new Uint32Array(4)).join('-')}` }
    void action.run('work_update', { ...input, requestId: request.current.id }, { conversationId: actor })
  }
  const submit = () => send(conversationId)
  const description = {
    pause: t('Pause this work. Check its status before assuming execution has stopped.', '暂停这项工作。请核实执行状态后再判断是否已停止。'),
    resume: t('Continue this work with its existing requirements.', '按已有要求继续这项工作。'),
    stop_waiting: t('Withdraw queued inputs. Running work continues and no further reports are expected.', '撤回排队中的输入，已开始的工作会继续。此后不再等待回报。'),
    cancel: t('End this work and keep its history. This cannot be undone.', '结束这项工作并保留记录。此操作不可撤销。'),
    accept: t('Accept this report and complete the work?', '确认这份回报满足当前要求并完成工作？'),
  }
  if (!operations.length && !accept && !handoff && !selected) return children
  const name = truncateText(item.title, 96)
  const close = () => setSelected(undefined)
  return <>
    {handoff && <Button size="sm" disabled={!ready || action.pending} aria-expanded={picking}
      onClick={() => picking ? close() : choose('takeover')}>{labels.takeover}</Button>}
    {!picking && operations.length > 0 && <DropdownMenu>
      <DropdownMenuTrigger asChild><IconButton size="sm" icon="more-horizontal" label={t('Work actions', '工作操作')}
        pending={action.pending} disabled={!ready} /></DropdownMenuTrigger>
      <DropdownMenuContent portalled align="end">
        {operations.map(op => <DropdownMenuItem key={op} danger={op === 'cancel' || op === 'stop_waiting'} onSelect={() => choose(op)}>{labels[op]}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>}
    {accept && !picking && <Button size="sm" variant="primary" disabled={!ready || action.pending} onClick={() => choose('accept')}>{labels.accept}</Button>}
    {picking && handoff && <WorkHandoff task={handoff}
      ownerIssue={ownerIssue} pending={action.pending} error={action.error} clearError={action.clearError} submit={send} close={close} />}
    {!picking && children}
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
    </ModalDialog> : operation && operation !== 'takeover' && current && <ConfirmDialog open title={labels[operation]} confirmText={labels[operation]} danger={operation === 'cancel' || operation === 'stop_waiting'}
      description={description[operation]} onOpenChange={open => { if (!open) close() }} onConfirm={submit}>
      <Stack gap="sm"><div>{name} · {workMeta(item, t)}</div>
        {operation === 'accept' && <div>{truncateText(report!.summary, 320)}</div>}
      </Stack>
    </ConfirmDialog>}
  </>
}
