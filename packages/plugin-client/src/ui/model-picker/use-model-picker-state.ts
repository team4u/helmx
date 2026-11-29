/**
 * Popover state, catalog filtering, keyboard navigation, shortcut binding, and
 * refresh lifecycle hook for ModelPickerControl (pure `.ts` module, Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { MODEL_TIER_PREFIX, type HostModelEntry, type HostModelsSlice, type ModelTierCatalogEntry } from '@helmx/protocol/browser'
import type { PluginClientModelsPort } from '../../host-port.js'
import {
  initialModelActiveIndex,
  stepActiveIndex,
  usePanelShortcut,
  type HelmxPanel,
  type ModelPickerControlCopy,
} from '../model-picker-model.js'
import type {
  GroupedTierSection,
  ModelPickerFilteredCatalog,
  ModelPickerInitialMode,
  ModelPickerNextTurnMode,
} from './types.js'

export const EMPTY_TIERS: ReadonlyArray<ModelTierCatalogEntry> = []
export const EMPTY_MODELS: ReadonlyArray<HostModelEntry> = []
const EMPTY_NAV_ITEMS: ReadonlyArray<{ id: string }> = []
const EMPTY_GROUPED_TIERS: ReadonlyArray<GroupedTierSection> = []

const CLOSED_FILTERED_CATALOG: ModelPickerFilteredCatalog = {
  groupedTiers: EMPTY_GROUPED_TIERS,
  ungroupedTiers: EMPTY_TIERS,
  filteredTiers: EMPTY_TIERS,
  filteredModels: EMPTY_MODELS,
  navItems: EMPTY_NAV_ITEMS,
  syncKey: '',
  initialActiveIndex: -1,
  allUnavailable: false,
}

function filterModelPickerCatalog(
  open: boolean,
  query: string,
  rawTiers: ReadonlyArray<ModelTierCatalogEntry>,
  models: ReadonlyArray<HostModelEntry>,
): ModelPickerFilteredCatalog {
  if (!open) return CLOSED_FILTERED_CATALOG
  const queryLower = query.toLowerCase()
  const nextTiers = rawTiers.filter((tier) => {
    if (!tier.available || tier.disabled === true) return false
    if (queryLower === '') return true
    const tierRef = `${MODEL_TIER_PREFIX}/${tier.id}`
    return (
      tierRef.toLowerCase().includes(queryLower) ||
      tier.model.toLowerCase().includes(queryLower) ||
      (tier.displayLabel?.toLowerCase().includes(queryLower) ?? false) ||
      (tier.displayDetail?.toLowerCase().includes(queryLower) ?? false) ||
      (tier.description?.toLowerCase().includes(queryLower) ?? false)
    )
  })
  const groupMap = new Map<string, Array<ModelTierCatalogEntry>>()
  const nextUngrouped: Array<ModelTierCatalogEntry> = []
  for (const tier of nextTiers) {
    const group = tier.displayGroup?.trim()
    if (group !== undefined && group !== '') {
      const list = groupMap.get(group)
      if (list !== undefined) list.push(tier)
      else groupMap.set(group, [tier])
    } else {
      nextUngrouped.push(tier)
    }
  }
  const nextGrouped: GroupedTierSection[] = [...groupMap.entries()].map(([group, tiers]) => ({ group, tiers }))
  const orderedTiers = [...nextGrouped.flatMap((entry) => entry.tiers), ...nextUngrouped]
  const nextModels = models.filter(
    (model) => model.available && model.disabled !== true && model.id.toLowerCase().includes(queryLower),
  )
  const nextNavItems: Array<{ id: string }> = [
    ...orderedTiers.map((tier) => ({ id: `${MODEL_TIER_PREFIX}/${tier.id}` })),
    ...nextModels.map((model) => ({ id: model.id })),
  ]
  const nextUnavailable =
    models.every((model) => !model.available || model.disabled === true) &&
    rawTiers.every((tier) => !tier.available || tier.disabled === true)
  const filteredKeys = nextNavItems.map((item) => item.id).join('|')
  return {
    groupedTiers: nextGrouped,
    ungroupedTiers: nextUngrouped,
    filteredTiers: orderedTiers,
    filteredModels: nextModels,
    navItems: nextNavItems,
    syncKey: `${query}\0${filteredKeys}`,
    initialActiveIndex: initialModelActiveIndex(nextNavItems, query),
    allUnavailable: nextUnavailable,
  }
}

export interface UseModelPickerStateOptions {
  catalog: HostModelsSlice | undefined
  host: PluginClientModelsPort
  copy: ModelPickerControlCopy
  fallbackPanel: HelmxPanel
  openProp: boolean | undefined
  onOpenChange?: (open: boolean) => void
  enableShortcut: boolean
  nextTurnMode?: ModelPickerNextTurnMode
  initialMode?: ModelPickerInitialMode
  allowTiers: boolean
  allowPreserveRefTiers: boolean
  disabled: boolean
  pending: boolean
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
  onApply: (model: string, thinkingLevel: string | null) => void | Promise<void>
  onResetDefault?: () => void | Promise<void>
  onCatalogRefreshed?: () => void | Promise<void>
}

export interface ModelPickerState {
  open: boolean
  setOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  handlePopoverOpenChange: (nextOpen: boolean) => void
  pickerScope: 'default' | 'nextTurn'
  setPickerScope: (scope: 'default' | 'nextTurn') => void
  activeNextTurnTab: boolean
  hasStagedNextTurn: boolean
  stagedNextTurnModel: string | undefined
  stagedNextTurnThinking: string | undefined
  isNextTurnDisabled: boolean
  refreshing: boolean
  query: string
  setQuery: (next: string) => void
  activeIndex: number
  setActiveIndex: (next: number) => void
  filtered: ModelPickerFilteredCatalog
  rootRef: RefObject<HTMLSpanElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  searchInputRef: RefObject<HTMLInputElement | null>
  interactedOutsideRef: RefObject<boolean>
  setItemRef: (index: number, node: HTMLElement | null) => void
  refreshCatalog: () => Promise<void>
  applySelection: (model: string | undefined, level: string | null) => void
  resetDefault: () => void
  handleSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}

export function useModelPickerState(options: UseModelPickerStateOptions): ModelPickerState {
  const {
    catalog,
    host,
    copy,
    fallbackPanel,
    openProp,
    onOpenChange,
    enableShortcut,
    nextTurnMode,
    initialMode,
    allowTiers,
    allowPreserveRefTiers,
    disabled,
    pending,
    onNotice,
    onApply,
    onResetDefault,
    onCatalogRefreshed,
  } = options

  const models = catalog?.models ?? EMPTY_MODELS
  const stagedNextTurnModel =
    nextTurnMode?.model !== undefined && nextTurnMode.model !== '' ? nextTurnMode.model : undefined
  const stagedNextTurnThinking =
    nextTurnMode?.thinkingLevel !== undefined && nextTurnMode.thinkingLevel !== ''
      ? nextTurnMode.thinkingLevel
      : undefined
  const hasStagedNextTurn =
    nextTurnMode !== undefined &&
    (stagedNextTurnModel !== undefined || stagedNextTurnThinking !== undefined)
  const isNextTurnDisabled = nextTurnMode?.disabled === true || nextTurnMode?.busy === true

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [pickerScope, setPickerScope] = useState<'default' | 'nextTurn'>('default')
  const activeNextTurnTab = nextTurnMode !== undefined && !isNextTurnDisabled && pickerScope === 'nextTurn'
  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen
  const openRef = useRef(open)
  openRef.current = open

  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      const resolved = typeof next === 'function' ? next(openRef.current) : next
      if (!resolved) {
        setPickerScope('default')
      }
      if (!isControlled) {
        setUncontrolledOpen(resolved)
      }
      onOpenChange?.(resolved)
    },
    [isControlled, onOpenChange],
  )

  const handlePopoverOpenChange = useCallback(
    (nextOpen: boolean): void => {
      if (nextOpen) {
        setPickerScope(hasStagedNextTurn && !isNextTurnDisabled ? 'nextTurn' : 'default')
      } else {
        setPickerScope('default')
      }
      setOpen(nextOpen)
    },
    [hasStagedNextTurn, isNextTurnDisabled, setOpen],
  )

  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const itemRefs = useRef<Array<HTMLElement | null>>([])
  const interactedOutsideRef = useRef(false)
  const mountedRef = useRef(true)
  const refreshGenRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshGenRef.current += 1
    }
  }, [])

  usePanelShortcut(
    rootRef,
    'toggle-model-picker',
    () => {
      if (!enableShortcut) return
      if (disabled || pending) {
        setPickerScope('default')
        setOpen(false)
        return
      }
      setPickerScope(!openRef.current && hasStagedNextTurn && !isNextTurnDisabled ? 'nextTurn' : 'default')
      setOpen((prev) => !prev)
    },
    fallbackPanel,
  )

  useEffect(() => {
    if (!open) {
      setPickerScope('default')
    }
  }, [open])

  useEffect(() => {
    if ((nextTurnMode === undefined || isNextTurnDisabled) && pickerScope !== 'default') {
      setPickerScope('default')
    }
  }, [nextTurnMode, isNextTurnDisabled, pickerScope])

  const rawTiers = useMemo(() => {
    if (!allowTiers) return EMPTY_TIERS
    return (catalog?.modelTiers ?? EMPTY_TIERS).filter(
      (tier) =>
        (allowPreserveRefTiers || tier.preserveRef !== true) &&
        (!activeNextTurnTab || tier.singleTurnEligible !== false),
    )
  }, [allowTiers, allowPreserveRefTiers, activeNextTurnTab, catalog?.modelTiers])

  const filtered = useMemo(
    () => filterModelPickerCatalog(open, query, rawTiers, models),
    [open, query, rawTiers, models],
  )
  const [activeIndex, setActiveIndex] = useState(-1)

  useEffect(() => {
    setQuery('')
    interactedOutsideRef.current = false
  }, [open])

  useEffect(() => {
    setActiveIndex(filtered.syncKey === '' ? -1 : filtered.initialActiveIndex)
  }, [filtered.syncKey, filtered.initialActiveIndex])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex])

  const notify = (message: string, tone: 'info' | 'warning' | 'error'): void => {
    onNotice?.(message, tone)
  }

  const refreshCatalog = async (): Promise<void> => {
    const refreshModels = host.refreshModels
    if (refreshModels === undefined) return
    const gen = ++refreshGenRef.current
    setRefreshing(true)
    try {
      const res = await refreshModels()
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      await onCatalogRefreshed?.()
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      const errors = Object.entries(res?.errors ?? {})
      if (errors.length > 0) {
        notify(`${copy.catalogPartialFailure} — ${errors.map(([p, err]) => `${p}: ${err}`).join('; ')}`, 'warning')
      } else {
        notify(copy.catalogRefreshed, 'info')
      }
    } catch (err) {
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      notify(`${copy.catalogRefreshFailed} — ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      if (mountedRef.current && gen === refreshGenRef.current) {
        setRefreshing(false)
      }
    }
  }

  const applySelection = (model: string | undefined, level: string | null): void => {
    if (model === undefined || model === '') return
    const isNextTurn = activeNextTurnTab && nextTurnMode !== undefined
    setPickerScope('default')
    setOpen(false)
    if (isNextTurn) {
      nextTurnMode.onChange({
        model,
        ...(level !== null && level !== '' ? { thinkingLevel: level } : {}),
      })
      return
    }
    if (initialMode?.enabled && initialMode.onChange !== undefined) {
      initialMode.onChange(model)
    }
    void onApply(model, level)
  }

  const resetDefault = (): void => {
    const isNextTurn = activeNextTurnTab && nextTurnMode !== undefined
    setPickerScope('default')
    setOpen(false)
    if (isNextTurn) {
      nextTurnMode.onChange(null)
      return
    }
    if (initialMode?.enabled && initialMode.onChange !== undefined) {
      initialMode.onChange(null)
    }
    void onResetDefault?.()
  }

  const setItemRef = useCallback((index: number, node: HTMLElement | null): void => {
    itemRefs.current[index] = node
  }, [])

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent?.isComposing === true || event.keyCode === 229) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((prev) => stepActiveIndex(prev, filtered.navItems.length, 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((prev) => stepActiveIndex(prev, filtered.navItems.length, -1))
    } else if (event.key === 'Enter') {
      const chosen = filtered.navItems[activeIndex]
      if (chosen !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        applySelection(chosen.id, null)
      }
    }
  }

  return {
    open,
    setOpen,
    handlePopoverOpenChange,
    pickerScope,
    setPickerScope,
    activeNextTurnTab,
    hasStagedNextTurn,
    stagedNextTurnModel,
    stagedNextTurnThinking,
    isNextTurnDisabled,
    refreshing,
    query,
    setQuery,
    activeIndex,
    setActiveIndex,
    filtered,
    rootRef,
    contentRef,
    searchInputRef,
    interactedOutsideRef,
    setItemRef,
    refreshCatalog,
    applySelection,
    resetDefault,
    handleSearchKeyDown,
  }
}
