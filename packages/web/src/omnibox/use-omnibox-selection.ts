/**
 * Omnibox keyboard & pointer selection state with First-Paint Anchor anti-race:
 * - Resets both `userSelectedId` and `implicitAnchorId` whenever `query` / `scope` / `contextOnly` changes
 * - During active search (`query !== '' && isSearchPending && !contextOnly`), pins `implicitAnchorId`
 *   to the first painted `rows[0].id` while `userSelectedId === null`, so late-arriving async
 *   `surface-context` rows inserted ABOVE the anchor never hijack a fast blind `Enter`, while
 *   `ArrowUp` smoothly reaches the newly arrived context hit
 * - Leaves `implicitAnchorId = null` when sync rows were empty before async arrived, in empty state,
 *   or in `contextOnly` mode so focus lands directly on `rows[0]`
 * - Suppresses stationary pointer hover after query / scope / keyboard changes until real pointer movement
 * - Scrolls the active option into view smoothly (`block: 'nearest'`)
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { resolveSelectedIndex } from './ranker.js'
import type { OmniboxScope } from './types.js'

export interface UseOmniboxSelectionOptions {
  query?: string
  scope?: OmniboxScope
  contextOnly?: boolean
  isSearchPending?: boolean
  /** Pin the first painted row by stable `id` even on empty query (prevents live activity reorder from hijacking preview). */
  pinSelection?: boolean
}

export interface OmniboxSelection {
  selectedId: string | null
  implicitAnchorId: string | null
  selectedIdx: number
  rowIndexById: Map<string, number>
  listRef: RefObject<HTMLDivElement | null>
  resetSelection: () => void
  selectRowId: (rowId: string) => void
  moveSelection: (delta: 1 | -1) => void
  stepSelection: (delta: number) => void
  jumpToBoundary: (edge: 'start' | 'end') => void
  handleRowPointerHover: (rowId: string, clientX: number, clientY: number, isMove: boolean) => void
}

interface SelectionState {
  key: string
  userSelectedId: string | null
  implicitAnchorId: string | null
}

export function useOmniboxSelection(
  rows: ReadonlyArray<{ readonly id: string }>,
  options?: UseOmniboxSelectionOptions,
): OmniboxSelection {
  const query = options?.query ?? ''
  const scope = options?.scope ?? 'all'
  const contextOnly = options?.contextOnly === true
  const isSearchPending = options?.isSearchPending === true
  const pinSelection = options?.pinSelection === true

  const searchKey = `${query}\0${scope}\0${contextOnly ? '1' : '0'}`
  const canCaptureAnchor = pinSelection || (query.trim() !== '' && isSearchPending && !contextOnly)

  const [state, setState] = useState<SelectionState>(() => ({
    key: searchKey,
    userSelectedId: null,
    implicitAnchorId: canCaptureAnchor && rows.length > 0 ? rows[0]!.id : null,
  }))

  const lastResolvedIdxRef = useRef<number>(0)
  let userSelectedId = state.key === searchKey ? state.userSelectedId : null
  let implicitAnchorId = state.key === searchKey ? state.implicitAnchorId : null

  if (state.key !== searchKey) {
    const captured = canCaptureAnchor && rows.length > 0 ? rows[0]!.id : null
    userSelectedId = null
    implicitAnchorId = captured
    lastResolvedIdxRef.current = 0
    setState({
      key: searchKey,
      userSelectedId: null,
      implicitAnchorId: captured,
    })
  } else if (
    userSelectedId !== null &&
    rows.length > 0 &&
    !rows.some((r) => r.id === userSelectedId)
  ) {
    // Clamp in-place row removals (e.g. closing an open tab with Alt+W) to the nearest neighbor
    // instead of jumping back to index 0, so consecutive Alt+W closes flow smoothly.
    const clampedIdx = Math.min(Math.max(0, lastResolvedIdxRef.current), rows.length - 1)
    const neighborId = rows[clampedIdx]!.id
    userSelectedId = neighborId
    setState((prev) => ({
      key: searchKey,
      userSelectedId: neighborId,
      implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null,
    }))
  } else if (
    userSelectedId === null &&
    canCaptureAnchor &&
    rows.length > 0 &&
    (implicitAnchorId === null || !rows.some((r) => r.id === implicitAnchorId))
  ) {
    const captured = rows[0]!.id
    implicitAnchorId = captured
    setState({
      key: searchKey,
      userSelectedId: null,
      implicitAnchorId: captured,
    })
  }

  const effectiveSelectedId = userSelectedId ?? implicitAnchorId

  const listRef = useRef<HTMLDivElement | null>(null)
  const ignoreHoverRef = useRef(false)
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null)

  const selectedIdx = useMemo(
    () => resolveSelectedIndex(rows, effectiveSelectedId),
    [rows, effectiveSelectedId],
  )
  if (selectedIdx >= 0) {
    lastResolvedIdxRef.current = selectedIdx
  }

  const rowIndexById = useMemo(() => {
    const map = new Map<string, number>()
    rows.forEach((row, idx) => map.set(row.id, idx))
    return map
  }, [rows])

  useEffect(() => {
    ignoreHoverRef.current = true
  }, [searchKey])

  useEffect(() => {
    if (selectedIdx < 0) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${selectedIdx}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedIdx])

  const resetSelection = useCallback(() => {
    setState({
      key: searchKey,
      userSelectedId: null,
      implicitAnchorId: null,
    })
    ignoreHoverRef.current = true
  }, [searchKey])

  const moveSelection = useCallback(
    (delta: 1 | -1) => {
      ignoreHoverRef.current = true
      if (rows.length === 0) return
      const nextIdx =
        delta === 1
          ? selectedIdx < 0
            ? 0
            : (selectedIdx + 1) % rows.length
          : selectedIdx < 0
            ? rows.length - 1
            : (selectedIdx - 1 + rows.length) % rows.length
      const nextRow = rows[nextIdx]
      if (nextRow !== undefined) {
        setState((prev) => ({
          key: searchKey,
          userSelectedId: nextRow.id,
          implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null,
        }))
      }
    },
    [rows, searchKey, selectedIdx],
  )

  const jumpToBoundary = useCallback(
    (edge: 'start' | 'end') => {
      ignoreHoverRef.current = true
      if (rows.length === 0) return
      const targetRow = edge === 'start' ? rows[0] : rows[rows.length - 1]
      if (targetRow !== undefined) {
        setState((prev) => ({
          key: searchKey,
          userSelectedId: targetRow.id,
          implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null,
        }))
      }
    },
    [rows, searchKey],
  )

  const stepSelection = useCallback(
    (delta: number) => {
      ignoreHoverRef.current = true
      if (rows.length === 0) return
      const baseIdx = selectedIdx < 0 ? 0 : selectedIdx
      const nextIdx = Math.min(rows.length - 1, Math.max(0, baseIdx + delta))
      const targetRow = rows[nextIdx]
      if (targetRow !== undefined) {
        setState((prev) => ({
          key: searchKey,
          userSelectedId: targetRow.id,
          implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null,
        }))
      }
    },
    [rows, searchKey, selectedIdx],
  )

  const handleRowPointerHover = useCallback(
    (rowId: string, clientX: number, clientY: number, isMove: boolean) => {
      const prev = lastPointerPosRef.current
      if (isMove) {
        if (prev === null || clientX !== prev.x || clientY !== prev.y) {
          lastPointerPosRef.current = { x: clientX, y: clientY }
          ignoreHoverRef.current = false
          setState((cur) => ({
            key: searchKey,
            userSelectedId: rowId,
            implicitAnchorId: cur.key === searchKey ? cur.implicitAnchorId : null,
          }))
        }
        return
      }
      if (!ignoreHoverRef.current) {
        setState((cur) => ({
          key: searchKey,
          userSelectedId: rowId,
          implicitAnchorId: cur.key === searchKey ? cur.implicitAnchorId : null,
        }))
      }
    },
    [searchKey],
  )

  const selectRowId = useCallback(
    (rowId: string) => {
      ignoreHoverRef.current = true
      setState((prev) => ({
        key: searchKey,
        userSelectedId: rowId,
        implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null,
      }))
    },
    [searchKey],
  )

  return {
    selectedId: effectiveSelectedId,
    implicitAnchorId,
    selectedIdx,
    rowIndexById,
    listRef,
    resetSelection,
    selectRowId,
    moveSelection,
    stepSelection,
    jumpToBoundary,
    handleRowPointerHover,
  }
}
