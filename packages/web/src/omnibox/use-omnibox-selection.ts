import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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

export type OmniboxSelection = ReturnType<typeof useOmniboxSelection>

interface SelectionState { key: string; userSelectedId: string | null; implicitAnchorId: string | null }

export function useOmniboxSelection(
  rows: ReadonlyArray<{ readonly id: string }>,
  { query = '', scope = 'all', contextOnly = false, isSearchPending, pinSelection }: UseOmniboxSelectionOptions = {},
) {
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

  const select = useCallback((id: string | null, pointer = false) => {
    ignoreHoverRef.current = !pointer
    setState((prev) => ({
      key: searchKey, userSelectedId: id,
      implicitAnchorId: id !== null && prev.key === searchKey ? prev.implicitAnchorId : null,
    }))
  }, [searchKey])
  const resetSelection = useCallback(() => select(null), [select])
  const selectRowId = useCallback((id: string) => select(id), [select])
  const selectIndex = (index: number) => {
    if (rows.length) select(rows[index]!.id)
    else ignoreHoverRef.current = true
  }
  const moveSelection = (delta: 1 | -1) => selectIndex(rows.length ? (selectedIdx + delta + rows.length) % rows.length : 0)
  const jumpToBoundary = (edge: 'start' | 'end') => selectIndex(edge === 'start' ? 0 : rows.length - 1)
  const stepSelection = (delta: number) => selectIndex(Math.min(rows.length - 1, Math.max(0, selectedIdx + delta)))

  const handleRowPointerHover = useCallback((id: string, x: number, y: number, isMove: boolean) => {
    if (isMove) {
      const prev = lastPointerPosRef.current
      if (prev?.x === x && prev.y === y) return
      lastPointerPosRef.current = { x, y }
    } else if (ignoreHoverRef.current) return
    select(id, true)
  }, [select])

  return {
    selectedId: effectiveSelectedId, implicitAnchorId, selectedIdx, rowIndexById, listRef,
    resetSelection, selectRowId, moveSelection, stepSelection, jumpToBoundary, handleRowPointerHover,
  }
}
