/**
 * Inline action feedback for builtin:json-render controls: error text with a retry button.
 * Fast Refresh compliant (component + typed props only).
 */
import { Button, ConfirmDialog, ErrorText, HelmxIcon } from '@helmx/ui'
import type { SpecRenderContext } from './primitive-context.ts'
import { jrCopy, jrTr } from './copy.ts'

export interface InlineActionErrorProps {
  message: string
  ctx: SpecRenderContext
  onRetry?: () => void
  pending?: boolean
  id?: string
}

export function InlineActionError({ message, ctx, onRetry, pending = false, id }: InlineActionErrorProps): React.ReactNode {
  return (
    <div className="jr-inline-error flex-row-xs items-start" id={id}>
      <HelmxIcon name="alert-triangle" size={12} className="jr-inline-error-icon shrink-0" />
      <ErrorText live className="flex-1 jr-inline-error-text">{message}</ErrorText>
      {onRetry !== undefined && (
        <Button variant="inline" size="xs" icon="refresh-cw" pending={pending} onClick={onRetry}>
          {jrCopy('actionFailedRetry', ctx.locale)}
        </Button>
      )}
    </div>
  )
}

/** Compact local diagnostic for an invalid control declaration (keeps sibling nodes alive). */
export function ControlDiagnostic({ message, title }: { message: string; title?: string }): React.ReactNode {
  return (
    <div className="callout callout-warn jr-control-diagnostic" role="status">
      <HelmxIcon name="alert-triangle" size={13} />
      <div>
        {title !== undefined && <strong>{title}</strong>}
        <span className="selectable">{message}</span>
      </div>
    </div>
  )
}

export const bindDiagnostic = (ctx: SpecRenderContext, reason: string): React.ReactNode =>
  <ControlDiagnostic title={jrCopy('bindInvalid', ctx.locale)} message={reason} />

export const readOnlyTitle = (ctx: SpecRenderContext): string => jrTr(ctx.locale, 'Read-only preview: actions are disabled.', '只读预览：已禁用动作提交。')

export function ActionConfirmation({ locale, open, confirm, onOpenChange, onConfirm, onCancel }: {
  locale: SpecRenderContext['locale']
  open: boolean
  confirm?: { title: string; description?: string }
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  onCancel?: () => void
}): React.ReactNode {
  return <ConfirmDialog
    open={open} onOpenChange={onOpenChange} title={confirm?.title ?? jrCopy('confirmTitle', locale)}
    description={confirm?.description} danger confirmText={jrCopy('confirmOk', locale)}
    cancelText={jrCopy('confirmCancel', locale)} onConfirm={onConfirm} onCancel={onCancel}
  />
}
