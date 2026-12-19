/** Must match the `@container (max-width: 520px)` breakpoint in `timeline.css` and `tool-trace.css`. */
export const COMPACT_TIMELINE_MAX_PX = 520

export function isCompactTimelineContainer(el: HTMLElement | null): boolean {
  if (!el) return false
  const container = el.closest<HTMLElement>('.trace-process-group, .turn-touched-files-wrap') ?? el
  const width = container.clientWidth
  return width > 0 && width <= COMPACT_TIMELINE_MAX_PX
}
