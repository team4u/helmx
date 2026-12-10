import { useCallback, useEffect, useRef, useState } from 'react'
import { isImeComposingEvent } from './primitive-helpers.js'

export interface UseListKeyboardNavKeyEvent {
  key: string
  keyCode?: number
  isComposing?: boolean
  defaultPrevented?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
  preventDefault(): void
}

export interface UseListKeyboardNavOptions {
  /** Total item count in the list. */
  count: number
  /** Starting/reset index when entering or disabling navigation (default -1). */
  initialIndex?: number
  /** Whether ArrowDown/ArrowUp wrap at list boundaries (default true). */
  loop?: boolean
  /** Controlled highlighted index. */
  activeIndex?: number
  /** Callback fired when highlighted index changes. */
  onActiveIndexChange?: (index: number) => void
  /** Callback fired on Enter when an item in [0, count) is highlighted. */
  onSelect?: (index: number) => void
  /** Optional predicate identifying disabled items to skip during navigation and Enter selection. */
  isDisabled?: (index: number) => boolean
  /** Whether keyboard navigation is currently active (default true). */
  enabled?: boolean
}

export interface UseListKeyboardNavResult {
  activeIndex: number
  setActiveIndex: (index: number) => void
  onKeyDown: (event: UseListKeyboardNavKeyEvent) => void
  getItemRef: (index: number) => (node: HTMLElement | null) => void
}

function clampNavIndex(index: number, count: number): number {
  if (!Number.isFinite(index) || count <= 0 || index < 0) return -1
  const truncated = Math.trunc(index)
  return truncated >= count ? count - 1 : truncated
}

/**
 * Shared keyboard highlight navigation hook for interactive popover/command lists.
 * Handles ArrowDown/ArrowUp (with optional looping), Home/End, Enter selection,
 * IME composition & modifier guards, disabled-item skipping, boundary clamping,
 * disabled reset, and scrollIntoView.
 */
export function useListKeyboardNav(options: UseListKeyboardNavOptions): UseListKeyboardNavResult {
  const {
    count,
    initialIndex = -1,
    loop = true,
    activeIndex: controlledActiveIndex,
    onActiveIndexChange,
    onSelect,
    isDisabled,
    enabled = true,
  } = options

  const isControlled = controlledActiveIndex !== undefined
  const resolvedInitial = clampNavIndex(initialIndex, count)
  const [internalIndex, setInternalIndex] = useState<number>(() => resolvedInitial)

  const effectiveActiveIndex = enabled
    ? clampNavIndex(isControlled ? controlledActiveIndex : internalIndex, count)
    : resolvedInitial

  const itemRefs = useRef<Array<HTMLElement | null>>([])
  const refCallbacks = useRef<Map<number, (node: HTMLElement | null) => void>>(new Map())

  const onActiveIndexChangeRef = useRef(onActiveIndexChange)
  onActiveIndexChangeRef.current = onActiveIndexChange
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const isDisabledRef = useRef(isDisabled)
  isDisabledRef.current = isDisabled

  const prevEnabledRef = useRef(enabled)
  const prevCountRef = useRef(count)

  const stateRef = useRef({
    enabled,
    count,
    loop,
    isControlled,
    activeIndex: effectiveActiveIndex,
  })
  stateRef.current = {
    enabled,
    count,
    loop,
    isControlled,
    activeIndex: effectiveActiveIndex,
  }

  useEffect(() => {
    const prevEnabled = prevEnabledRef.current
    const prevCount = prevCountRef.current
    prevEnabledRef.current = enabled
    prevCountRef.current = count

    if (!isControlled) {
      const target = enabled ? clampNavIndex(internalIndex, count) : resolvedInitial
      if (internalIndex !== target) {
        setInternalIndex(target)
      }
      return
    }

    const clampedControlled = clampNavIndex(controlledActiveIndex, count)
    if (!enabled) {
      if ((prevEnabled || prevCount !== count) && controlledActiveIndex !== resolvedInitial) {
        onActiveIndexChangeRef.current?.(resolvedInitial)
      }
      return
    }
    if (controlledActiveIndex !== clampedControlled) {
      onActiveIndexChangeRef.current?.(clampedControlled)
    }
  }, [enabled, count, resolvedInitial, isControlled, internalIndex, controlledActiveIndex])

  useEffect(() => {
    if (!enabled || effectiveActiveIndex < 0) return
    itemRefs.current[effectiveActiveIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [enabled, effectiveActiveIndex])

  const setActiveIndex = useCallback((nextIndex: number) => {
    const { count: currentCount, isControlled: controlled, activeIndex: currentActive } = stateRef.current
    const clamped = clampNavIndex(nextIndex, currentCount)
    if (!controlled) {
      setInternalIndex(clamped)
    }
    if (clamped !== currentActive) {
      onActiveIndexChangeRef.current?.(clamped)
    }
  }, [])

  const onKeyDown = useCallback((event: UseListKeyboardNavKeyEvent) => {
    if (event.defaultPrevented === true || isImeComposingEvent(event)) {
      return
    }
    if (
      event.altKey === true ||
      event.ctrlKey === true ||
      event.metaKey === true ||
      event.shiftKey === true
    ) {
      return
    }
    const { enabled: isEnabled, count: currentCount, loop: shouldLoop, activeIndex: current } = stateRef.current
    if (!isEnabled || currentCount <= 0) return

    const disabledAt = (idx: number): boolean => isDisabledRef.current?.(idx) === true

    const findEdgeEnabled = (fromEnd: boolean): number => {
      if (fromEnd) {
        for (let i = currentCount - 1; i >= 0; i -= 1) {
          if (!disabledAt(i)) return i
        }
        return -1
      }
      for (let i = 0; i < currentCount; i += 1) {
        if (!disabledAt(i)) return i
      }
      return -1
    }

    const findSteppedEnabled = (step: 1 | -1): number => {
      if (current < 0) {
        return findEdgeEnabled(step === -1)
      }
      if (shouldLoop) {
        for (let offset = 1; offset <= currentCount; offset += 1) {
          const idx = (current + step * offset + currentCount) % currentCount
          if (!disabledAt(idx)) return idx
        }
        return -1
      }
      for (let idx = current + step; idx >= 0 && idx < currentCount; idx += step) {
        if (!disabledAt(idx)) return idx
      }
      return current >= 0 && current < currentCount && !disabledAt(current) ? current : -1
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = findSteppedEnabled(1)
      if (next >= 0) setActiveIndex(next)
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = findSteppedEnabled(-1)
      if (next >= 0) setActiveIndex(next)
      return
    }

    if (event.key === 'Home') {
      event.preventDefault()
      const next = findEdgeEnabled(false)
      if (next >= 0) setActiveIndex(next)
      return
    }

    if (event.key === 'End') {
      event.preventDefault()
      const next = findEdgeEnabled(true)
      if (next >= 0) setActiveIndex(next)
      return
    }

    if (
      event.key === 'Enter' &&
      onSelectRef.current &&
      current >= 0 &&
      current < currentCount &&
      !disabledAt(current)
    ) {
      event.preventDefault()
      onSelectRef.current(current)
    }
  }, [setActiveIndex])

  const getItemRef = useCallback((index: number) => {
    const existing = refCallbacks.current.get(index)
    if (existing) return existing
    const callback = (node: HTMLElement | null) => {
      if (index >= 0) {
        itemRefs.current[index] = node
      }
    }
    refCallbacks.current.set(index, callback)
    return callback
  }, [])

  return {
    activeIndex: effectiveActiveIndex,
    setActiveIndex,
    onKeyDown,
    getItemRef,
  }
}
