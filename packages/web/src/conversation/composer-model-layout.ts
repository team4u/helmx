/**
 * Pure layout & adaptive-truncation helpers for ComposerInputShell:
 * - Long-text detection (`isComposerLongDraft`) so compact/mobile toolbars
 *   automatically reveal the expand button while keeping short drafts uncluttered;
 * - Middle-ellipsis formatter (`formatMiddleEllipsisModelName`) preserving model
 *   suffixes/versions when narrow toolbars still overflow after hiding thinking level;
 * - Narrow-container ResizeObserver hook (`useNarrowComposerContainer`) for split panes;
 * - Adaptive model-trigger layout hook (`useAdaptiveModelTriggerLayout`) that yields
 *   `.composer-model-level` first and applies middle ellipsis only when needed.
 *
 * Exports only pure functions, constants, and hooks (Fast Refresh safe, SSR safe).
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

export const NARROW_COMPOSER_MAX_WIDTH = 500
export const COMPOSER_LONG_TEXT_CHARS = 120
export const COMPOSER_LONG_TEXT_LINES = 4

export function isComposerLongDraft(text: string, textareaEl?: HTMLTextAreaElement | null): boolean {
  if (text.length >= COMPOSER_LONG_TEXT_CHARS) return true
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines += 1
      if (lines >= COMPOSER_LONG_TEXT_LINES) return true
    }
  }
  if (textareaEl !== undefined && textareaEl !== null && textareaEl.clientHeight > 0) {
    if (textareaEl.scrollHeight > textareaEl.clientHeight + 2) return true
  }
  return false
}

/**
 * Truncate a model name in the middle (`head…tail`) so version/variant tails
 * (e.g. `-4-6`, `-flash`, `-mini`, `-preview`) stay recognizable on narrow bars.
 */
export function formatMiddleEllipsisModelName(name: string, maxChars: number): string {
  const chars = Array.from(name)
  if (chars.length === 0 || maxChars >= chars.length) return name
  if (maxChars <= 1) return chars[0] ?? ''
  if (maxChars === 2) return `${chars[0]}…`
  const visibleChars = maxChars - 1
  let tailLen = Math.max(1, Math.min(8, Math.round(visibleChars * 0.42)))
  if (visibleChars >= 5 && tailLen < 3) tailLen = 3
  if (tailLen >= visibleChars) tailLen = visibleChars - 1
  const headLen = visibleChars - tailLen
  return `${chars.slice(0, headLen).join('')}…${chars.slice(chars.length - tailLen).join('')}`
}

/**
 * Observe a composer container's laid-out inline width and report when it falls
 * within the narrow split threshold (`0 < width <= maxWidthPx`). Unmeasured (`0`)
 * containers in SSR or non-layout test environments return `false`.
 */
export function useNarrowComposerContainer(
  ref: RefObject<HTMLElement | null>,
  maxWidthPx = NARROW_COMPOSER_MAX_WIDTH,
): boolean {
  const [narrow, setNarrow] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const sync = (): void => {
      const width = el.clientWidth
      const next = width > 0 && width <= maxWidthPx
      setNarrow((prev) => (prev === next ? prev : next))
    }
    sync()
    if (typeof window !== 'undefined') window.addEventListener('resize', sync)
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (typeof window !== 'undefined') window.removeEventListener('resize', sync)
      }
    }
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => {
      ro.disconnect()
      if (typeof window !== 'undefined') window.removeEventListener('resize', sync)
    }
  }, [ref, maxWidthPx])

  return narrow
}

function writeLabelText(labelEl: HTMLElement, text: string): void {
  const first = labelEl.firstChild
  if (first !== null && first.nodeType === Node.TEXT_NODE && labelEl.childNodes.length === 1) {
    if (first.nodeValue !== text) first.nodeValue = text
    return
  }
  if (labelEl.textContent !== text) labelEl.textContent = text
}

function measureDirectChildrenWidth(containerEl: HTMLElement): number {
  let total = 0
  let count = 0
  for (let i = 0; i < containerEl.children.length; i++) {
    const child = containerEl.children[i]
    if (!(child instanceof HTMLElement)) continue
    const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(child)
      : null
    if (style !== null && style.display === 'none') continue
    const w = child.offsetWidth
    if (w > 0) {
      total += w
      count += 1
    }
  }
  const containerStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? window.getComputedStyle(containerEl)
    : null
  const gap = containerStyle !== null ? Number.parseFloat(containerStyle.columnGap || containerStyle.gap || '0') || 0 : 0
  return total + Math.max(0, count - 1) * gap
}

/**
 * Adaptively protect the model name inside `.composer-toolbar`:
 * 1. If `.composer-model-label` or `.composer-toolbar-left` overflows while
 *    `.composer-model-level` is visible, hide `.composer-model-level` first via
 *    `data-hide-model-level="true"` on `.composer-toolbar` (with hysteresis);
 * 2. If `.composer-model-label` still overflows after yielding thinking level,
 *    apply middle ellipsis keeping the model tail while preserving `title` and
 *    `aria-label` on `.composer-model-button`.
 */
export function useAdaptiveModelTriggerLayout(toolbarRef: RefObject<HTMLDivElement | null>): void {
  const fullLabelRef = useRef('')
  const writtenLabelRef = useRef('')
  const savedLevelWidthRef = useRef(48)
  const hideLevelRef = useRef(false)
  const reconcilingRef = useRef(false)

  useEffect(() => {
    const toolbarEl = toolbarRef.current
    if (toolbarEl === null || typeof document === 'undefined') return

    const reconcile = (): void => {
      if (reconcilingRef.current) return
      reconcilingRef.current = true
      try {
        const leftEl = toolbarEl.querySelector<HTMLElement>('.composer-toolbar-left')
        const labelEl = toolbarEl.querySelector<HTMLElement>('.composer-model-label')
        const levelEl = toolbarEl.querySelector<HTMLElement>('.composer-model-level')
        if (leftEl === null || labelEl === null) {
          if (hideLevelRef.current) {
            hideLevelRef.current = false
            toolbarEl.removeAttribute('data-hide-model-level')
          }
          fullLabelRef.current = ''
          writtenLabelRef.current = ''
          return
        }

        const currentText = labelEl.textContent ?? ''
        if (currentText !== writtenLabelRef.current) {
          fullLabelRef.current = currentText
        }
        const fullLabel = fullLabelRef.current
        if (fullLabel === '') {
          labelEl.removeAttribute('data-middle-truncated')
          return
        }

        // Unlaid-out environments (SSR / Happy-DOM without layout mocks) keep full text intact.
        if (labelEl.clientWidth === 0 && leftEl.clientWidth === 0) {
          return
        }

        // Restore full text first so measurements reflect the true untruncated requirement.
        writeLabelText(labelEl, fullLabel)
        writtenLabelRef.current = fullLabel

        if (levelEl !== null) {
          if (!hideLevelRef.current) {
            const levelWidth = levelEl.offsetWidth
            if (levelWidth > 0) savedLevelWidthRef.current = levelWidth + 6
            const overflowing =
              labelEl.scrollWidth > labelEl.clientWidth + 1 ||
              leftEl.scrollWidth > leftEl.clientWidth + 1
            if (overflowing) {
              hideLevelRef.current = true
              toolbarEl.setAttribute('data-hide-model-level', 'true')
            }
          } else {
            const labelFits = labelEl.scrollWidth <= labelEl.clientWidth + 1
            const leftFits = leftEl.scrollWidth <= leftEl.clientWidth + 1
            const spareSpace = leftEl.clientWidth - measureDirectChildrenWidth(leftEl)
            if (labelFits && leftFits && spareSpace >= savedLevelWidthRef.current + 8) {
              hideLevelRef.current = false
              toolbarEl.removeAttribute('data-hide-model-level')
              // Double-check after restoring level so we never settle in an overflowing state.
              if (
                labelEl.scrollWidth > labelEl.clientWidth + 1 ||
                leftEl.scrollWidth > leftEl.clientWidth + 1
              ) {
                hideLevelRef.current = true
                toolbarEl.setAttribute('data-hide-model-level', 'true')
              }
            }
          }
        } else if (hideLevelRef.current) {
          hideLevelRef.current = false
          toolbarEl.removeAttribute('data-hide-model-level')
        }

        // Step 2: if full model name still overflows, middle-truncate preserving the tail.
        const chars = Array.from(fullLabel)
        if (chars.length > 3 && labelEl.clientWidth > 0 && labelEl.scrollWidth > labelEl.clientWidth + 1) {
          let low = 2
          let high = chars.length - 1
          let best = formatMiddleEllipsisModelName(fullLabel, 2)
          while (low <= high) {
            const mid = (low + high) >> 1
            const candidate = formatMiddleEllipsisModelName(fullLabel, mid)
            writeLabelText(labelEl, candidate)
            if (labelEl.scrollWidth <= labelEl.clientWidth + 1) {
              best = candidate
              low = mid + 1
            } else {
              high = mid - 1
            }
          }
          writeLabelText(labelEl, best)
          writtenLabelRef.current = best
          labelEl.setAttribute('data-middle-truncated', 'true')
        } else {
          writeLabelText(labelEl, fullLabel)
          writtenLabelRef.current = fullLabel
          labelEl.removeAttribute('data-middle-truncated')
        }
      } finally {
        reconcilingRef.current = false
      }
    }

    let rafId: number | null = null
    const schedule = (): void => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (rafId !== null) return
        rafId = window.requestAnimationFrame(() => {
          rafId = null
          reconcile()
        })
      } else {
        reconcile()
      }
    }

    reconcile()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    ro?.observe(toolbarEl)
    const leftEl = toolbarEl.querySelector<HTMLElement>('.composer-toolbar-left')
    if (leftEl !== null) ro?.observe(leftEl)
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null
    if (leftEl !== null) {
      mo?.observe(leftEl, { childList: true, subtree: true, characterData: true })
    }
    if (typeof window !== 'undefined') window.addEventListener('resize', schedule)
    return () => {
      ro?.disconnect()
      mo?.disconnect()
      if (typeof window !== 'undefined') window.removeEventListener('resize', schedule)
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
    }
  }, [toolbarRef])
}
