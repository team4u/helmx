/**
 * Handoff confirmation dialog for `/handoff [@profile] <goal>` (builtin:plan).
 * Goal-driven drafts show the target profile (profile / node) and the resolved goal, let the user edit the suggested
 * title and opening message, and submit only on explicit confirmation; goal-less direct handoffs only show progress.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import {
  Badge, Button, Callout, Field, Input, LoadingState, MarkdownEditor, ModalDialog, Stack,
  isImeComposingEvent, resolveLocalizedText, type HelmxLocale, type LocalizedText,
} from '@helmx/ui'
import { PLAN_COPY, planHandoffSourceLabel } from './copy.ts'
import { PLAN_HANDOFF_TITLE_MAX_CHARS } from './types.ts'
import type { PlanHandoffController, PlanHandoffSession } from './use-plan-handoff.ts'

export interface PlanHandoffDialogProps {
  open: boolean
  session: PlanHandoffSession | null
  controller: Pick<PlanHandoffController, 'retry' | 'setTitle' | 'setText' | 'submit' | 'close'>
  locale: HelmxLocale
}

export function PlanHandoffDialog({ open, session, controller, locale }: PlanHandoffDialogProps): ReactNode {
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const titleFieldId = useId()
  const markdownFieldId = useId()
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const wasReadyRef = useRef(false)

  const draft = session?.draft
  const submitting = session?.status === 'submitting'
  // 目标驱动（含已有计划 + 新目标）必须经可编辑确认；无目标的计划 / 上下文交接直通，只展示进度。
  const goalDriven = draft !== undefined && (draft.kind === 'goal' || draft.goal !== '')
  const showForm = goalDriven && session !== null && session.status !== 'loading'
  const submittingDirect = submitting && draft !== undefined && !goalDriven
  // 目标环境已变化：只允许重新生成（拿到新锚点后再人工确认），不提供会重发旧锚点的确认按钮。
  const targetChanged = session?.status === 'error' && session.errorKind === 'target_changed'
  const formDisabled = submitting || targetChanged
  const inputError = session?.inputIssue === 'title' ? t(PLAN_COPY.handoffTitleInvalid) : session?.inputIssue === 'draft' ? t(PLAN_COPY.handoffDraftInvalid) : undefined

  useEffect(() => {
    const ready = session?.status === 'ready' && showForm
    const justReady = ready && !wasReadyRef.current
    wasReadyRef.current = ready
    if (justReady) titleInputRef.current?.focus({ preventScroll: true })
  }, [session?.status, showForm])

  // 编辑器内部先处理的快捷键（已 preventDefault）优先，不在外层重复动作。
  const onModEnter = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.defaultPrevented || event.key !== 'Enter' || isImeComposingEvent(event) || (!event.metaKey && !event.ctrlKey) || submitting || targetChanged) return
    event.preventDefault()
    controller.submit()
  }

  const title = draft ? `@${draft.profileId}` : ''
  return (
    <ModalDialog
      open={open} onClose={() => controller.close()} size="lg" className="plan-handoff-dialog"
      title={t(PLAN_COPY.handoffDialogTitle)}
      titleExtra={title !== '' ? <Badge tone="accent" mono className="nowrap">{title}</Badge> : undefined}
      description={draft ? planHandoffSourceLabel(draft.sourceConversationId, draft.sources.length, locale) : undefined}
      closeDisabled={submitting} closeLabel={t(PLAN_COPY.handoffCancel)}
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={() => controller.close()}>{t(PLAN_COPY.handoffCancel)}</Button>
          {showForm && targetChanged ? (
            <Button type="button" variant="primary" size="sm" icon="rotate-cw" onClick={() => controller.retry()}>{t(PLAN_COPY.handoffRegenerate)}</Button>
          ) : showForm ? (
            <Button type="button" variant="primary" size="sm" icon="arrow-right" pending={submitting} disabled={submitting} onClick={() => controller.submit()}>
              {t(PLAN_COPY.handoffConfirm)}
            </Button>
          ) : session?.status === 'error' ? (
            <Button type="button" variant="primary" size="sm" icon="rotate-cw" onClick={() => controller.retry()}>{t(PLAN_COPY.retry)}</Button>
          ) : null}
        </>
      }
    >
      {session?.status === 'loading' || submittingDirect ? (
        <LoadingState label={t(submittingDirect ? PLAN_COPY.handoffSubmitting : PLAN_COPY.handoffGenerating)} />
      ) : session?.status === 'error' && !showForm ? (
        <Callout tone="err" title={t(PLAN_COPY.handoffFailedTitle)}><span className="break-word">{session.error}</span></Callout>
      ) : showForm && draft && session ? (
        <Stack gap="md" className="plan-handoff-body" onKeyDown={onModEnter}>
          {session.error ? (
            <Callout tone={targetChanged ? 'warn' : 'err'} title={t(PLAN_COPY.handoffFailedTitle)}>
              <Stack gap="xs">
                <span className="break-word">{session.error}</span>
                {targetChanged ? <span>{t(PLAN_COPY.handoffTargetChangedHint)}</span> : null}
              </Stack>
            </Callout>
          ) : null}
          <Field label={t(PLAN_COPY.handoffTargetLabel)} htmlFor={false}>
            <Stack direction="horizontal" gap="xs" align="center" wrap>
              {draft.profileName ? <span>{draft.profileName}</span> : null}
              <Badge tone="accent" mono className="nowrap">{`@${draft.profileId}`}</Badge>
              {draft.nodeId !== 'local' ? <Badge tone="neutral" mono className="nowrap">{draft.nodeId}</Badge> : null}
            </Stack>
          </Field>
          {/* 已绑定的目标目录：同节点不同工作区时，用户需要看见将发送到哪里。 */}
          <Field label={t(PLAN_COPY.handoffCwdLabel)} htmlFor={false}>
            <span className="mono plan-handoff-cwd" title={draft.cwd}>{draft.cwd}</span>
          </Field>
          {draft.goal !== '' ? (
            <Field label={t(PLAN_COPY.handoffGoalLabel)} htmlFor={false}>
              <div className="plan-handoff-goal selectable">{draft.goal}</div>
            </Field>
          ) : null}
          <Field label={t(PLAN_COPY.handoffTitleLabel)} required htmlFor={titleFieldId} error={inputError && session.inputIssue === 'title' ? inputError : undefined}>
            <Input
              ref={titleInputRef} id={titleFieldId} value={session.title} maxLength={PLAN_HANDOFF_TITLE_MAX_CHARS} disabled={formDisabled}
              invalid={session.inputIssue === 'title'} onChange={(e) => controller.setTitle(e.target.value)}
            />
          </Field>
          <Field
            label={t(PLAN_COPY.handoffDraftLabel)} required htmlFor={markdownFieldId} hint={t(PLAN_COPY.handoffDraftHint)}
            error={inputError && session.inputIssue === 'draft' ? inputError : undefined}
          >
            <MarkdownEditor
              id={markdownFieldId} variant="field" promptSafe className="plan-handoff-editor" aria-label={t(PLAN_COPY.handoffDraftLabel)}
              value={session.text} disabled={formDisabled} minRows={8} maxHeight="min(360px, 45dvh)" onChange={controller.setText}
            />
          </Field>
        </Stack>
      ) : null}
    </ModalDialog>
  )
}
