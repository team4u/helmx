/**
 * Shared leaf UI primitives for `builtin:workflow` trace rows, execution cards, workbench panels, and run drawers.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Badge, Button, Callout, ConfirmDialog, IconButton, ModelBadge, StatusLight, useModelDisplay } from '@helmx/ui'
import type { WorkflowRunSummary } from '../../contracts-types.js'
import { MarkdownView, PluginSlot, usePluginContext } from '@helmx/plugin-client'
import { COPY, abortRunConfirmDesc, resumeInitiatedNotice, statusLabel } from './copy.js'
import { launchExistingWorkflowRun, useT } from './hooks.js'
import { executionLightStatus, type ExecutionModelSpec, type ExecutionStatus, type NodeStatusSnippet } from './models.js'

export interface StatusDotProps { status: ExecutionStatus; label?: string; ariaOnly?: boolean; size?: 'sm' | 'md'; className?: string }

export function StatusDot({ status, label, ariaOnly = false, size, className }: StatusDotProps): ReactNode {
  const { locale } = useT()
  const resolved = label ?? statusLabel(status, locale)
  return <StatusLight size={size} className={className} status={executionLightStatus(status)} {...(ariaOnly ? { 'aria-label': resolved } : { label: resolved })} />
}

export function ProgressBadge({ done, total, className }: { done: number; total: number; className?: string }): ReactNode {
  if (total <= 0) return null
  return <Badge tone="neutral" className={className ?? 'tabular-nums'}>{`${done}/${total}`}</Badge>
}

export function RunModelBadges({ specs, max }: { specs: ReadonlyArray<ExecutionModelSpec>; max?: number }): ReactNode {
  const displayModel = useModelDisplay()
  if (specs.length === 0) return null
  const visible = max !== undefined ? specs.slice(0, max) : specs
  const hidden = max !== undefined ? specs.slice(max) : []
  return (
    <>
      {visible.map((s) => <ModelBadge key={`${s.model}\0${s.thinkingLevel ?? ''}`} model={s.model} thinkingLevel={s.thinkingLevel} />)}
      {hidden.length > 0 ? (
        <Badge tone="neutral" className="tabular-nums" title={hidden.map((s) => [displayModel(s.model).title, s.thinkingLevel].filter(Boolean).join(' · ')).join('\n')}>
          {`+${hidden.length}`}
        </Badge>
      ) : null}
    </>
  )
}

export function ExternalExecutionSlot(props: { executionId: string; agentType?: string; label: string; nodeId?: string; status?: string; surface: 'card' | 'trace'; onNavigate?: () => void }): ReactNode {
  return (
    <PluginSlot
      name="external-execution-inspect"
      inline
      slotProps={{
        executionId: props.executionId, label: props.label, surface: props.surface, onNavigate: props.onNavigate,
        ...(props.agentType !== undefined ? { agentType: props.agentType } : {}),
        ...(props.nodeId !== undefined ? { nodeId: props.nodeId } : {}),
        ...(props.status !== undefined ? { status: props.status } : {}),
      }}
    />
  )
}

export function ExecutionSnippet({ snippet: { tag, text } }: { snippet: NodeStatusSnippet }) {
  return <span title={tag ? `${tag}: ${text}` : text}>
    {tag && <span className="wf-node-subline-tag">{`${tag}: `}</span>}<span>{text}</span>
  </span>
}

export function ResumeRunButton({ run, action, feedback }: {
  run: WorkflowRunSummary; action: Parameters<typeof launchExistingWorkflowRun>[0] & { pending: boolean; pendingKey?: string }
  feedback?: (message: string, tone: 'info' | 'err') => void
}) {
  const ctx = usePluginContext(), { locale, t } = useT()
  return <IconButton variant="secondary" size="xs" icon="rotate-cw" label={t(COPY.resume)} title={t(COPY.resume)}
    pending={action.pendingKey === `resume:${run.id}`} disabled={action.pending} onClick={() => launchExistingWorkflowRun(action, {
      run, kind: 'resume', onError: feedback && (message => feedback(message, 'err')),
      onSuccess: id => (feedback ?? ctx.notify)(resumeInitiatedNotice(id, locale), 'info'),
    })} />
}

export function AbortConfirmDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; onConfirm: () => void; targetName: string; kind: 'workflow' | 'subagent'; pending?: boolean }): ReactNode {
  const { locale, t } = useT()
  return (
    <ConfirmDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      onConfirm={() => { props.onOpenChange(false); props.onConfirm() }}
      title={t(props.kind === 'subagent' ? COPY.abortSubagentTitle : COPY.abortWorkflowTitle)}
      description={abortRunConfirmDesc(props.targetName, locale)}
      confirmText={t(props.kind === 'subagent' ? COPY.abortSubagentConfirm : COPY.abortWorkflowConfirm)}
      cancelText={t(COPY.cancel)}
      danger
      pending={props.pending}
    />
  )
}

export function AbortRunFooter(props: { resetKey: string | undefined; targetName: string; kind: 'workflow' | 'subagent'; pending?: boolean; disabled?: boolean; onAbort: () => void }): ReactNode {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  useEffect(() => { setOpen(false) }, [props.resetKey])
  return (
    <div className="wf-detail-danger-footer divider-t">
      <Button variant="danger" size="sm" icon="square" pending={props.pending} disabled={props.disabled} onClick={() => setOpen(true)}>{t(COPY.abort)}</Button>
      <AbortConfirmDialog open={open} onOpenChange={setOpen} onConfirm={props.onAbort} targetName={props.targetName} kind={props.kind} pending={props.pending} />
    </div>
  )
}

export function RetryableErrorCallout({ error, onRetry }: { error: string; onRetry?: () => void }): ReactNode {
  const { t } = useT()
  return (
    <Callout tone="err">
      <div>{error}</div>
      {onRetry ? <Button size="xs" onClick={onRetry}>{t(COPY.retry)}</Button> : null}
    </Callout>
  )
}

export function DetailBlock({ label, className, children }: { label?: string; className?: string; children: ReactNode }): ReactNode {
  return (
    <div className={className ? `wf-detail-block flex-col gap-1 ${className}` : 'wf-detail-block flex-col gap-1'}>
      {label ? <div className="trace-section-label">{label}</div> : null}
      {children}
    </div>
  )
}

export function MarkdownOrCode({ value, pretty, conversationId, markdownClassName, preClassName }: {
  value: unknown; pretty?: string; conversationId?: number; markdownClassName?: string; preClassName?: string
}): ReactNode {
  return typeof value === 'string'
    ? <MarkdownView text={value} conversationId={conversationId} className={markdownClassName ?? 'wf-result-markdown'} />
    : <pre className={preClassName ?? 'code-block-pre wf-pre'}><code>{pretty ?? JSON.stringify(value, null, 2)}</code></pre>
}
