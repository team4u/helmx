/**
 * Form and interaction primitives for builtin:openui (Fast Refresh compliant).
 * Controls share one controller (bind / optimistic update + rollback / inline error + retry / read-only gating).
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Checkbox, Field, HelmxIcon, Input, Select, Stack, Switch,
} from '@helmx/ui'
import { CARD_COPY, cardCopy, cardFormat, cardTr } from './copy.ts'
import {
  formatSpecText, isComposingKey, isSafeStateKey, str, tr, useRemoteSyncedState, type SpecRenderContext,
} from './primitive-context.ts'
import { actionButton, parseNumericInput, resolveCheckboxSubmitMode } from './control-model.ts'
import { ActionConfirmation, ControlDiagnostic, InlineActionError, bindDiagnostic, readOnlyTitle } from './control-feedback.tsx'
import type { SpecImplProps } from './spec-primitives.tsx'

function useActionConfirm(ctx: SpecRenderContext, confirm: { title: string; description?: string } | undefined) {
  const [open, setOpen] = useState(false)
  const pending = useRef<() => void>(undefined)
  function gate(run: () => void) {
    if (!confirm) return run()
    pending.current = run
    setOpen(true)
  }
  function finish(accepted: boolean) {
    const run = pending.current
    pending.current = undefined
    setOpen(false)
    if (accepted) run?.()
  }
  const dialog = confirm && (
    <ActionConfirmation locale={ctx.locale} open={open} confirm={confirm}
      onOpenChange={setOpen} onCancel={() => finish(false)} onConfirm={() => finish(true)} />
  )
  return { gate, dialog }
}

// controlProps already read the bound value and validated its key. Only an unbound
// choice needs a local optimistic value. A secret stays in the input draft alone.
function useControl<T>({ node: { props }, ctx }: SpecImplProps, value: T, secret = false, equal = (a: T, b: T) => a === b) {
  const id = useId()
  const key = ctx.controlId ?? id
  const { action, confirm } = props
  const rawBind = secret ? undefined : props.bind
  const bind = isSafeStateKey(rawBind) ? rawBind : undefined
  const [rejected, setRejected] = useState(false)
  const attempt = useRef<{ next: T; scope: Record<string, unknown> }>(undefined)
  const pending = ctx.isPending(key)
  const locked = ctx.readOnly === true || props.disabled === true
  const clearError = () => ctx.clearActionError?.(key)
  const { gate, dialog } = useActionConfirm(ctx, confirm ? {
    title: cardCopy('confirmTitle', ctx.locale), description: typeof confirm === 'string' ? confirm : undefined,
  } : undefined)

  function commit(next: T, scope: Record<string, unknown> = { ...ctx.scope, $value: next, ...(secret ? { $secret: true } : {}) }) {
    if (ctx.readOnly) return ctx.notify?.(cardCopy('previewReadonly', ctx.locale), 'info')
    if (pending) return
    const rollback = bind === undefined ? undefined : ctx.beginEdit?.(bind, next)
    if (bind !== undefined && !rollback) return setRejected(true)
    setRejected(false)
    clearError()
    if (action === undefined) return
    if (!secret) attempt.current = { next, scope }
    ctx.runAction(action, scope, key, 'inline', rollback || undefined)
  }

  const bindIssue = rawBind != null && !bind
    ? typeof rawBind === 'string' ? `bind "${rawBind}" is not a safe state key` : 'bind must be a string'
    : rejected ? `bind "${bind ?? ''}" was rejected by the runtime` : undefined
  const last = attempt.current
  const message = ctx.actionError?.(key)
  const retry = !action || locked ? undefined : () => gate(() => {
    if (last) commit(last.next, last.scope)
  })
  return {
    key, id, action, bind, pending, clearError, message, dialog, gate, commit,
    shown: pending && !bind && last && !equal(last.next, value) ? last.next : value,
    disabled: locked || pending,
    label: str(props.label),
    hint: ctx.readOnly ? readOnlyTitle(ctx) : undefined,
    error: message !== undefined ? <InlineActionError ctx={ctx} message={message} onRetry={retry} pending={pending} /> : undefined,
    diagnostic: bindIssue && bindDiagnostic(ctx, bindIssue),
  }
}

const NUMBER_MESSAGES = (ctx: SpecRenderContext) => ({
  required: cardCopy('numberRequired', ctx.locale),
  nan: cardCopy('numberNaN', ctx.locale),
  integer: cardCopy('numberInteger', ctx.locale),
  min: (min: number, unit: string) => cardFormat(cardCopy('numberMin', ctx.locale), { min, unit }),
  max: (max: number, unit: string) => cardFormat(cardCopy('numberMax', ctx.locale), { max, unit }),
  step: (step: number, unit: string) => cardFormat(cardCopy('numberStep', ctx.locale), { step, unit }),
})

export function TextInputImpl(props: SpecImplProps<'TextInput'>): ReactNode {
  const { node: { props: p }, ctx } = props
  const inputType = str(p.inputType) || 'text'
  const secret = p.secret === true
  const locked = p.disabled === true || p.readOnly === true
  // Partial streamed props may still be incomplete before the final schema check.
  const numeric = inputType === 'number' ? {
    min: Number.isFinite(p.min) ? p.min : undefined,
    max: Number.isFinite(p.max) ? p.max : undefined,
    step: Number.isFinite(p.step) ? p.step : undefined,
    integer: p.integer === true,
    unit: str(p.unit),
  } : undefined
  const value = secret ? '' : p.bind && p.value !== undefined ? String(p.value) : str(p.value)
  const controller = useControl<string | number>(props, value, secret)
  const { id, key: pendingKey, label, action, gate, dialog } = controller
  // Sync only from committed values. An optimistic update must not wipe a draft on failure.
  const [draft, setDraft] = useRemoteSyncedState(value, Object.is)
  const [localError, setLocalError] = useState<string>()
  const errorId = `${id}-err`
  const unit = numeric?.unit
  function parse(raw: string) {
    const result = numeric ? parseNumericInput(raw, numeric, NUMBER_MESSAGES(ctx)) : { ok: true as const, value: raw }
    setLocalError(result.ok ? undefined : result.message)
    return result.ok ? result.value : undefined
  }

  const submit = (): void => {
    if (controller.disabled || locked || (secret && !draft)) return
    const payload = parse(draft)
    if (payload !== undefined) gate(() => controller.commit(payload))
  }

  const error = localError ?? controller.message
  const invalid = error !== undefined
  if (inputType !== 'number' && inputType !== 'text') {
    return (
      <Field label={label || undefined}>
        <ControlDiagnostic
          title={cardCopy('unsupportedInputType', ctx.locale)}
          message={cardTr(ctx.locale, `TextInput inputType "${inputType}" is not supported (expected text | number; declare a password with secret: true)`, `TextInput 的 inputType "${inputType}" 不受支持（应为 text | number；密码请用 secret: true 声明）`)}
        />
      </Field>
    )
  }
  return (
    <>
      <Field
        // Always label the control when a marker exists, so a masked input is never unexplained.
        label={label || secret || unit ? <>{label}{secret && <span className="openui-secret-tag">{tr(ctx, CARD_COPY.secretTag)}</span>}{unit ? <span className="openui-unit-tag">{unit}</span> : null}</> : undefined}
        error={invalid ? (
          <InlineActionError
            id={errorId} message={error} ctx={ctx} pending={controller.pending}
            onRetry={localError === undefined && !ctx.readOnly && !locked ? submit : undefined}
          />
        ) : undefined}
        hint={ctx.readOnly ? readOnlyTitle(ctx) : undefined}
      >
        <Stack direction="horizontal" gap="xs" align="center">
          <Input
            size="sm" className="flex-1" type={secret ? 'password' : inputType} value={draft}
            min={numeric?.min} max={numeric?.max} step={numeric?.step} inputMode={numeric !== undefined ? (numeric.integer ? 'numeric' : 'decimal') : undefined}
            placeholder={secret && draft !== '' ? cardCopy('secretValuePlaceholder', ctx.locale) : str(p.placeholder)}
            autoComplete="off" spellCheck={false} disabled={ctx.readOnly || locked}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
            onChange={(e) => {
              const next = e.target.value
              setDraft(next)
              if (controller.message !== undefined) controller.clearError()
              if (action === undefined && controller.bind) {
                const payload = parse(next)
                if (payload !== undefined) ctx.setState?.(controller.bind, payload)
              } else if (localError !== undefined) setLocalError(undefined)
            }}
            onKeyDown={(e) => {
              if (!isComposingKey(e) && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && action !== undefined && !controller.pending) {
                e.preventDefault(); submit()
              }
            }}
          />
          {action !== undefined && (
            <Button variant="secondary" size="sm" pending={controller.pending} disabled={ctx.readOnly || controller.pending || locked}
              icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : undefined} onClick={submit}>
              {tr(ctx, controller.pending ? CARD_COPY.inputSubmitting : ctx.isSucceeded?.(pendingKey) === true ? CARD_COPY.inputSubmitted : CARD_COPY.inputSubmit)}
            </Button>
          )}
        </Stack>
        {controller.diagnostic}
      </Field>
      {dialog}
    </>
  )
}

const parseSpecOptions = (raw: unknown) => Array.isArray(raw)
  ? raw.map(option => ({ label: str(option.label), value: str(option.value) })) : []

export function SelectImpl(props: SpecImplProps<'Select'>): ReactNode {
  const p = props.node.props
  const choice = useControl(props, formatSpecText(p['value']))
  return (
    <>
      <Field label={choice.label || undefined} hint={choice.hint} error={choice.error}>
        <Select
          size="sm" value={choice.shown} placeholder={str(p.placeholder) || undefined} options={parseSpecOptions(p['options'])}
          disabled={choice.disabled}
          onChange={(e) => {
            const next = e.target.value
            if (choice.action === undefined) choice.commit(next)
            else choice.gate(() => choice.commit(next))
          }}
        />
        {choice.diagnostic}
      </Field>
      {choice.dialog}
    </>
  )
}

export function SwitchImpl(props: SpecImplProps<'Switch'>): ReactNode {
  const p = props.node.props
  const choice = useControl(props, p.value === true)
  const { label, pending } = choice
  return (
    <>
      <Switch
        checked={choice.shown}
        disabled={choice.disabled || (choice.action === undefined && props.node.props['bind'] === undefined)}
        invalid={choice.error !== undefined}
        onChange={() => choice.gate(() => choice.commit(!choice.shown))}
        label={pending || label ? <Stack direction="horizontal" gap="xs" align="center" inline>
          {pending && <HelmxIcon name="loader" size={12} className="spin-slow" />}
          {label ? <span>{label}</span> : null}
        </Stack> : undefined}
        aria-label={label || 'Toggle'}
        title={choice.hint}
      />
      {choice.error}
      {choice.diagnostic}
      {choice.dialog}
    </>
  )
}

const checkboxValues = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) ? [...new Set(raw.map(String))] : undefined
const sameSelection = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value) => b.includes(value))

export function CheckboxGroupImpl(props: SpecImplProps<'CheckboxGroup'>): ReactNode {
  const { ctx } = props
  const p = props.node.props
  const options = parseSpecOptions(p['options'])
  const submitMode = resolveCheckboxSubmitMode(p['submitOn'])
  const initial = useMemo(() => {
    const values = checkboxValues(p.value) ?? []
    return p.bind ? values : values.sort()
  }, [p.value, p.bind])
  const choice = useControl(props, initial, false, sameSelection)
  const unsupported = choice.bind && p.value !== undefined && !Array.isArray(p.value)
  const { gate, action, pending, commit } = choice
  const disabled = choice.disabled || p.readOnly === true
  const [draft, setDraft] = useRemoteSyncedState(choice.shown, sameSelection)
  const [applied, setApplied] = useState(false)

  useEffect(() => {
    if (!applied) return
    const timer = setTimeout(() => setApplied(false), 1_500)
    return () => clearTimeout(timer)
  }, [applied])

  const toggle = (value: string, checked: boolean): void => {
    const next = checked ? (draft.includes(value) ? draft : [...draft, value]) : draft.filter((item) => item !== value)
    setDraft(next)
    if (submitMode === 'change' || action === undefined) {
      gate(() => commit(next))
    }
  }
  const apply = (): void => {
    if (pending || ctx.readOnly || action === undefined) return
    gate(() => {
      commit(draft)
      setApplied(true)
    })
  }

  return (
    <>
      <Field label={choice.label || undefined} htmlFor={false} hint={choice.hint} error={choice.error}>
        <Stack gap="xs">
          {options.map((o) => (
            <Checkbox
              key={o.value} checked={draft.includes(o.value)} label={o.label} disabled={disabled}
              onChange={(checked) => toggle(o.value, checked)}
            />
          ))}
          {submitMode === 'deferred' && action !== undefined && (
            <Stack direction="horizontal" gap="xs" align="center">
              <Button variant="secondary" size="xs" pending={pending} disabled={disabled}
                icon={applied ? 'check' : undefined} onClick={apply}>
                {applied ? cardCopy('checkboxApplied', ctx.locale) : cardCopy('checkboxApply', ctx.locale)}
              </Button>
              {pending && <span className="flex-row-sm text-xs text-muted"><HelmxIcon name="loader" size={11} className="spin-slow" />{tr(ctx, CARD_COPY.submittingHint)}</span>}
            </Stack>
          )}
        </Stack>
        {unsupported ? bindDiagnostic(ctx, `bind "${choice.bind}" does not hold a supported value`) : choice.diagnostic}
      </Field>
      {choice.dialog}
    </>
  )
}

export function ButtonImpl({ node: { props: p }, ctx }: SpecImplProps<'Button'>): ReactNode {
  const id = useId()
  const pendingKey = ctx.controlId ?? id
  const pending = ctx.isPending(pendingKey)
  const readOnly = ctx.readOnly === true
  const desc = actionButton(p, ctx.scope, tr(ctx, CARD_COPY.buttonFallback), str(p.label) || cardCopy('confirmTitle', ctx.locale))
  const { gate, dialog } = useActionConfirm(ctx, desc.confirm)
  const disabled = p.action === undefined || readOnly || p.disabled === true || pending
  const run = () => gate(() => ctx.runAction(p.action, ctx.scope, pendingKey, 'inline'))
  return (
    <>
      <Button
        variant={desc.variant}
        size="sm" pending={pending} disabled={disabled}
        icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : desc.icon}
        title={readOnly ? readOnlyTitle(ctx) : undefined}
        onClick={run}
      >
        {desc.label}
      </Button>
      {ctx.actionError?.(pendingKey) !== undefined && <InlineActionError ctx={ctx} message={ctx.actionError(pendingKey)!} onRetry={disabled ? undefined : run} pending={pending} />}
      {dialog}
    </>
  )
}
