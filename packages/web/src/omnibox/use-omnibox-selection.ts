import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { scrollListItemIntoView } from '@helmx/ui'
import { resolveSelectedIndex } from './ranker.js'
import type { OmniboxScope } from './types.js'

export interface UseOmniboxSelectionOptions {
  query?: string
  scope?: OmniboxScope
  contextOnly?: boolean
  isSearchPending?: boolean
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

interface SelectionState { key: string; userSelectedId: string | null; implicitAnchorId: string | null }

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

  const initial = (): SelectionState => ({
    key: searchKey, userSelectedId: null, implicitAnchorId: canCaptureAnchor ? rows[0]?.id ?? null : null,
  })
  const [state, setState] = useState(initial)
  const rowIndexById = useMemo(() => new Map(rows.map((row, idx) => [row.id, idx] as const)), [rows])
  const lastResolvedIdxRef = useRef(0)
  let next = state
  if (state.key !== searchKey) {
    lastResolvedIdxRef.current = 0
    next = initial()
  } else if (state.userSelectedId !== null) {
    if (rows.length && !rowIndexById.has(state.userSelectedId)) {
      const neighbor = rows[Math.min(lastResolvedIdxRef.current, rows.length - 1)]!
      next = { ...state, userSelectedId: neighbor.id }
    }
  } else if (canCaptureAnchor && rows.length && (state.implicitAnchorId === null || !rowIndexById.has(state.implicitAnchorId))) {
    next = initial()
  }
  if (next !== state) setState(next)
  const { userSelectedId, implicitAnchorId } = next
  const effectiveSelectedId = userSelectedId ?? implicitAnchorId
  const listRef = useRef<HTMLDivElement | null>(null)
  const ignoreHoverRef = useRef(false)
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null)

  const selectedIdx = useMemo(() => resolveSelectedIndex(rows, effectiveSelectedId), [rows, effectiveSelectedId])
  if (selectedIdx >= 0) lastResolvedIdxRef.current = selectedIdx

  useEffect(() => { ignoreHoverRef.current = true }, [searchKey])
  useEffect(() => {
    if (selectedIdx >= 0) {
      const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${selectedIdx}"]`)
      scrollListItemIntoView(el, listRef.current)
    }
  }, [selectedIdx])

  const setUserSelection = useCallback((rowId: string) => {
    setState((prev) => ({ key: searchKey, userSelectedId: rowId, implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null }))
  }, [searchKey])

  const resetSelection = useCallback(() => {
    setState({ key: searchKey, userSelectedId: null, implicitAnchorId: null })
    ignoreHoverRef.current = true
  }, [searchKey])

  const selectRowId = useCallback((rowId: string) => {
    ignoreHoverRef.current = true
    setUserSelection(rowId)
  }, [setUserSelection])

  const selectIndex = useCallback((index: number) => {
    if (rows.length) selectRowId(rows[index]!.id)
    else ignoreHoverRef.current = true
  }, [rows, selectRowId])
  const moveSelection = useCallback((delta: 1 | -1) => {
    selectIndex(rows.length ? (selectedIdx + delta + rows.length) % rows.length : 0)
  }, [rows.length, selectedIdx, selectIndex])
  const jumpToBoundary = useCallback((edge: 'start' | 'end') => {
    selectIndex(edge === 'start' ? 0 : rows.length - 1)
  }, [rows.length, selectIndex])
  const stepSelection = useCallback((delta: number) => {
    selectIndex(Math.min(rows.length - 1, Math.max(0, selectedIdx + delta)))
  }, [rows.length, selectedIdx, selectIndex])

  const handleRowPointerHover = useCallback((rowId: string, clientX: number, clientY: number, isMove: boolean) => {
    if (isMove) {
      const prev = lastPointerPosRef.current
      if (prev === null || clientX !== prev.x || clientY !== prev.y) {
        lastPointerPosRef.current = { x: clientX, y: clientY }
        ignoreHoverRef.current = false
        setUserSelection(rowId)
      }
      return
    }
    if (!ignoreHoverRef.current) setUserSelection(rowId)
  }, [setUserSelection])

  return {
    selectedId: effectiveSelectedId, implicitAnchorId, selectedIdx, rowIndexById, listRef,
    resetSelection, selectRowId, moveSelection, stepSelection, jumpToBoundary, handleRowPointerHover,
  }
}
