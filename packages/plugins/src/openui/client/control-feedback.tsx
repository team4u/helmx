/**
 * Inline action feedback for builtin:openui controls: error text with a retry button.
 * Fast Refresh compliant (component + typed props only).
 */
import { useState } from 'react'
import { Button, ConfirmDialog, ErrorText, HelmxIcon } from '@helmx/ui'
import type { SpecRenderContext } from './primitive-context.ts'
import { cardCopy, cardTr } from './copy.ts'

export interface InlineActionErrorProps {
  message: string
  ctx: SpecRenderContext
  onRetry?: () => void
  pending?: boolean
  id?: string
}

export function InlineActionError({ message, ctx, onRetry, pending = false, id }: InlineActionErrorProps): React.ReactNode {
  return (
    <div className="openui-inline-error flex-row-xs items-start" id={id}>
      <HelmxIcon name="alert-triangle" size={12} className="openui-inline-error-icon shrink-0" />
      <ErrorText live className="flex-1 openui-inline-error-text">{message}</ErrorText>
      {onRetry !== undefined && (
        <Button variant="inline" size="xs" icon="refresh-cw" pending={pending} onClick={onRetry}>
          {cardCopy('actionFailedRetry', ctx.locale)}
        </Button>
      )}
    </div>
  )
}

/** Compact local diagnostic for an invalid control declaration (keeps sibling nodes alive). */
export function ControlDiagnostic({ message, title }: { message: string; title?: string }): React.ReactNode {
  return (
    <div className="callout callout-warn openui-control-diagnostic" role="status">
      <HelmxIcon name="alert-triangle" size={13} />
      <div>
        {title !== undefined && <strong>{title}</strong>}
        <span className="selectable">{message}</span>
      </div>
    </div>
  )
}

export const bindDiagnostic = (ctx: SpecRenderContext, reason: string): React.ReactNode =>
  <ControlDiagnostic title={cardCopy('bindInvalid', ctx.locale)} message={reason} />

export const readOnlyTitle = (ctx: SpecRenderContext): string => cardTr(ctx.locale, 'Read-only preview: actions are disabled.', '只读预览：已禁用动作提交。')

type Confirmation = { title: string; description?: string }

/** Keep the gesture and its prompt together. A changed selection must invalidate the original gesture. */
export function useActionConfirm<T = undefined>(ctx: SpecRenderContext, prompt?: Confirmation, valid?: (target: T) => boolean) {
  const [pending, setPending] = useState<{ run: () => void; confirm: Confirmation; target?: T }>()
  const close = () => setPending(undefined)
  const allowed = pending && !ctx.readOnly && (pending.target === undefined ? !!prompt : valid?.(pending.target))
  if (pending && !allowed) close()
  function gate(run: () => void, confirm = prompt, target?: T) {
    if (ctx.readOnly) return
    if (confirm) setPending({ run, confirm, target })
    else run()
  }
  const dialog = <ConfirmDialog open={!!allowed} danger title={pending?.confirm.title ?? cardCopy('confirmTitle', ctx.locale)}
    description={pending?.confirm.description} confirmText={cardCopy('confirmOk', ctx.locale)} cancelText={cardCopy('confirmCancel', ctx.locale)}
    onOpenChange={open => { if (!open) close() }} onCancel={close}
    onConfirm={() => { close(); if (allowed) pending.run() }} />
  return { gate, dialog }
}
