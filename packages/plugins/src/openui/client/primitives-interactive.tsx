/**
 * Form and interaction primitives for builtin:openui (Fast Refresh compliant).
 * Controls share one controller (bind / optimistic update + rollback / inline error + retry / read-only gating).
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Checkbox, Field, HelmxIcon, Input, Select, Stack, Switch,
} from '@helmx/ui'
import { CARD_COPY, cardCopy, cardFormat, cardTr } from './copy.ts'
import { formatSpecText, type ControlNode } from './primitive-context.ts'
import {
  readBool, readNum, readStr, resolveActionDescriptor,
} from './prop-resolver.ts'
import {
  bool, isComposingKey, str, tr,
  useRemoteSyncedState,
} from './primitive-context.ts'

import {
  parseNumericInput, resolveCheckboxSubmitMode,
  type NumericInputSpec,
} from './control-model.ts'
import { ActionConfirmation, ControlDiagnostic, InlineActionError, bindDiagnostic, readOnlyTitle } from './control-feedback.tsx'
import type { SpecRenderContext } from './primitive-context.ts'
import { useControlController } from './use-control-controller.ts'

interface PrimitiveProps { node: ControlNode; ctx: SpecRenderContext; resolved?: Record<string, unknown> }

const parseSpecOptions = (raw: unknown): Array<{ label: string; value: string }> =>
  Array.isArray(raw) ? (raw as Array<Record<string, unknown>>).map((o) => ({ label: str(o['label']), value: str(o['value']) })) : []

function useActionConfirm(ctx: SpecRenderContext, confirm: { title: string; description?: string } | undefined) {
  const [open, setOpen] = useState(false)
  const pendingConfirmRef = useRef<(() => void) | undefined>(undefined)
  const gate = (run: () => void): void => {
    if (confirm === undefined) { run(); return }
    pendingConfirmRef.current = run
    setOpen(true)
  }
  const dialog = confirm === undefined ? null : (
    <ActionConfirmation locale={ctx.locale} open={open} onOpenChange={setOpen} confirm={confirm}
      onConfirm={() => { setOpen(false); const run = pendingConfirmRef.current; pendingConfirmRef.current = undefined; run?.() }}
      onCancel={() => { pendingConfirmRef.current = undefined }}
    />
  )
  return { gate, dialog }
}

const NUMBER_MESSAGES = (ctx: SpecRenderContext) => ({
  required: cardCopy('numberRequired', ctx.locale),
  nan: cardCopy('numberNaN', ctx.locale),
  integer: cardCopy('numberInteger', ctx.locale),
  min: (min: number, unit: string) => cardFormat(cardCopy('numberMin', ctx.locale), { min, unit }),
  max: (max: number, unit: string) => cardFormat(cardCopy('numberMax', ctx.locale), { max, unit }),
  step: (step: number, unit: string) => cardFormat(cardCopy('numberStep', ctx.locale), { step, unit }),
})

export function TextInputImpl({ node, ctx, resolved }: PrimitiveProps): ReactNode {
  const p = resolved ?? node.props
  const label = readStr(p, 'label')
  const rawInputType = readStr(p, 'inputType')
  const inputType = rawInputType === 'number' ? 'number' : rawInputType === '' || rawInputType === 'text' ? 'text' : 'unsupported'
  const unsupportedType = inputType === 'unsupported' ? rawInputType : undefined
  const secret = readBool(p, 'secret')
  const locked = readBool(p, 'disabled') || readBool(p, 'readOnly')
  const numeric: NumericInputSpec | undefined = inputType === 'number'
    ? {
        min: readNum(p, 'min'), max: readNum(p, 'max'),
        step: readNum(p, 'step'), unit: readStr(p, 'unit'),
        integer: readBool(p, 'integer'),
      }
    : undefined
  const evaluatedValue = p['value']
  // Secret inputs never bind: the value stays local to this control and only flows into the action payload (#19).
  const bind = secret ? undefined : node.props['bind']
  const id = useId()
  const pendingKey = ctx.controlId ?? id
  const controller = useControlController<string | number>({
    ctx, bind, value: secret || evaluatedValue == null ? '' : str(evaluatedValue),
    areEqual: (a, b) => a === b, pendingKey, secret,
  })
  // Sync the draft against the *committed* value, not `shown`: `shown` swings optimistic→rolled-back, and syncing
  // to it would wipe the user's typing whenever an action fails. Only a real remote change (bind / SSE) resets it.
  const [draft, setDraft] = useRemoteSyncedState(String(controller.committed), (a, b) => a === b)
  const [localError, setLocalError] = useState<string | undefined>(undefined)
  const errorId = `${id}-err`
  const descriptor = resolveActionDescriptor(node.props, ctx.scope, { fallbackLabel: label, confirmFallbackTitle: cardCopy('confirmTitle', ctx.locale) })
  const { gate, dialog } = useActionConfirm(ctx, descriptor.confirm)
  const action = descriptor.action
  const unit = numeric?.unit
  const messages = NUMBER_MESSAGES(ctx)

  const submit = (): void => {
    if (controller.pending || controller.readOnly || locked) return
    if (secret && !draft) return
    let payload: string | number = draft
    if (numeric !== undefined) {
      const parsed = parseNumericInput(draft, numeric, messages)
      if (!parsed.ok) { setLocalError(parsed.message); return }
      payload = parsed.value
    }
    setLocalError(undefined)
    // Only the control can mark a submission secret. Errors never echo the payload.
    const secretScope: Record<string, unknown> = secret ? { $secret: true } : {}
    gate(() => controller.commit(payload, action, () => ({ ...ctx.scope, $value: payload, ...secretScope })))
  }

  const error = localError ?? controller.error
  const invalid = error !== undefined
  if (unsupportedType !== undefined) {
    return (
      <Field label={label || undefined}>
        <ControlDiagnostic
          title={cardCopy('unsupportedInputType', ctx.locale)}
          message={cardTr(ctx.locale, `TextInput inputType "${unsupportedType}" is not supported (expected text | number; declare a password with secret: true)`, `TextInput 的 inputType "${unsupportedType}" 不受支持（应为 text | number；密码请用 secret: true 声明）`)}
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
            onRetry={localError === undefined && !controller.readOnly && !locked ? submit : undefined}
          />
        ) : undefined}
        hint={controller.readOnly ? readOnlyTitle(ctx) : undefined}
      >
        <Stack direction="horizontal" gap="xs" align="center">
          <Input
            size="sm" className="flex-1" type={secret ? 'password' : inputType} value={draft}
            min={numeric?.min} max={numeric?.max} step={numeric?.step} inputMode={numeric !== undefined ? (numeric.integer ? 'numeric' : 'decimal') : undefined}
            placeholder={secret && draft !== '' ? cardCopy('secretValuePlaceholder', ctx.locale) : readStr(p, 'placeholder')}
            autoComplete="off" spellCheck={false} disabled={controller.readOnly || locked}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
            onChange={(e) => {
              const next = e.target.value
              setDraft(next)
              if (localError !== undefined) setLocalError(undefined)
              if (controller.error !== undefined) controller.clearError()
              if (action === undefined && controller.bindKey) {
                if (!numeric) ctx.setState?.(controller.bindKey, next)
                else {
                  const parsed = parseNumericInput(next, numeric, messages)
                  if (parsed.ok) ctx.setState?.(controller.bindKey, parsed.value)
                  else setLocalError(parsed.message)
                }
              }
            }}
            onKeyDown={(e) => {
              if (!isComposingKey(e) && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && action !== undefined && !controller.pending) {
                e.preventDefault(); submit()
              }
            }}
          />
          {action !== undefined && (
            <Button variant="secondary" size="sm" pending={controller.pending} disabled={controller.readOnly || controller.pending || locked}
              icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : undefined} onClick={submit}>
              {tr(ctx, controller.pending ? CARD_COPY.inputSubmitting : ctx.isSucceeded?.(pendingKey) === true ? CARD_COPY.inputSubmitted : CARD_COPY.inputSubmit)}
            </Button>
          )}
        </Stack>
        {controller.bindError !== undefined && bindDiagnostic(ctx, controller.bindError)}
      </Field>
      {dialog}
    </>
  )
}

function useChoice<T>(props: PrimitiveProps, value: T, areEqual = (a: T, b: T) => a === b, decodeBoundValue?: (raw: unknown) => T | undefined) {
  const { node, ctx } = props
  const p = props.resolved ?? node.props
  const label = readStr(p, 'label')
  const bind = node.props['bind']
  const id = useId()
  const controller = useControlController({ ctx, bind, value, areEqual, pendingKey: ctx.controlId ?? id, decodeBoundValue })
  const { action, confirm } = resolveActionDescriptor(node.props, ctx.scope, {
    fallbackLabel: label, confirmFallbackTitle: cardCopy('confirmTitle', ctx.locale),
  })
  const { gate, dialog } = useActionConfirm(ctx, confirm)
  const { shown, pending, readOnly, error, bindError } = controller
  const locked = readOnly || readBool(p, 'disabled')
  const onRetry = !action || locked ? undefined : () => gate(() => controller.retry(action))
  const commit = (next: T) => controller.commit(next, action, v => ({ ...ctx.scope, $value: v }))
  return {
    shown, action, label, pending, readOnly, dialog, gate, commit, disabled: locked || pending,
    hint: readOnly ? readOnlyTitle(ctx) : undefined,
    error: error !== undefined ? <InlineActionError ctx={ctx} message={error} onRetry={onRetry} pending={pending} /> : undefined,
    diagnostic: bindError !== undefined && bindDiagnostic(ctx, bindError),
  }
}

export function SelectImpl(props: PrimitiveProps): ReactNode {
  const p = props.resolved ?? props.node.props
  const choice = useChoice(props, formatSpecText(p['value']))
  return (
    <>
      <Field label={choice.label || undefined} hint={choice.hint} error={choice.error}>
        <Select
          size="sm" value={choice.shown} placeholder={readStr(p, 'placeholder') || undefined} options={parseSpecOptions(p['options'])}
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

export function SwitchImpl(props: PrimitiveProps): ReactNode {
  const p = props.resolved ?? props.node.props
  const choice = useChoice(props, bool(p['value']))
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

export function CheckboxGroupImpl(props: PrimitiveProps): ReactNode {
  const { ctx } = props
  const p = props.resolved ?? props.node.props
  const options = parseSpecOptions(p['options'])
  const evaluatedValue = p['value']
  const submitMode = resolveCheckboxSubmitMode(p['submitOn'])
  const initial = useMemo(() => checkboxValues(evaluatedValue)?.sort() ?? [], [evaluatedValue])
  const choice = useChoice(props, initial, sameSelection, checkboxValues)
  const { gate, action, pending, commit } = choice
  const disabled = choice.disabled || readBool(p, 'readOnly')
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
    if (pending || choice.readOnly || action === undefined) return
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
        {choice.diagnostic}
      </Field>
      {choice.dialog}
    </>
  )
}

export function ButtonImpl({ node, ctx, resolved }: PrimitiveProps): ReactNode {
  const p = resolved ?? node.props
  const id = useId()
  const pendingKey = ctx.controlId ?? id
  const pending = ctx.isPending(pendingKey)
  const readOnly = ctx.readOnly === true
  const desc = resolveActionDescriptor(node.props, ctx.scope, {
    fallbackLabel: tr(ctx, CARD_COPY.buttonFallback),
    confirmFallbackTitle: readStr(p, 'label') || cardCopy('confirmTitle', ctx.locale),
  })
  const { gate, dialog } = useActionConfirm(ctx, desc.confirm)
  const disabled = desc.action === undefined || readOnly || readBool(p, 'disabled') || pending
  const run = () => gate(() => ctx.runAction(desc.action, ctx.scope, pendingKey, 'inline'))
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
