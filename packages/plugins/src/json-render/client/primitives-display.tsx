/** Layout and display primitives (13 components) for builtin:json-render (Fast Refresh compliant). */
import { useId, useState, type ReactNode } from 'react'
import {
  Badge, Button, Callout, Card, HelmxIcon, KvGrid, List, ListRow, Stack,
  type BadgeTone, type ButtonVariant, type CalloutProps,
} from '@helmx/ui'
import { MarkdownText } from '@helmx/plugin-client'
import { evaluateSpecValue, type EvalScope } from './evaluator.ts'
import { evaluateComputedValue } from './data-expr.ts'
import { formatSpecValue, isSpecValueFormat } from './data-format.ts'
import { JR_COPY, jsonRenderStepFallbackTitle } from './copy.ts'
import { formatSpecText, resolveKeyValueItems, type NormalizedSpecNode } from './spec-normalize.ts'
import { asPlainObject, bool, evalIn, evalProp, ownProp, propStr, str, tr, type SpecRenderContext } from './primitive-context.ts'

interface PrimitiveProps { node: NormalizedSpecNode; ctx: SpecRenderContext }

const ROW_ACTION_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  primary: 'primary', secondary: 'secondary', danger: 'danger', err: 'danger', accent: 'primary', ghost: 'ghost',
}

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

export function CardImpl({ node, ctx }: PrimitiveProps) {
  return (
    <Card className={densityClass(node, ctx) || undefined} title={propStr(node, ctx, 'title') || undefined} subtitle={propStr(node, ctx, 'subtitle') || undefined}>
      {ctx.renderChildren(node.children)}
    </Card>
  )
}

export function TextImpl({ node, ctx }: PrimitiveProps) {
  const variant = propStr(node, ctx, 'variant', 'body')
  const rawText = evalIn<unknown>(node.props['text'] ?? node.props['content'], ctx.scope)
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
  const rawText = evalIn<unknown>(node.props['text'] ?? node.props['label'], ctx.scope)
  return (
    <Badge tone={ownProp(BADGE_TONES, propStr(node, ctx, 'tone', 'neutral')) ?? 'neutral'} icon={propStr(node, ctx, 'icon') || undefined}>
      {formatSpecText(rawText)}
    </Badge>
  )
}

export function MarkdownImpl({ node, ctx }: PrimitiveProps) {
  const rawText = evalIn<unknown>(node.props['text'] ?? node.props['content'], ctx.scope)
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
  const hint = propStr(node, ctx, 'hint')
  const toneClass = ownProp(METRIC_TONE_CLASS, propStr(node, ctx, 'tone'))
  // Budget arithmetic ({op:'sub',args:[{$ref:...}]}) and aggregates must actually render, not merely validate.
  const rawValue = evaluateComputedValue(node.props['value'], ctx.scope)
  const formatProp = evalProp(node, ctx, 'format')
  const decimals = evalProp(node, ctx, 'decimals')
  const prefix = propStr(node, ctx, 'prefix')
  const suffix = propStr(node, ctx, 'suffix')
  const format = isSpecValueFormat(formatProp) ? formatProp : undefined
  const decimalsNum = typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 6 ? decimals : undefined
  const text = format !== undefined || decimalsNum !== undefined || prefix !== '' || suffix !== ''
    ? formatSpecValue(rawValue, {
        ...(format !== undefined ? { format } : {}),
        ...(decimalsNum !== undefined ? { decimals: decimalsNum } : {}),
        ...(prefix !== '' ? { prefix } : {}),
        ...(suffix !== '' ? { suffix } : {}),
        locale: ctx.locale,
      })
    : formatSpecText(rawValue)
  return (
    <div className="jr-metric-card flex-col gap-1">
      <div className="jr-metric-label">{propStr(node, ctx, 'label')}</div>
      <div className={toneClass ? `jr-metric-value ${toneClass}` : 'jr-metric-value'}>{text}</div>
      {hint && <div className="jr-metric-label">{hint}</div>}
    </div>
  )
}

export function KeyValueListImpl({ node, ctx }: PrimitiveProps) {
  const items = resolveKeyValueItems(node.props['items'], (expr) => evaluateSpecValue(expr, ctx.scope))
  return <KvGrid items={items.map((item) => ({ key: item.label, value: item.value }))} />
}

export function CalloutImpl({ node, ctx }: PrimitiveProps) {
  const text = propStr(node, ctx, 'text')
  return (
    <Callout tone={ownProp(CALLOUT_TONES, propStr(node, ctx, 'tone', 'info')) ?? 'info'} title={propStr(node, ctx, 'title') || undefined}>
      {text && <div>{text}</div>}
      {ctx.renderChildren(node.children)}
    </Callout>
  )
}

export function StepsImpl({ node, ctx }: PrimitiveProps) {
  const rawItems = evalIn<unknown>(node.props['items'] ?? node.props['steps'], ctx.scope)
  const items = Array.isArray(rawItems)
    ? (rawItems as Array<Record<string, unknown>>).map((raw, i) => ({
        title: str(raw['title'] ?? raw['label'], jsonRenderStepFallbackTitle(i + 1, ctx.locale)),
        detail: str(raw['detail']),
        status: str(raw['status'], 'pending'),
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
  const rawItems = evalProp(node, ctx, 'items')
  const items = Array.isArray(rawItems)
    ? (rawItems as Array<Record<string, unknown>>).map((raw) => ({
        label: str(raw['label'] ?? raw['name']),
        value: Number(raw['value'] ?? 0),
        max: raw['max'] !== undefined ? Number(raw['max']) : undefined,
      }))
    : []
  const globalMax = Math.max(1, ...items.map((it) => it.max ?? it.value))
  return (
    <Stack gap="xs" className="jr-bar-list">
      {items.map((item, i) => (
        <div key={i} className="flex-row-md">
          <span className="jr-bar-label shrink-0 truncate">{item.label}</span>
          <div className="jr-bar-track flex-1">
            <div className="jr-bar-fill" style={{ width: `${Math.max(0, Math.min(1, item.value / globalMax)) * 100}%` }} />
          </div>
          <span className="jr-bar-value tabular-nums mono">{item.value}</span>
        </div>
      ))}
    </Stack>
  )
}

export function TableImpl({ node, ctx }: PrimitiveProps) {
  const tableId = useId()
  const rawCols = evalProp(node, ctx, 'columns')
  const columns = Array.isArray(rawCols) ? (rawCols as Array<Record<string, unknown>>).map((c) => ({ key: str(c['key']), label: str(c['label'] ?? c['key']) })) : []
  const rawRows = evalProp(node, ctx, 'rows')
  const rows = Array.isArray(rawRows) ? rawRows.map(asPlainObject).filter((r): r is Record<string, unknown> => r !== null) : []
  const rawRowActions = node.props['rowActions']
  const rowActions = Array.isArray(rawRowActions) ? rawRowActions.map(asPlainObject).filter((ra): ra is Record<string, unknown> => ra !== null) : []
  const empty = propStr(node, ctx, 'empty')

  const columnKeys = columns.length > 0 ? columns.map((c) => c.key) : rows[0] ? Object.keys(rows[0]) : []
  const headerLabels = columns.length > 0 ? columns.map((c) => c.label) : columnKeys
  const colSpan = Math.max(1, columnKeys.length + (rowActions.length > 0 ? 1 : 0))

  return (
    <div className="helmx-table-wrap">
      <table className="helmx-table jr-table jr-table-selectable">
        {headerLabels.length > 0 && (
          <thead>
            <tr>
              {headerLabels.map((label, i) => <th key={i}>{label}</th>)}
              {rowActions.length > 0 && <th className="jr-table-actions-col">{tr(ctx, JR_COPY.tableActions)}</th>}
            </tr>
          </thead>
        )}
        <tbody>
          {rows.length === 0 && (
            <tr><td colSpan={colSpan} className="jr-table-empty">{empty || tr(ctx, JR_COPY.tableEmpty)}</td></tr>
          )}
          {rows.map((row, i) => {
            const rowScope: EvalScope = { ...ctx.scope, $row: row }
            return (
              <tr key={i}>
                {columnKeys.map((key, j) => <td key={j}>{formatSpecText(ownProp(row, key))}</td>)}
                {rowActions.length > 0 && (
                  <td className="jr-table-actions-cell">
                    <Stack direction="horizontal" gap="sm" justify="end">
                      {rowActions.map((ra, k) => {
                        const key = `${tableId}-row-${i}-${k}`
                        return (
                          <Button
                            key={k} size="xs"
                            variant={ownProp(ROW_ACTION_VARIANTS, str(evalIn(ra['tone'], rowScope))) ?? 'secondary'}
                            pending={ctx.isPending(key)} disabled={ctx.readOnly === true} icon={ctx.isSucceeded?.(key) === true ? 'check' : undefined}
                            onClick={() => ctx.runAction(ra['action'], rowScope, key)}
                          >
                            {str(evalIn(ra['label'], rowScope), tr(ctx, JR_COPY.actionFallback))}
                          </Button>
                        )
                      })}
                    </Stack>
                  </td>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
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
