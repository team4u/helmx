/** Pure footer policy for timeline messages: which turns keep a resident model tag, and which targets count as message chrome. */
import type { TimelineItem } from './timeline-model.js'

/**
 * Turns that keep a resident model tag: the first turn with a known model since the start or the last divider.
 * Later switches are already announced by `AssistantModelBoundary`, and same-model turns would only repeat it;
 * the full model of every turn stays available in the footer meta popover.
 */
export function selectModelTagTurnKeys(items: ReadonlyArray<TimelineItem>): ReadonlySet<string> {
  const out = new Set<string>()
  let seenKnownModel = false
  for (const item of items) {
    if (item.kind === 'divider') { seenKnownModel = false; continue }
    if (item.kind !== 'assistant' || item.model === undefined) continue
    if (!seenKnownModel) out.add(item.key)
    seenKnownModel = true
  }
  return out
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
