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

  const [state, setState] = useState<SelectionState>(() => ({
    key: searchKey,
    userSelectedId: null,
    implicitAnchorId: canCaptureAnchor && rows.length > 0 ? rows[0]!.id : null,
  }))

  const lastResolvedIdxRef = useRef(0)
  let userSelectedId = state.key === searchKey ? state.userSelectedId : null
  let implicitAnchorId = state.key === searchKey ? state.implicitAnchorId : null

  if (state.key !== searchKey) {
    const captured = canCaptureAnchor && rows.length > 0 ? rows[0]!.id : null
    userSelectedId = null
    implicitAnchorId = captured
    lastResolvedIdxRef.current = 0
    setState({ key: searchKey, userSelectedId: null, implicitAnchorId: captured })
  } else if (userSelectedId !== null && rows.length > 0 && !rows.some((r) => r.id === userSelectedId)) {
    const neighborId = rows[Math.min(Math.max(0, lastResolvedIdxRef.current), rows.length - 1)]!.id
    userSelectedId = neighborId
    setState((prev) => ({ key: searchKey, userSelectedId: neighborId, implicitAnchorId: prev.key === searchKey ? prev.implicitAnchorId : null }))
  } else if (userSelectedId === null && canCaptureAnchor && rows.length > 0 && (implicitAnchorId === null || !rows.some((r) => r.id === implicitAnchorId))) {
    const captured = rows[0]!.id
    implicitAnchorId = captured
    setState({ key: searchKey, userSelectedId: null, implicitAnchorId: captured })
  }

  const effectiveSelectedId = userSelectedId ?? implicitAnchorId
  const listRef = useRef<HTMLDivElement | null>(null)
  const ignoreHoverRef = useRef(false)
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null)

  const selectedIdx = useMemo(() => resolveSelectedIndex(rows, effectiveSelectedId), [rows, effectiveSelectedId])
  if (selectedIdx >= 0) lastResolvedIdxRef.current = selectedIdx

  const rowIndexById = useMemo(() => new Map(rows.map((row, idx) => [row.id, idx] as const)), [rows])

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

  const moveSelection = useCallback((delta: 1 | -1) => {
    ignoreHoverRef.current = true
    if (rows.length === 0) return
    const nextIdx = delta === 1
      ? (selectedIdx < 0 ? 0 : (selectedIdx + 1) % rows.length)
      : (selectedIdx < 0 ? rows.length - 1 : (selectedIdx - 1 + rows.length) % rows.length)
    setUserSelection(rows[nextIdx]!.id)
  }, [rows, selectedIdx, setUserSelection])

  const jumpToBoundary = useCallback((edge: 'start' | 'end') => {
    ignoreHoverRef.current = true
    if (rows.length > 0) setUserSelection((edge === 'start' ? rows[0] : rows[rows.length - 1])!.id)
  }, [rows, setUserSelection])

  const stepSelection = useCallback((delta: number) => {
    ignoreHoverRef.current = true
    if (rows.length === 0) return
    const nextIdx = Math.min(rows.length - 1, Math.max(0, (selectedIdx < 0 ? 0 : selectedIdx) + delta))
    setUserSelection(rows[nextIdx]!.id)
  }, [rows, selectedIdx, setUserSelection])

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

  const selectRowId = useCallback((rowId: string) => {
    ignoreHoverRef.current = true
    setUserSelection(rowId)
  }, [setUserSelection])

  return {
    selectedId: effectiveSelectedId, implicitAnchorId, selectedIdx, rowIndexById, listRef,
    resetSelection, selectRowId, moveSelection, stepSelection, jumpToBoundary, handleRowPointerHover,
  }
}
