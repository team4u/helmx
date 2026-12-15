/** Layout and display primitives (13 components) for builtin:json-render (Fast Refresh compliant). */
import { useState, type ReactNode } from 'react'
import {
  Badge, Callout, Card, HelmxIcon, KvGrid, List, ListRow, Stack,
  type BadgeTone, type CalloutProps,
} from '@helmx/ui'
import { MarkdownText } from '@helmx/plugin-client'
import { evaluateComputedValue } from './data-expr.ts'
import { formatSpecValue, isSpecValueFormat, toFiniteNumber } from './data-format.ts'
import { jsonRenderStepFallbackTitle } from './copy.ts'
import { formatSpecText, type NormalizedSpecNode } from './spec-normalize.ts'
import { asPlainObject, bool, evalIn, evalProp, ownProp, propStr, str, type SpecRenderContext } from './primitive-context.ts'

interface PrimitiveProps { node: NormalizedSpecNode; ctx: SpecRenderContext }

const TEXT_VARIANT_CLASS: Readonly<Record<string, string>> = { body: '', title: 'jr-text-title', muted: 'jr-text-muted', mono: 'jr-text-mono' }
const BADGE_TONES: Readonly<Record<string, BadgeTone>> = { neutral: 'neutral', accent: 'accent', ok: 'ok', warn: 'warn', err: 'err' }
const METRIC_TONE_CLASS: Readonly<Record<string, string>> = { ok: 'jr-metric-tone-ok', warn: 'jr-metric-tone-warn', err: 'jr-metric-tone-err', accent: 'jr-metric-tone-accent' }
const CALLOUT_TONES: Readonly<Record<string, NonNullable<CalloutProps['tone']>>> = { info: 'info', warn: 'warn', err: 'err', ok: 'ok' }
const STEP_META: Record<string, { icon: string; tone: BadgeTone }> = {
  pending: { icon: 'circle', tone: 'neutral' },
  running: { icon: 'loader', tone: 'accent' },
  done: { icon: 'check', tone: 'ok' },
  failed: { icon: 'x', tone: 'err' },
}

const densityClass = (node: NormalizedSpecNode, ctx: SpecRenderContext): string =>
  propStr(node, ctx, 'density') === 'compact' ? 'jr-density-compact' : ''

export function StackImpl({ node, ctx }: PrimitiveProps) {
  const gap = evalProp(node, ctx, 'gap')
  return (
    <Stack
      direction={propStr(node, ctx, 'direction', 'vertical') === 'horizontal' ? 'horizontal' : 'vertical'} gap="md"
      className={densityClass(node, ctx) || undefined}
      style={typeof gap === 'number' && Number.isFinite(gap) ? { gap } : undefined}
    >
      {ctx.renderChildren(node.children)}
    </Stack>
  )
}

const evalComputed = (raw: unknown, ctx: SpecRenderContext): unknown => evaluateComputedValue(raw, ctx.scope)
const propComputedStr = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string, fallback = ''): string =>
  str(evalComputed(node.props[key], ctx), fallback)

function formatOptionalMetricValue(rawValue: unknown, container: Record<string, unknown>, ctx: SpecRenderContext): string {
  const formatProp = evalComputed(container['format'], ctx)
  const decimals = evalComputed(container['decimals'], ctx)
  const prefix = str(evalComputed(container['prefix'], ctx))
  const suffix = str(evalComputed(container['suffix'], ctx))
  const format = isSpecValueFormat(formatProp) ? formatProp : undefined
  const decimalsNum = typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 6 ? decimals : undefined
  return format !== undefined || decimalsNum !== undefined || prefix !== '' || suffix !== ''
    ? formatSpecValue(rawValue, {
        ...(format !== undefined ? { format } : {}),
        ...(decimalsNum !== undefined ? { decimals: decimalsNum } : {}),
        ...(prefix !== '' ? { prefix } : {}),
        ...(suffix !== '' ? { suffix } : {}),
        locale: ctx.locale,
      })
    : formatSpecText(rawValue)
}

export function CardImpl({ node, ctx }: PrimitiveProps) {
  return (
    <Card className={densityClass(node, ctx) || undefined} title={propComputedStr(node, ctx, 'title') || undefined} subtitle={propComputedStr(node, ctx, 'subtitle') || undefined}>
      {ctx.renderChildren(node.children)}
    </Card>
  )
}

export function TextImpl({ node, ctx }: PrimitiveProps) {
  const variant = propStr(node, ctx, 'variant', 'body')
  const rawText = evalComputed(node.props['text'] ?? node.props['content'], ctx)
  const lineClamp = evalProp(node, ctx, 'lineClamp')
  const hasClamp = typeof lineClamp === 'number' && lineClamp > 0
  const className = [ownProp(TEXT_VARIANT_CLASS, variant) ?? '', hasClamp ? 'jr-text-clamp' : ''].filter(Boolean).join(' ')
  return (
    <div className={className || undefined} style={hasClamp ? { WebkitLineClamp: lineClamp } : undefined}>
      {typeof rawText === 'string' ? rawText : formatSpecText(rawText)}
    </div>
  )
}

export function BadgeImpl({ node, ctx }: PrimitiveProps) {
  const rawText = evalComputed(node.props['text'] ?? node.props['label'], ctx)
  return (
    <Badge tone={ownProp(BADGE_TONES, propStr(node, ctx, 'tone', 'neutral')) ?? 'neutral'} icon={propStr(node, ctx, 'icon') || undefined}>
      {formatSpecText(rawText)}
    </Badge>
  )
}

export function MarkdownImpl({ node, ctx }: PrimitiveProps) {
  const rawText = evalComputed(node.props['text'] ?? node.props['content'], ctx)
  return <div className="jr-markdown msg-ai-body"><MarkdownText text={typeof rawText === 'string' ? rawText : formatSpecText(rawText)} /></div>
}

export function MetricGridImpl({ node, ctx }: PrimitiveProps) {
  const cols = evalProp(node, ctx, 'cols')
  return (
    <div className="jr-metric-grid" style={typeof cols === 'number' && cols > 0 ? { gridTemplateColumns: `repeat(${Math.min(6, Math.floor(cols))}, minmax(0, 1fr))` } : undefined}>
      {ctx.renderChildren(node.children)}
    </div>
  )
}

/** @json-render `MetricCard`: value via the shared computed-value evaluator, formatting via the shared formatter. */
export function MetricCardImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const hint = propComputedStr(node, ctx, 'hint')
  const toneClass = ownProp(METRIC_TONE_CLASS, propStr(node, ctx, 'tone'))
  // Budget arithmetic ({op:'sub',args:[{$ref:...}]}) and aggregates must actually render, not merely validate.
  const rawValue = evalComputed(node.props['value'], ctx)
  const text = formatOptionalMetricValue(rawValue, node.props, ctx)
  return (
    <div className="jr-metric-card flex-col gap-1">
      <div className="jr-metric-label">{propComputedStr(node, ctx, 'label')}</div>
      <div className={toneClass ? `jr-metric-value ${toneClass}` : 'jr-metric-value'}>{text}</div>
      {hint && <div className="jr-metric-label">{hint}</div>}
    </div>
  )
}

const isKvBindingStr = (v: unknown): v is string =>
  typeof v === 'string' && (v.trim().startsWith('/$') || v.includes('{$'))

export function KeyValueListImpl({ node, ctx }: PrimitiveProps) {
  const rawItems = evalComputed(node.props['items'], ctx)
  const items: Array<{ key: string; value: string }> = []
  if (Array.isArray(rawItems)) {
    for (const entry of rawItems) {
      const item = asPlainObject(entry)
      if (!item) continue
      const labelEval = 'label' in item ? evalComputed(item['label'], ctx) : undefined
      const labelStr = typeof labelEval === 'string' && labelEval !== '' ? labelEval : typeof labelEval === 'number' || typeof labelEval === 'boolean' ? String(labelEval) : undefined
      const keyRaw = item['key']
      const keyStr = typeof keyRaw === 'string' ? keyRaw : ''
      if ('value' in item && item['value'] !== undefined) {
        const resolved = evalComputed(item['value'], ctx)
        items.push({ key: labelStr ?? keyStr, value: formatOptionalMetricValue(resolved, item, ctx) })
      } else if (isKvBindingStr(keyRaw)) {
        const resolved = evalComputed(keyRaw.trim(), ctx)
        items.push({ key: labelStr ?? keyRaw.trim(), value: formatOptionalMetricValue(resolved, item, ctx) })
      } else {
        const resolved = keyRaw === undefined ? item['value'] : keyRaw
        items.push({ key: labelStr ?? keyStr, value: formatOptionalMetricValue(resolved, item, ctx) })
      }
    }
  }
  return <KvGrid items={items} />
}

export function CalloutImpl({ node, ctx }: PrimitiveProps) {
  const text = propComputedStr(node, ctx, 'text')
  return (
    <Callout tone={ownProp(CALLOUT_TONES, propStr(node, ctx, 'tone', 'info')) ?? 'info'} title={propComputedStr(node, ctx, 'title') || undefined}>
      {text && <div>{text}</div>}
      {ctx.renderChildren(node.children)}
    </Callout>
  )
}

export function StepsImpl({ node, ctx }: PrimitiveProps) {
  const rawItems = evalComputed(node.props['items'] ?? node.props['steps'], ctx)
  const items = Array.isArray(rawItems)
    ? rawItems
        .map(asPlainObject)
        .filter((r): r is Record<string, unknown> => r !== null)
        .map((raw, i) => ({
          title: str(evalComputed(raw['title'] ?? raw['label'], ctx), jsonRenderStepFallbackTitle(i + 1, ctx.locale)),
          detail: str(evalComputed(raw['detail'], ctx)),
          status: str(evalComputed(raw['status'], ctx), 'pending'),
        }))
    : []
  return (
    <List density="compact">
      {items.map((item, i) => {
        const meta = ownProp(STEP_META, item.status) ?? STEP_META['pending']!
        return (
          <ListRow
            key={i}
            leading={<Badge tone={meta.tone} icon={<HelmxIcon name={meta.icon} size={10} className={item.status === 'running' ? 'spin-slow' : undefined} />} />}
            title={item.title}
            description={item.detail || undefined}
            trailing={<span className="jr-metric-label tabular-nums">{i + 1}/{items.length}</span>}
          />
        )
      })}
    </List>
  )
}

export function BarListImpl({ node, ctx }: PrimitiveProps) {
  const rawItems = evalComputed(node.props['items'], ctx)
  const items = Array.isArray(rawItems)
    ? rawItems
        .map(asPlainObject)
        .filter((r): r is Record<string, unknown> => r !== null)
        .map((raw) => {
          const v = toFiniteNumber(evalComputed(raw['value'], ctx))
          const m = raw['max'] !== undefined ? toFiniteNumber(evalComputed(raw['max'], ctx)) : null
          return {
            label: str(evalComputed(raw['label'] ?? raw['name'], ctx)),
            value: v,
            max: m !== null && m > 0 ? m : undefined,
          }
        })
    : []
  const positiveValues = items.map((it) => it.max ?? (it.value !== null && it.value > 0 ? it.value : 0))
  const globalMax = Math.max(1, ...positiveValues)
  return (
    <Stack gap="xs" className="jr-bar-list">
      {items.map((item, i) => {
        const ratio = item.value === null ? 0 : Math.max(0, Math.min(1, item.value / (item.max ?? globalMax)))
        return (
          <div key={i} className="flex-row-md">
            <span className="jr-bar-label shrink-0 truncate">{item.label}</span>
            <div className="jr-bar-track flex-1">
              <div className="jr-bar-fill" style={{ width: `${ratio * 100}%` }} />
            </div>
            <span className="jr-bar-value tabular-nums mono">{item.value === null ? '—' : item.value}</span>
          </div>
        )
      })}
    </Stack>
  )
}

export function AccordionImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const defaultOpenRaw = node.props['defaultOpen']
  const [open, setOpen] = useState(defaultOpenRaw === undefined ? true : bool(evalIn(defaultOpenRaw, ctx.scope)))
  const [visited, setVisited] = useState(open)
  const toggle = (): void => {
    setOpen((v) => {
      const next = !v
      if (next) setVisited(true)
      return next
    })
  }
  return (
    <Card className="jr-accordion">
      <button type="button" className="jr-accordion-trigger flex-row w-full" aria-expanded={open} onClick={toggle}>
        <HelmxIcon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
        {propStr(node, ctx, 'title')}
      </button>
      {visited && (
        <div className="jr-accordion-body" hidden={!open} inert={!open}>
          {ctx.renderChildren(node.children)}
        </div>
      )}
    </Card>
  )
}
