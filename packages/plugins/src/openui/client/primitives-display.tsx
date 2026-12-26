/** Display primitives for builtin:openui (Fast Refresh compliant). */
import type { ReactNode } from 'react'
import {
  Badge, Callout as Notice, HelmxIcon, KvGrid, List, ListRow, Stack,
  type BadgeTone, type CalloutProps,
} from '@helmx/ui'
import { MarkdownText } from '@helmx/plugin-client'
import { formatSpecValue, isSpecValueFormat, readDecimals, toFiniteNumber } from './data-format.ts'
import { stepFallbackTitle } from './copy.ts'
import { isChartTone } from './chart-model.ts'
import { formatSpecText, records, str, type SpecRenderContext } from './primitive-context.ts'

import type { SpecImplProps } from './spec-primitives.tsx'

const CALLOUT_TONES: Readonly<Record<string, NonNullable<CalloutProps['tone']>>> = { info: 'info', warn: 'warn', err: 'err', ok: 'ok' }
const STEP_META: Record<string, { icon: string; tone: BadgeTone }> = {
  pending: { icon: 'circle', tone: 'neutral' },
  running: { icon: 'loader', tone: 'accent' },
  done: { icon: 'check', tone: 'ok' },
  failed: { icon: 'x', tone: 'err' },
}

function formatOptionalMetricValue(rawValue: unknown, container: Record<string, unknown>, ctx: SpecRenderContext): string {
  const { format, decimals, prefix, suffix } = container
  const style = isSpecValueFormat(format) ? format : undefined
  const digits = readDecimals(decimals)
  if (!style && digits === undefined && !str(prefix) && !str(suffix)) return formatSpecText(rawValue)
  return formatSpecValue(rawValue, { format: style, decimals: digits, prefix: str(prefix), suffix: str(suffix), locale: ctx.locale })
}

export function Markdown({ node: { props: p } }: SpecImplProps<'Markdown'>) {
  const rawText = p['text']
  // URLs can include live state. Even inert previews would fetch embedded media.
  const text = typeof rawText === 'string' ? rawText : formatSpecText(rawText)
  return <div className="openui-markdown msg-ai-body"><MarkdownText text={text} disableMedia /></div>
}

export function Metric({ ctx, node: { props: p } }: SpecImplProps<'Metric'>): ReactNode {
  const hint = str(p.hint)
  const toneClass = isChartTone(p.tone) ? `openui-metric-tone-${p.tone}` : ''
  const text = formatOptionalMetricValue(p['value'], p, ctx)
  return (
    <div className="openui-metric-card flex-col gap-1">
      <div className="openui-metric-label">{str(p.label)}</div>
      <div className={toneClass ? `openui-metric-value ${toneClass}` : 'openui-metric-value'}>{text}</div>
      {hint && <div className="openui-metric-label">{hint}</div>}
    </div>
  )
}

export function KeyValue({ ctx, node: { props: p } }: SpecImplProps<'KeyValue'>) {
  const items = records(p.items).map(item => ({ key: str(item.label), value: formatOptionalMetricValue(item.value, item, ctx) }))
  return <KvGrid items={items} />
}

export function Callout({ ctx, node: { props: p } }: SpecImplProps<'Callout'>) {
  const text = str(p.text)
  return (
    <Notice tone={typeof p.tone === 'string' && Object.hasOwn(CALLOUT_TONES, p.tone) ? CALLOUT_TONES[p.tone] : 'info'} title={str(p.title) || undefined}>
      {text && <div>{text}</div>}
      {ctx.renderChildren(p['children'])}
    </Notice>
  )
}

export function Steps({ ctx, node: { props: p } }: SpecImplProps<'Steps'>) {
  const items = records(p.items)
  return (
    <List density="compact">
      {items.map((item, i) => {
        const status = str(item.status, 'pending')
        const meta = STEP_META[Object.hasOwn(STEP_META, status) ? status : 'pending']!
        return (
          <ListRow
            key={i}
            leading={<Badge tone={meta.tone} icon={<HelmxIcon name={meta.icon} size={10} className={status === 'running' ? 'spin-slow' : undefined} />} />}
            title={str(item.title ?? item.label, stepFallbackTitle(i + 1, ctx.locale))}
            description={str(item.detail) || undefined}
            trailing={<span className="openui-metric-label tabular-nums">{i + 1}/{items.length}</span>}
          />
        )
      })}
    </List>
  )
}

export function BarList({ node: { props: p } }: SpecImplProps<'BarList'>) {
  const items = records(p.items).map(({ label, name, value, max }) => {
    const limit = toFiniteNumber(max)
    return { label: str(label ?? name), value: toFiniteNumber(value), max: limit !== null && limit > 0 ? limit : undefined }
  })
  const globalMax = Math.max(1, ...items.map(item => item.max ?? item.value ?? 0))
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
