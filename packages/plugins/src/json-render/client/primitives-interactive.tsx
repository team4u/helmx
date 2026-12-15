/**
 * Form, interaction, tabs, and slot primitives for builtin:json-render (Fast Refresh compliant).
 * Controls share one controller (bind / optimistic update + rollback / inline error + retry / read-only gating).
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Callout, Checkbox, ConfirmDialog, Field, HelmxIcon, Input, Select, Stack, Switch, Tabs, TabsList, TabsTrigger,
  type ButtonVariant,
} from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import { JR_COPY, jrCopy, jrFormat, jrTr, jsonRenderTabFallbackTitle } from './copy.ts'
import { formatSpecText, normalizeSpec, type NormalizedSpecNode } from './spec-normalize.ts'
import {
  asPlainObject, bool, evalIn, evalProp, isComposingKey, ownProp, propStr, str, tr,
  useRemoteSyncedState,
} from './primitive-context.ts'

const setsEqualReadOnly = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((v) => b.has(v))
import {
  parseNumericInput, resolveCheckboxSubmitMode, resolveDangerConfirm,
  type NumericInputSpec,
} from './control-model.ts'
import { ControlDiagnostic, InlineActionError, bindDiagnostic, readOnlyTitle } from './control-feedback.tsx'
import type { SpecRenderContext } from './primitive-context.ts'
import { useControlController, useVisible } from './use-control-controller.ts'

interface PrimitiveProps { node: NormalizedSpecNode; ctx: SpecRenderContext }

const BUTTON_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  primary: 'primary', secondary: 'secondary', danger: 'danger', ghost: 'ghost', inline: 'inline',
}

const parseSpecOptions = (raw: unknown): Array<{ label: string; value: string }> =>
  Array.isArray(raw) ? (raw as Array<Record<string, unknown>>).map((o) => ({ label: str(o['label']), value: str(o['value']) })) : []

/** Wrap a component so a falsy `visible` hides it (and its whole subtree) without unmounting siblings. */
function withVisible<P extends PrimitiveProps>(Impl: (props: P) => ReactNode): (props: P) => ReactNode {
  function VisibleGate(props: P): ReactNode {
    const visible = useVisible(props.node, props.ctx)
    if (!visible) return null
    return Impl(props)
  }
  return VisibleGate
}

function useActionConfirm(ctx: SpecRenderContext, node: NormalizedSpecNode, fallbackTitle: string) {
  const confirm = resolveDangerConfirm({ variant: node.props['variant'], action: node.props['action'], label: propStr(node, ctx, 'label') }, fallbackTitle)
  const [open, setOpen] = useState(false)
  const pendingConfirmRef = useRef<(() => void) | undefined>(undefined)
  const gate = (run: () => void): void => {
    if (confirm === undefined) { run(); return }
    pendingConfirmRef.current = run
    setOpen(true)
  }
  const dialog = confirm === undefined ? null : (
    <ConfirmDialog
      open={open} onOpenChange={setOpen} title={confirm.title} description={confirm.description} danger
      confirmText={jrCopy('confirmOk', ctx.locale)} cancelText={jrCopy('confirmCancel', ctx.locale)}
      onConfirm={() => { setOpen(false); const run = pendingConfirmRef.current; pendingConfirmRef.current = undefined; run?.() }}
      onCancel={() => { pendingConfirmRef.current = undefined }}
    />
  )
  return { gate, dialog }
}

const NUMBER_MESSAGES = (ctx: SpecRenderContext) => ({
  required: jrCopy('numberRequired', ctx.locale),
  nan: jrCopy('numberNaN', ctx.locale),
  integer: jrCopy('numberInteger', ctx.locale),
  min: (min: number, unit: string) => jrFormat(jrCopy('numberMin', ctx.locale), { min, unit }),
  max: (max: number, unit: string) => jrFormat(jrCopy('numberMax', ctx.locale), { max, unit }),
  step: (step: number, unit: string) => jrFormat(jrCopy('numberStep', ctx.locale), { step, unit }),
})

export const TextInputImpl = withVisible(function TextInputImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const label = propStr(node, ctx, 'label')
  // The contract declares `type: 'text'|'number'|'password'`. In tree shorthand `type` doubles as the
  // component-name alias (stripped by the normalizer), so the same value may be written as `inputType`
  // (what the docs show). Accept both spellings; `password` is the secret style, and an unsupported value is
  // rejected with a local diagnostic instead of silently rendering as plain text (AGENTS §3).
  const rawInputType = propStr(node, ctx, 'type') || propStr(node, ctx, 'inputType')
  const inputType = rawInputType === 'number' ? 'number' : rawInputType === 'password' ? 'password' : rawInputType === '' || rawInputType === 'text' ? 'text' : 'unsupported'
  const unsupportedType = inputType === 'unsupported' ? rawInputType : undefined
  const secret = bool(evalProp(node, ctx, 'secret')) || inputType === 'password'
  const numeric: NumericInputSpec | undefined = inputType === 'number'
    ? {
        min: numOrUndef(evalProp(node, ctx, 'min')), max: numOrUndef(evalProp(node, ctx, 'max')),
        step: numOrUndef(evalProp(node, ctx, 'step')), unit: propStr(node, ctx, 'unit'),
        integer: bool(evalProp(node, ctx, 'integer')),
      }
    : undefined
  const evaluatedValue = evalProp(node, ctx, 'value')
  // Secret inputs never bind: the value stays local to this control and only flows into the action payload (#19).
  const bind = secret ? undefined : evalProp(node, ctx, 'bind')
  const pendingKey = useId()
  const controller = useControlController<string>({
    ctx, bind, value: typeof evaluatedValue === 'string' ? evaluatedValue : formatSpecText(evaluatedValue),
    areEqual: (a, b) => a === b, pendingKey, secret,
    formatError: (m) => m,
  })
  // Sync the draft against the *committed* value, not `shown`: `shown` swings optimistic→rolled-back, and syncing
  // to it would wipe the user's typing whenever an action fails. Only a real remote change (bind / SSE) resets it.
  const [draft, setDraft] = useRemoteSyncedState(controller.committed, (a, b) => a === b)
  const [localError, setLocalError] = useState<string | undefined>(undefined)
  const errorId = `${pendingKey}-err`
  const { gate, dialog } = useActionConfirm(ctx, node, jrCopy('confirmTitle', ctx.locale))
  const action = node.props['action']
  const unit = numeric?.unit
  const messages = NUMBER_MESSAGES(ctx)

  const submit = (): void => {
    if (controller.pending || controller.readOnly) return
    let payload: string | number = draft
    if (numeric !== undefined) {
      const parsed = parseNumericInput(draft, numeric, messages)
      if (!parsed.ok) { setLocalError(parsed.message); return }
      payload = parsed.value
    }
    setLocalError(undefined)
    // `$secret` is a runtime-owned scope flag (#70): the runtime then refuses non-`helmx:action` directives
    // for this value, keeps it out of notifications/state and never records it for retry.
    const secretScope: Record<string, unknown> = secret ? { $secret: true } : {}
    gate(() => controller.commit(draft, action, () => ({ ...ctx.scope, $value: payload, ...secretScope })))
  }

  const error = localError ?? controller.error
  const invalid = error !== undefined
  if (unsupportedType !== undefined) {
    return (
      <Field label={label || undefined}>
        <ControlDiagnostic
          title={jrCopy('unsupportedInputType', ctx.locale)}
          message={jrTr(ctx.locale, `TextInput type "${unsupportedType}" is not supported (expected text | number | password)`, `TextInput 的 type "${unsupportedType}" 不受支持（应为 text | number | password）`)}
        />
      </Field>
    )
  }
  return (
    <>
      <Field
        // Always label the control when a marker exists, so a masked input is never unexplained.
        label={label || secret || unit ? <>{label}{secret && <span className="jr-secret-tag">{tr(ctx, JR_COPY.secretTag)}</span>}{unit ? <span className="jr-unit-tag">{unit}</span> : null}</> : undefined}
        error={invalid ? (
          <InlineActionError
            id={errorId} message={error} ctx={ctx} pending={controller.pending}
            // A secret control re-submits its *current* draft explicitly (#87); nothing is replayed from a stored scope.
            onRetry={localError === undefined
              ? (secret ? () => controller.retryWith?.(draft, action, (v) => ({ ...ctx.scope, $value: v, $secret: true })) : controller.retry)
              : undefined}
          />
        ) : undefined}
        hint={controller.readOnly ? readOnlyTitle(ctx) : undefined}
      >
        <Stack direction="horizontal" gap="xs" align="center">
          <Input
            size="sm" className="flex-1" type={secret ? 'password' : inputType} value={draft}
            min={numeric?.min} max={numeric?.max} step={numeric?.step} inputMode={numeric !== undefined ? (numeric.integer ? 'numeric' : 'decimal') : undefined}
            placeholder={secret && draft !== '' ? jrCopy('secretValuePlaceholder', ctx.locale) : propStr(node, ctx, 'placeholder')}
            autoComplete="off" spellCheck={false} disabled={controller.readOnly || bool(evalProp(node, ctx, 'disabled')) || bool(evalProp(node, ctx, 'readOnly'))}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
            onChange={(e) => { setDraft(e.target.value); if (localError !== undefined) setLocalError(undefined); if (controller.error !== undefined) controller.clearError() }}
            onKeyDown={(e) => {
              if (!isComposingKey(e) && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && action !== undefined && !controller.pending) {
                e.preventDefault(); submit()
              }
            }}
          />
          {action !== undefined && (
            <Button variant="secondary" size="sm" pending={controller.pending} disabled={controller.readOnly}
              icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : undefined} onClick={submit}>
              {tr(ctx, controller.pending ? JR_COPY.inputSubmitting : ctx.isSucceeded?.(pendingKey) === true ? JR_COPY.inputSubmitted : JR_COPY.inputSubmit)}
            </Button>
          )}
        </Stack>
        {controller.bindError !== undefined && bindDiagnostic(ctx, controller.bindError)}
      </Field>
      {dialog}
    </>
  )
})

const numOrUndef = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export const SelectImpl = withVisible(function SelectImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const evaluatedValue = evalProp(node, ctx, 'value')
  const bind = evalProp(node, ctx, 'bind')
  const pendingKey = useId()
  const controller = useControlController<string>({
    ctx, bind, value: typeof evaluatedValue === 'string' ? evaluatedValue : formatSpecText(evaluatedValue),
    areEqual: (a, b) => a === b, pendingKey,
  })
  const { gate, dialog } = useActionConfirm(ctx, node, jrCopy('confirmTitle', ctx.locale))
  const action = node.props['action']
  const error = controller.error
  return (
    <>
      <Field label={propStr(node, ctx, 'label') || undefined} hint={controller.readOnly ? readOnlyTitle(ctx) : undefined}
        error={error !== undefined ? <InlineActionError ctx={ctx} message={error} onRetry={controller.retry} pending={controller.pending} /> : undefined}>
        <Select
          size="sm" value={controller.shown} options={parseSpecOptions(evalProp(node, ctx, 'options'))}
          disabled={controller.readOnly || controller.pending}
          onChange={(e) => {
            const next = e.target.value
            if (action === undefined) { controller.commit(next, undefined, (v) => ({ ...ctx.scope, $value: v })); return }
            gate(() => controller.commit(next, action, (v) => ({ ...ctx.scope, $value: v })))
          }}
        />
        {controller.bindError !== undefined && bindDiagnostic(ctx, controller.bindError)}
      </Field>
      {dialog}
    </>
  )
})

export const SwitchImpl = withVisible(function SwitchImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const label = propStr(node, ctx, 'label')
  const evaluated = evalProp(node, ctx, 'value')
  const bind = evalProp(node, ctx, 'bind')
  const pendingKey = useId()
  const controller = useControlController<boolean>({
    ctx, bind, value: typeof evaluated === 'boolean' ? evaluated : bool(evaluated),
    areEqual: (a, b) => a === b, pendingKey,
  })
  const { gate, dialog } = useActionConfirm(ctx, node, jrCopy('confirmTitle', ctx.locale))
  const action = node.props['action']
  return (
    <>
      <Switch
        checked={controller.shown}
        disabled={controller.readOnly || controller.pending || action === undefined}
        invalid={controller.error !== undefined}
        onChange={() => gate(() => controller.commit(!controller.shown, action, (v) => ({ ...ctx.scope, $value: v })))}
        label={controller.pending || label ? <Stack direction="horizontal" gap="xs" align="center" inline>
          {controller.pending && <HelmxIcon name="loader" size={12} className="spin-slow" />}
          {label ? <span>{label}</span> : null}
        </Stack> : undefined}
        aria-label={label || 'Toggle'}
        title={controller.readOnly ? readOnlyTitle(ctx) : undefined}
      />
      {controller.error !== undefined && <InlineActionError ctx={ctx} message={controller.error} onRetry={controller.retry} pending={controller.pending} />}
      {controller.bindError !== undefined && bindDiagnostic(ctx, controller.bindError)}
      {dialog}
    </>
  )
})

export const CheckboxGroupImpl = withVisible(function CheckboxGroupImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const options = parseSpecOptions(evalProp(node, ctx, 'options'))
  const evaluatedValue = evalProp(node, ctx, 'value')
  const bind = evalProp(node, ctx, 'bind')
  const submitMode = resolveCheckboxSubmitMode(node.props['submitOn'])
  // Memoize the committed set on a stable primitive key so the controller's `shown` keeps identity
  // across renders (a fresh Set per render would make the draft-sync effect loop forever).
  const remoteKey = Array.isArray(evaluatedValue) ? JSON.stringify([...new Set(evaluatedValue.map((v) => String(v)))].sort()) : '[]'
  const initial = useMemo<ReadonlySet<string>>(() => new Set<string>(JSON.parse(remoteKey) as string[]), [remoteKey])
  const pendingKey = useId()
  const controller = useControlController<ReadonlySet<string>>({
    ctx, bind, value: initial, areEqual: setsEqualReadOnly, pendingKey,
  })
  const [draft, setDraft] = useRemoteSyncedState<ReadonlySet<string>>(controller.shown, setsEqualReadOnly)
  const [applied, setApplied] = useState(false)
  const { gate, dialog } = useActionConfirm(ctx, node, jrCopy('confirmTitle', ctx.locale))
  const action = node.props['action']

  // Re-sync the draft only when the committed *value* changes (SSE refresh / rollback), keyed by content.
  const committedKey = JSON.stringify([...controller.committed].sort())
  useEffect(() => { setDraft(controller.committed) }, [committedKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!applied) return
    const timer = setTimeout(() => setApplied(false), 1_500)
    return () => clearTimeout(timer)
  }, [applied])

  const toggle = (value: string, checked: boolean): void => {
    const next = new Set(draft)
    if (checked) next.add(value); else next.delete(value)
    setDraft(next)
    if (submitMode === 'change' && action !== undefined) {
      gate(() => controller.commit(next, action, (v) => ({ ...ctx.scope, $value: Array.from(v) }), (v) => Array.from(v)))
    }
  }
  const apply = (): void => {
    if (controller.pending || controller.readOnly || action === undefined) return
    gate(() => {
      controller.commit(draft, action, (v) => ({ ...ctx.scope, $value: Array.from(v) }), (v) => Array.from(v))
      setApplied(true)
    })
  }

  return (
    <>
      <Field label={propStr(node, ctx, 'label') || undefined} htmlFor={false} hint={controller.readOnly ? readOnlyTitle(ctx) : undefined}
        error={controller.error !== undefined ? <InlineActionError ctx={ctx} message={controller.error} onRetry={controller.retry} pending={controller.pending} /> : undefined}>
        <Stack gap="xs">
          {options.map((o) => (
            <Checkbox
              key={o.value} checked={draft.has(o.value)} label={o.label} disabled={controller.readOnly}
              onChange={(checked) => toggle(o.value, checked)}
            />
          ))}
          {submitMode === 'deferred' && action !== undefined && (
            <Stack direction="horizontal" gap="xs" align="center">
              <Button variant="secondary" size="xs" pending={controller.pending} disabled={controller.readOnly}
                icon={applied ? 'check' : undefined} onClick={apply}>
                {applied ? jrCopy('checkboxApplied', ctx.locale) : jrCopy('checkboxApply', ctx.locale)}
              </Button>
              {controller.pending && <span className="flex-row-sm text-xs text-muted"><HelmxIcon name="loader" size={11} className="spin-slow" />{tr(ctx, JR_COPY.submittingHint)}</span>}
            </Stack>
          )}
        </Stack>
        {controller.bindError !== undefined && bindDiagnostic(ctx, controller.bindError)}
      </Field>
      {dialog}
    </>
  )
})

export const ButtonImpl = withVisible(function ButtonImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const pendingKey = useId()
  const icon = propStr(node, ctx, 'icon')
  const pending = ctx.isPending(pendingKey)
  const readOnly = ctx.readOnly === true
  const { gate, dialog } = useActionConfirm(ctx, node, propStr(node, ctx, 'label') || jrCopy('confirmTitle', ctx.locale))
  return (
    <>
      <Button
        variant={ownProp(BUTTON_VARIANTS, propStr(node, ctx, 'variant')) ?? 'secondary'}
        size="sm" pending={pending} disabled={node.props['action'] === undefined || readOnly}
        icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : icon || undefined}
        title={readOnly ? readOnlyTitle(ctx) : undefined}
        onClick={() => gate(() => ctx.runAction(node.props['action'], ctx.scope, pendingKey))}
      >
        {str(evalIn(node.props['label'] ?? node.props['text'], ctx.scope), tr(ctx, JR_COPY.buttonFallback))}
      </Button>
      {ctx.actionError?.(pendingKey) !== undefined && <InlineActionError ctx={ctx} message={ctx.actionError(pendingKey)!} onRetry={ctx.retryAction ? () => ctx.retryAction!(pendingKey) : undefined} pending={pending} />}
      {dialog}
    </>
  )
})

export const ActionBarImpl = withVisible(function ActionBarImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const actionsProp = node.props['actions']
  const rawActions = typeof actionsProp === 'string' ? evalIn<unknown>(actionsProp, ctx.scope) : actionsProp
  const actionBarId = useId()
  const readOnly = ctx.readOnly === true
  const [confirmIdx, setConfirmIdx] = useState<number | undefined>(undefined)
  const actions = Array.isArray(rawActions) ? rawActions.map(asPlainObject).filter((a): a is Record<string, unknown> => a !== null) : []
  if (actions.length === 0) {
    return <Stack direction="horizontal" gap="xs" wrap align="center">{ctx.renderChildren(node.children)}</Stack>
  }
  const confirmed = actions[confirmIdx ?? -1]
  const confirmCopy = confirmed !== undefined ? resolveDangerConfirm({ variant: confirmed['variant'], action: confirmed['action'], label: str(evalIn(confirmed['label'], ctx.scope)) }, jrCopy('confirmTitle', ctx.locale)) : undefined
  return (
    <>
      <Stack direction="horizontal" gap="xs" wrap align="center" className="jr-action-bar">
        {actions.map((a, i) => {
          const key = `${actionBarId}-${i}`
          const icon = str(evalIn(a['icon'], ctx.scope))
          const needsConfirm = resolveDangerConfirm({ variant: a['variant'], action: a['action'], label: str(evalIn(a['label'], ctx.scope)) }, '') !== undefined
          return (
            <Button
              key={i} size="sm"
              variant={ownProp(BUTTON_VARIANTS, str(evalIn(a['variant'], ctx.scope))) ?? 'secondary'}
              pending={ctx.isPending(key)} disabled={readOnly} icon={ctx.isSucceeded?.(key) === true ? 'check' : icon || undefined}
              title={readOnly ? readOnlyTitle(ctx) : undefined}
              onClick={() => {
                if (needsConfirm) { setConfirmIdx(i); return }
                ctx.runAction(a['action'], ctx.scope, key)
              }}
            >
              {str(evalIn(a['label'], ctx.scope), tr(ctx, JR_COPY.actionFallback))}
            </Button>
          )
        })}
      </Stack>
      <ConfirmDialog
        open={confirmIdx !== undefined} onOpenChange={(open) => { if (!open) setConfirmIdx(undefined) }}
        title={confirmCopy?.title ?? jrCopy('confirmTitle', ctx.locale)} description={confirmCopy?.description} danger
        confirmText={jrCopy('confirmOk', ctx.locale)} cancelText={jrCopy('confirmCancel', ctx.locale)}
        onConfirm={() => {
          const idx = confirmIdx
          setConfirmIdx(undefined)
          if (idx === undefined) return
          const a = actions[idx]
          if (a !== undefined) ctx.runAction(a['action'], ctx.scope, `${actionBarId}-${idx}`)
        }}
      />
    </>
  )
})

/**
 * Tab panel host: keeps *visited* subtrees mounted (hidden via `hidden`) so local drafts survive tab
 * switches while never mounting untouched tabs. Hidden panels are inert (`inert`) so they cannot fire
 * actions, and hook counts stay stable across tab changes (#19).
 */
function KeptTabPanel({ id, activeId, childrenRaw, ctx }: { id: string; activeId: string | undefined; childrenRaw: unknown; ctx: SpecRenderContext }): ReactNode {
  const normalized = useMemo(
    () => (Array.isArray(childrenRaw) ? normalizeSpec({ component: 'Stack', children: childrenRaw }, ctx.locale) : null),
    [childrenRaw, ctx.locale],
  )
  const active = id === activeId
  return (
    <div
      className="jr-tabs-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab`}
      hidden={!active} data-active={active ? 'true' : 'false'} inert={!active}
    >
      {normalized?.root ? <>{ctx.renderChildren(normalized.root.children)}</> : null}
    </div>
  )
}

export const TabsImpl = withVisible(function TabsImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const tabsProp = node.props['tabs']
  const rawTabs = typeof tabsProp === 'string' ? evalIn<unknown>(tabsProp, ctx.scope) : tabsProp
  const tabs = Array.isArray(rawTabs)
    ? rawTabs.flatMap((entry, i) => {
        const t = asPlainObject(entry)
        return t ? [{
          id: str(evalIn(t['id'], ctx.scope), `tab-${i}`),
          label: str(evalIn(t['label'] ?? t['title'], ctx.scope), jsonRenderTabFallbackTitle(i + 1, ctx.locale)),
          childrenRaw: t['children'],
        }] : []
      })
    : []
  const tabsKey = tabs.map((t) => t.id).join('\0')
  const [activeId, setActiveId] = useState<string | undefined>(tabs[0]?.id)
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set(tabs[0] ? [tabs[0].id] : []))
  // Reset to the first tab only when the tab set itself changes; otherwise keep the user's selection.
  useEffect(() => { setActiveId(tabs[0]?.id); setVisited(new Set(tabs[0] ? [tabs[0].id] : [])) }, [tabsKey])
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]
  const selectTab = (id: string): void => {
    setActiveId(id)
    setVisited((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
  }
  return (
    <Tabs value={active?.id ?? ''} onValueChange={selectTab} variant="underline" size="sm" className="flex-col">
      <TabsList scrollable>{tabs.map((t) => <TabsTrigger key={t.id} value={t.id} id={`${t.id}-tab`}>{t.label}</TabsTrigger>)}</TabsList>
      {tabs.filter((t) => visited.has(t.id)).map((t) => <KeptTabPanel key={t.id} id={t.id} activeId={active?.id} childrenRaw={t.childrenRaw} ctx={ctx} />)}
    </Tabs>
  )
})

export const SlotImpl = withVisible(function SlotImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const name = propStr(node, ctx, 'name')
  if (!name) return <Callout tone="warn"><span>{tr(ctx, JR_COPY.slotMissingName)}</span></Callout>
  if (ctx.pluginId === undefined) return <Callout tone="warn"><span>{tr(ctx, JR_COPY.slotNoHost)}</span></Callout>
  return (
    <PluginSlot
      name={name}
      mode={propStr(node, ctx, 'mode', 'list') === 'single' ? 'single' : 'list'}
      fallback={node.children.length > 0 ? <>{ctx.renderChildren(node.children)}</> : undefined}
      slotProps={{ ...(ctx.scope['$data'] as Record<string, unknown> | undefined) }}
      conversationId={ctx.conversationId}
      ownerPluginId={ctx.pluginId}
    />
  )
})
