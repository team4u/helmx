/** Display primitives for builtin:openui (Fast Refresh compliant). */
import type { ReactNode } from 'react'
import {
  Badge, Callout, HelmxIcon, KvGrid, List, ListRow, Stack,
  type BadgeTone, type CalloutProps,
} from '@helmx/ui'
import { MarkdownText } from '@helmx/plugin-client'
import { formatSpecValue, isSpecValueFormat, toFiniteNumber } from './data-format.ts'
import { stepFallbackTitle } from './copy.ts'
import { formatSpecText } from './primitive-context.ts'
import { readEnum, readStr } from './prop-resolver.ts'
import { asPlainObject, ownProp, str, type SpecRenderContext } from './primitive-context.ts'

import type { SpecImplProps } from './spec-primitives.tsx'

const METRIC_TONE_CLASS: Readonly<Record<string, string>> = { ok: 'openui-metric-tone-ok', warn: 'openui-metric-tone-warn', err: 'openui-metric-tone-err', accent: 'openui-metric-tone-accent' }
const CALLOUT_TONES: Readonly<Record<string, NonNullable<CalloutProps['tone']>>> = { info: 'info', warn: 'warn', err: 'err', ok: 'ok' }
const STEP_META: Record<string, { icon: string; tone: BadgeTone }> = {
  pending: { icon: 'circle', tone: 'neutral' },
  running: { icon: 'loader', tone: 'accent' },
  done: { icon: 'check', tone: 'ok' },
  failed: { icon: 'x', tone: 'err' },
}

function formatOptionalMetricValue(rawValue: unknown, container: Record<string, unknown>, ctx: SpecRenderContext): string {
  const formatProp = container['format']
  const decimals = container['decimals']
  const prefix = str(container['prefix'])
  const suffix = str(container['suffix'])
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

export function MarkdownImpl({ resolved: p }: SpecImplProps) {
  const rawText = p['text']
  // URLs can include live state. Even inert previews would fetch embedded media.
  const text = typeof rawText === 'string' ? rawText : formatSpecText(rawText)
  return <div className="openui-markdown msg-ai-body"><MarkdownText text={text} disableMedia /></div>
}

export function MetricCardImpl({ node, ctx, resolved: p }: SpecImplProps): ReactNode {
  const hint = readStr(p, 'hint')
  const toneClass = readEnum(p, 'tone', METRIC_TONE_CLASS, '')
  const text = formatOptionalMetricValue(p['value'], node.props, ctx)
  return (
    <div className="openui-metric-card flex-col gap-1">
      <div className="openui-metric-label">{readStr(p, 'label')}</div>
      <div className={toneClass ? `openui-metric-value ${toneClass}` : 'openui-metric-value'}>{text}</div>
      {hint && <div className="openui-metric-label">{hint}</div>}
    </div>
  )
}

export function KeyValueListImpl({ ctx, resolved: p }: SpecImplProps) {
  const items = Array.isArray(p['items']) ? p['items'].flatMap((entry) => {
    const item = asPlainObject(entry)
    if (!item) return []
    return [{ key: str(item['label']), value: formatOptionalMetricValue(item['value'], item, ctx) }]
  }) : []
  return <KvGrid items={items} />
}

export function CalloutImpl({ node, ctx, resolved: p }: SpecImplProps) {
  const text = readStr(p, 'text')
  return (
    <Callout tone={readEnum(p, 'tone', CALLOUT_TONES, 'info')} title={readStr(p, 'title') || undefined}>
      {text && <div>{text}</div>}
      {ctx.renderChildren(node.props['children'])}
    </Callout>
  )
}

export function StepsImpl({ ctx, resolved: p }: SpecImplProps) {
  const rawItems = p['items']
  const items = Array.isArray(rawItems)
    ? rawItems
        .map(asPlainObject)
        .filter((r): r is Record<string, unknown> => r !== null)
        .map((raw, i) => ({
          title: str(raw['title'] ?? raw['label'], stepFallbackTitle(i + 1, ctx.locale)),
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
            trailing={<span className="openui-metric-label tabular-nums">{i + 1}/{items.length}</span>}
          />
        )
      })}
    </List>
  )
}

export function BarListImpl({ resolved: p }: SpecImplProps) {
  const rawItems = p['items']
  const items = Array.isArray(rawItems)
    ? rawItems
        .map(asPlainObject)
        .filter((r): r is Record<string, unknown> => r !== null)
        .map((raw) => {
          const v = toFiniteNumber(raw['value'])
          const m = raw['max'] !== undefined ? toFiniteNumber(raw['max']) : null
          return {
            label: str(raw['label'] ?? raw['name']),
            value: v,
            max: m !== null && m > 0 ? m : undefined,
          }
        })
    : []
  const positiveValues = items.map((it) => it.max ?? (it.value !== null && it.value > 0 ? it.value : 0))
  const globalMax = Math.max(1, ...positiveValues)
  return (
    <Stack gap="xs" className="openui-bar-list">
      {items.map((item, i) => {
        const ratio = item.value === null ? 0 : Math.max(0, Math.min(1, item.value / (item.max ?? globalMax)))
        return (
          <div key={i} className="flex-row-md">
            <span className="openui-bar-label shrink-0 truncate">{item.label}</span>
            <div className="openui-bar-track flex-1">
              <div className="openui-bar-fill" style={{ width: `${ratio * 100}%` }} />
            </div>
            <span className="openui-bar-value tabular-nums mono">{item.value === null ? '—' : item.value}</span>
          </div>
        )
      })}
    </Stack>
  )
}
