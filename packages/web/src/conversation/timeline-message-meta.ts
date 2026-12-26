/** Pure footer policy for timeline messages: which turns keep a resident model tag, and which targets count as message chrome. */
import type { ModelDisplayResolver } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { formatDurationMs, formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import {
  assistantModelBoundaryLabel,
  assistantModelFullLabel,
  assistantModelShortLabel,
  sameAssistantModelIdentity,
  type AssistantModelBoundaryInfo,
} from './timeline-model-identity.js'
import type { AssistantTurn, TimelineItem } from './timeline-model.js'

/** Only the first known model needs a footer tag. A change between two known models gets a separator. */
export function timelineModelLabels(items: readonly TimelineItem[], display?: ModelDisplayResolver) {
  const tags = new Set<string>()
  const boundaries = new Map<string, AssistantModelBoundaryInfo>()
  let first = true
  let previous: AssistantTurn['model']
  for (const item of items) {
    if (item.kind === 'divider') {
      first = true
      previous = undefined
    }
    if (item.kind !== 'assistant') continue
    const { model } = item
    if (model && first) {
      tags.add(item.key)
      first = false
    } else if (previous && model && !sameAssistantModelIdentity(previous, model)) {
      boundaries.set(item.key, { model, label: assistantModelBoundaryLabel(model, previous, display) })
    }
    previous = model
  }
  return { tags, boundaries }
}

/** Long-press / context menu only starts on explicitly marked message chrome; prose, cards and controls keep native behaviour. */
export function isMessageMenuSurfaceTarget(target: EventTarget | null, container: HTMLElement | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  const surface = target.closest('[data-msg-menu-surface]')
  if (surface === null || (container !== null && !container.contains(surface))) return false
  return target.closest('button, a, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="menuitem"]') === null
}

/** `useContextMenuTrigger` adapter: anything that is not message chrome passes through to the native context menu. */
export const ignoreNonMessageMenuSurfaceTarget = (target: EventTarget | null, currentTarget: HTMLElement | null): boolean => !isMessageMenuSurfaceTarget(target, currentTarget)

export function turnMetadata(turn: AssistantTurn, t: WebMessageTranslator, displayModel: ModelDisplayResolver) {
  const timeMs = turn.settledAt ?? turn.startedAt
  const displayTime = formatMessageTime(timeMs)
  const durationText = turn.durationMs && turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ''
  const fullTimestamp = formatFullTimestamp(timeMs)
  const modelFull = turn.model ? assistantModelFullLabel(turn.model, t, displayModel) : ''
  const modelShort = turn.model ? assistantModelShortLabel(turn.model, displayModel) : ''
  const metaPopoverItems: Array<{ key: string; value: string }> = []
  if (modelShort !== '') metaPopoverItems.push({ key: t('common.model'), value: modelFull })
  if (fullTimestamp) metaPopoverItems.push({ key: t('conv.turn.metaCompletedAt'), value: fullTimestamp })
  if (durationText) metaPopoverItems.push({ key: t('conv.turn.metaDuration'), value: durationText })
  // Keep the tooltip and the metadata popover in the same order, including parallel tool time.
  const breakdown: string[] = []
  const addTime = (key: string, value: string, hint: string) => {
    metaPopoverItems.push({ key, value })
    breakdown.push(hint)
  }
  const { modelDurationMs, retryDurationMs, toolWallDurationMs, toolDurationMs } = turn
  const toolMs = toolWallDurationMs ?? toolDurationMs
  const showBreakdown = (toolMs ?? 0) > 0 || (retryDurationMs ?? 0) > 0 || (turn.durationMs !== undefined && turn.durationMs !== modelDurationMs)
  for (const [ms, key, hint] of [
    [showBreakdown ? modelDurationMs : undefined, 'conv.turn.metaModelTime', 'conv.turn.modelDuration'],
    [retryDurationMs, 'conv.turn.metaRetryTime', 'conv.turn.retryDuration'],
  ] as const) {
    if (!ms || ms <= 0) continue
    const duration = formatDurationMs(ms)
    addTime(t(key), duration, t(hint, { duration }))
  }
  if (toolMs && toolMs > 0) {
    const duration = formatDurationMs(toolMs)
    if (toolWallDurationMs === undefined) addTime(t('conv.turn.metaToolsTime'), duration, t('conv.turn.toolsDuration', { duration }))
    else if ((toolDurationMs ?? 0) > toolMs) {
      const times = { wall: duration, cumulative: formatDurationMs(toolDurationMs) }
      addTime(t('conv.turn.metaToolsWallTime'), t('conv.turn.metaToolsWallValueWithCumulative', times), t('conv.turn.toolsWallWithCumulative', times))
    } else addTime(t('conv.turn.metaToolsWallTime'), duration, t('conv.turn.toolsWallDuration', { duration }))
  }
  const baseTooltip = fullTimestamp && durationText ? t('conv.turn.completedAtTook', { time: fullTimestamp, duration: durationText }) : fullTimestamp ? t('conv.turn.completedAt', { time: fullTimestamp }) : durationText ? t('conv.turn.took', { duration: durationText }) : ''
  const tooltipText = [baseTooltip, breakdown.join(' · ')].filter(Boolean).join('\n')

  return { displayTime, durationText, modelFull, modelShort, metaPopoverItems, tooltipText }
}
