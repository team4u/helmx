/** Form, interaction, tabs, and slot primitives (8 components) for builtin:json-render (Fast Refresh compliant). */
import { useId, useMemo, useState } from 'react'
import {
  Button, Callout, Checkbox, Field, HelmxIcon, Input, Select, Stack, Switch, Tabs, TabsList, TabsTrigger,
  type ButtonVariant,
} from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import { JR_COPY, jsonRenderTabFallbackTitle } from './copy.ts'
import { formatSpecText, normalizeSpec, type NormalizedSpecNode } from './spec-normalize.ts'
import {
  asPlainObject, bool, evalIn, evalProp, isComposingKey, ownProp, propStr, setsEqual, str, strictEquals, tr,
  useRemoteSyncedState, type SpecRenderContext,
} from './primitive-context.ts'

interface PrimitiveProps { node: NormalizedSpecNode; ctx: SpecRenderContext }

const BUTTON_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  primary: 'primary', secondary: 'secondary', danger: 'danger', ghost: 'ghost',
}

const parseSpecOptions = (raw: unknown): Array<{ label: string; value: string }> =>
  Array.isArray(raw) ? (raw as Array<Record<string, unknown>>).map((o) => ({ label: str(o['label']), value: str(o['value']) })) : []

export function TextInputImpl({ node, ctx }: PrimitiveProps) {
  const label = propStr(node, ctx, 'label')
  const secret = bool(evalProp(node, ctx, 'secret'))
  const evaluatedValue = evalProp(node, ctx, 'value')
  const [text, setText] = useRemoteSyncedState(typeof evaluatedValue === 'string' ? evaluatedValue : '', strictEquals)
  const pendingKey = useId()
  const pending = ctx.isPending(pendingKey)
  const succeeded = ctx.isSucceeded?.(pendingKey) === true
  const action = node.props['action']
  const submit = () => ctx.runAction(action, { ...ctx.scope, $value: text }, pendingKey)

  return (
    <Field label={label ? <>{label}{secret && <span className="jr-secret-tag">{tr(ctx, JR_COPY.secretTag)}</span>}</> : undefined}>
      <Stack direction="horizontal" gap="xs" align="center">
        <Input
          size="sm" className="flex-1" type={secret ? 'password' : 'text'} value={text}
          placeholder={propStr(node, ctx, 'placeholder')} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (!isComposingKey(e) && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && action !== undefined && !pending) {
              e.preventDefault(); submit()
            }
          }}
        />
        {action !== undefined && (
          <Button variant="secondary" size="sm" pending={pending} icon={succeeded ? 'check' : undefined} onClick={submit}>
            {tr(ctx, pending ? JR_COPY.inputSubmitting : succeeded ? JR_COPY.inputSubmitted : JR_COPY.inputSubmit)}
          </Button>
        )}
      </Stack>
    </Field>
  )
}

export function SelectImpl({ node, ctx }: PrimitiveProps) {
  const evaluatedValue = evalProp(node, ctx, 'value')
  const [selected, setSelected] = useRemoteSyncedState(typeof evaluatedValue === 'string' ? evaluatedValue : formatSpecText(evaluatedValue), strictEquals)
  const pendingKey = useId()
  return (
    <Field label={propStr(node, ctx, 'label') || undefined}>
      <Select
        size="sm" value={selected} options={parseSpecOptions(evalProp(node, ctx, 'options'))}
        onChange={(e) => {
          setSelected(e.target.value)
          if (node.props['action'] !== undefined) ctx.runAction(node.props['action'], { ...ctx.scope, $value: e.target.value }, pendingKey)
        }}
      />
    </Field>
  )
}

export function SwitchImpl({ node, ctx }: PrimitiveProps) {
  const label = propStr(node, ctx, 'label')
  const evaluated = evalProp(node, ctx, 'value')
  const checked = typeof evaluated === 'boolean' ? evaluated : bool(evaluated)
  const pendingKey = useId()
  const pending = ctx.isPending(pendingKey)
  return (
    <Switch
      checked={checked} disabled={pending || node.props['action'] === undefined}
      onChange={() => ctx.runAction(node.props['action'], { ...ctx.scope, $value: !checked }, pendingKey)}
      label={pending || label ? <Stack direction="horizontal" gap="xs" align="center" inline>{pending && <HelmxIcon name="loader" size={12} className="spin-slow" />}{label ? <span>{label}</span> : null}</Stack> : undefined}
      aria-label={label || 'Toggle'}
    />
  )
}

export function CheckboxGroupImpl({ node, ctx }: PrimitiveProps) {
  const options = parseSpecOptions(evalProp(node, ctx, 'options'))
  const evaluatedValue = evalProp(node, ctx, 'value')
  const remoteKey = Array.isArray(evaluatedValue) ? JSON.stringify([...new Set(evaluatedValue.map((v) => String(v)))].sort()) : '[]'
  const remote = useMemo(() => new Set<string>(JSON.parse(remoteKey) as string[]), [remoteKey])
  const [selected, setSelected] = useRemoteSyncedState(remote, setsEqual)
  const pendingKey = useId()
  const pending = ctx.isPending(pendingKey)
  return (
    <Field label={propStr(node, ctx, 'label') || undefined} htmlFor={false}>
      <Stack gap="xs">
        {options.map((o) => (
          <Checkbox
            key={o.value} checked={selected.has(o.value)} label={o.label}
            onChange={(checked) => {
              const next = new Set(selected)
              if (checked) next.add(o.value); else next.delete(o.value)
              setSelected(next)
              if (node.props['action'] !== undefined) ctx.runAction(node.props['action'], { ...ctx.scope, $value: Array.from(next) }, pendingKey)
            }}
          />
        ))}
      </Stack>
      {pending && <span className="flex-row-sm text-xs text-muted"><HelmxIcon name="loader" size={11} className="spin-slow" />{tr(ctx, JR_COPY.submittingHint)}</span>}
    </Field>
  )
}

export function ButtonImpl({ node, ctx }: PrimitiveProps) {
  const pendingKey = useId()
  const icon = propStr(node, ctx, 'icon')
  return (
    <Button
      variant={ownProp(BUTTON_VARIANTS, propStr(node, ctx, 'variant')) ?? 'secondary'}
      size="sm" pending={ctx.isPending(pendingKey)} disabled={node.props['action'] === undefined}
      icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : icon || undefined}
      onClick={() => ctx.runAction(node.props['action'], ctx.scope, pendingKey)}
    >
      {str(evalIn(node.props['label'] ?? node.props['text'], ctx.scope), tr(ctx, JR_COPY.buttonFallback))}
    </Button>
  )
}

export function ActionBarImpl({ node, ctx }: PrimitiveProps) {
  const actionsProp = node.props['actions']
  const rawActions = typeof actionsProp === 'string' ? evalIn<unknown>(actionsProp, ctx.scope) : actionsProp
  const actionBarId = useId()
  const actions = Array.isArray(rawActions) ? rawActions.map(asPlainObject).filter((a): a is Record<string, unknown> => a !== null) : []
  if (actions.length === 0) {
    return <Stack direction="horizontal" gap="xs" wrap align="center">{ctx.renderChildren(node.children)}</Stack>
  }
  return (
    <Stack direction="horizontal" gap="xs" wrap align="center">
      {actions.map((a, i) => {
        const key = `${actionBarId}-${i}`
        const icon = str(evalIn(a['icon'], ctx.scope))
        return (
          <Button
            key={i} size="sm"
            variant={ownProp(BUTTON_VARIANTS, str(evalIn(a['variant'], ctx.scope))) ?? 'secondary'}
            pending={ctx.isPending(key)} icon={ctx.isSucceeded?.(key) === true ? 'check' : icon || undefined}
            onClick={() => ctx.runAction(a['action'], ctx.scope, key)}
          >
            {str(evalIn(a['label'], ctx.scope), tr(ctx, JR_COPY.actionFallback))}
          </Button>
        )
      })}
    </Stack>
  )
}

function TabChildren({ childrenRaw, ctx }: { childrenRaw: unknown; ctx: SpecRenderContext }) {
  const normalized = useMemo(
    () => (Array.isArray(childrenRaw) ? normalizeSpec({ component: 'Stack', children: childrenRaw }, ctx.locale) : null),
    [childrenRaw, ctx.locale],
  )
  return normalized?.root ? <>{ctx.renderChildren(normalized.root.children)}</> : null
}

export function TabsImpl({ node, ctx }: PrimitiveProps) {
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
  const [activeId, setActiveId] = useState(tabs[0]?.id)
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]
  return (
    <Tabs value={active?.id} onValueChange={setActiveId} variant="underline" size="sm" className="flex-col">
      <TabsList scrollable>{tabs.map((t) => <TabsTrigger key={t.id} value={t.id}>{t.label}</TabsTrigger>)}</TabsList>
      {active && <div className="jr-tabs-panel"><TabChildren key={active.id} childrenRaw={active.childrenRaw} ctx={ctx} /></div>}
    </Tabs>
  )
}

export function SlotImpl({ node, ctx }: PrimitiveProps) {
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
}
