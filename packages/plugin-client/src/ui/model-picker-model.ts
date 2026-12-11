/**
 * Pure display/thinking-level helpers, popover state hook, and the host
 * panel-shortcut listener for the shared `ModelPickerControl` (pure `.ts`
 * module, Fast Refresh compliant).
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  MODEL_TIER_PREFIX,
  formatModelShortName,
  parseModelTierRef,
  type HelmxLocale,
  type HostModelEntry,
  type HostModelsSlice,
  type ModelTierCatalogEntry,
  type PromptModelScope,
} from '@helmx/protocol/browser'
import type { PluginClientModelsPort } from '../host-port.js'

export { formatModelShortName }

/** Host composer/standby panel identity (the `data-helmx-panel` DOM convention). */
export type HelmxPanel = 'primary' | 'split'

/**
 * Host panel shortcut bridge event: the host global keydown layer dispatches
 * it on window (e.g. Ctrl+L -> `toggle-model-picker`); shared controls listen
 * and answer only for their own panel.
 */
export const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

export interface HelmxShortcutEventDetail {
  action:
    | 'toggle-model-picker'
    | 'toggle-process-groups'
    | 'run-plugin-command'
    | 'toggle-plus-menu'
    | 'focus-composer'
    | string
  panel: HelmxPanel
  pluginId?: string
  commandId?: string
}

/** Split a catalog entry into primary display name and secondary source/route label. */
export interface ModelRowDisplay {
  /** Short model name (last path segment, matching the trigger button). */
  name: string
  /** Provider plus optional route/namespace prefix (e.g. `magpie/auto`). */
  source: string
}

export function formatModelRowDisplay(model: { provider: string; modelId: string }): ModelRowDisplay {
  const provider = model.provider.trim()
  const rawModelId = model.modelId.trim()
  const slashIdx = rawModelId.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < rawModelId.length - 1) {
    const prefix = rawModelId.slice(0, slashIdx)
    const name = rawModelId.slice(slashIdx + 1)
    const source = prefix !== '' ? (provider !== '' ? `${provider}/${prefix}` : prefix) : provider
    return { name, source }
  }
  return { name: rawModelId !== '' ? rawModelId : provider, source: provider }
}

/** Canonical thinking-level order, lowest to highest (pi-ai `EXTENDED_THINKING_LEVELS`). */
const THINKING_LEVEL_ORDER: ReadonlyArray<string> = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * Resolve the effective thinking level against the model's capability list,
 * mirroring the kernel's convergence (pi-ai `clampThinkingLevel`).
 */
export function resolveEffectiveThinkingLevel(levels: ReadonlyArray<string>, activeLevel: string): string {
  if (levels.length === 0 || activeLevel === '') return ''
  if (levels.includes(activeLevel) || activeLevel === 'off') return activeLevel
  const requested = THINKING_LEVEL_ORDER.indexOf(activeLevel)
  if (requested < 0) return ''
  for (let i = requested + 1; i < THINKING_LEVEL_ORDER.length; i++) {
    const candidate = THINKING_LEVEL_ORDER[i]
    if (candidate !== undefined && levels.includes(candidate)) return candidate
  }
  for (let i = requested - 1; i >= 0; i--) {
    const candidate = THINKING_LEVEL_ORDER[i]
    if (candidate !== undefined && levels.includes(candidate)) return candidate
  }
  return ''
}

export type DefaultThinkingLevelChain = 'conversation' | 'compaction' | 'tier'

export function resolveDefaultChainThinkingLevel(
  catalog: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'> | undefined,
  modelRef: string | undefined,
  configuredLevel: string | undefined,
  chain: DefaultThinkingLevelChain = 'conversation',
): string {
  const ref = modelRef?.trim() ?? ''
  if (ref === '') return ''
  const configured = configuredLevel?.trim() ?? ''
  const tierId = parseModelTierRef(ref)
  const tier = tierId !== undefined ? catalog?.modelTiers?.find((entry) => entry.id === tierId) : undefined
  if (tierId !== undefined && (tier === undefined || tier.thinkingLevels === undefined)) return ''
  const perModel = (catalog?.modelThinkingLevels?.[tier?.model ?? ref] ?? '').trim()
  const candidates =
    chain === 'compaction'
      ? [configured, tier?.thinkingLevel, perModel]
      : chain === 'tier'
        ? [configured, perModel]
        : [tier?.thinkingLevel, perModel, configured]
  const raw = candidates.find((candidate) => candidate !== undefined && candidate !== '') ?? ''
  if (tierId === undefined) {
    const levels = catalog?.models.find((entry) => entry.id === ref)?.thinkingLevels
    return levels === undefined ? raw : resolveEffectiveThinkingLevel(levels, raw)
  }
  return resolveEffectiveThinkingLevel(tier?.thinkingLevels ?? [], raw)
}

export function initialModelActiveIndex(models: ReadonlyArray<{ id: string }>, query = ''): number {
  if (models.length === 0) return -1
  return query.trim() !== '' ? 0 : -1
}

export function stepActiveIndex(current: number, length: number, delta: 1 | -1): number {
  if (length <= 0) return -1
  if (current < 0 || current >= length) return delta > 0 ? 0 : length - 1
  return (current + delta + length) % length
}

export function resolveElementPanel(el: Element | null | undefined, fallback: HelmxPanel = 'primary'): HelmxPanel {
  const attr = el?.closest?.('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
  if (attr === 'primary' || attr === 'split') return attr
  return fallback
}

export function isShortcutPanelMatch(
  el: Element | null | undefined,
  targetPanel: unknown,
  fallback: HelmxPanel = 'primary',
): boolean {
  if (targetPanel !== 'primary' && targetPanel !== 'split') return false
  return resolveElementPanel(el, fallback) === targetPanel
}

export function usePanelShortcut(
  rootRef: { current: Element | null },
  action: HelmxShortcutEventDetail['action'],
  handler: () => void,
  fallback: HelmxPanel = 'primary',
): void {
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutEventDetail> | undefined>).detail
      if (detail === undefined || detail === null || detail.action !== action) return
      if (!isShortcutPanelMatch(rootRef.current, detail.panel, fallback)) return
      handlerRef.current()
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [rootRef, action, fallback])
}

export interface ModelPickerControlCopy {
  buttonAria: string
  levelSuffix: string
  defaultLabel: string
  defaultModeLabel?: string
  nextTurnModeLabel?: string
  nextTurnModeHint?: string
  sessionModeHint?: string
  tempOverrideBadge?: string
  sessionPresetBadge?: string
  clearNextTurnLabel?: string
  clearStagedSessionLabel?: string
  modeBarAria?: string
  searchAria: string
  searchPlaceholder: string
  refreshCatalog: string
  tiersHeader: string
  tierRowTitle: string
  listHeader: string
  agentTurnHeader?: string
  agentTurnBadge?: string
  navHint: string
  emptyCatalog: string
  openModelsCenter?: string
  noMatches: string
  thinkingHeader: string
  rowDefaultTitle: string
  levelChipTitle: string
  catalogUnavailable: string
  catalogPartialFailure: string
  catalogRefreshed: string
  catalogRefreshFailed: string
}

export const DEFAULT_MODEL_PICKER_COPY: Readonly<ModelPickerControlCopy> = Object.freeze({
  buttonAria: 'Model and thinking level: {model}{level}',
  levelSuffix: ' · {level}',
  defaultLabel: 'Default model',
  defaultModeLabel: 'Session',
  nextTurnModeLabel: 'Temp',
  nextTurnModeHint: 'Applies to the next message only (restores baseline after turn ends)',
  sessionModeHint: 'Switches the conversation model for subsequent turns',
  tempOverrideBadge: 'Temp',
  sessionPresetBadge: 'Session',
  clearNextTurnLabel: 'Clear one-turn override',
  clearStagedSessionLabel: 'Clear staged session model switch',
  modeBarAria: 'Model selection mode',
  searchAria: 'Search models',
  searchPlaceholder: 'Search models…',
  refreshCatalog: 'Refresh dynamic model catalog',
  tiersHeader: 'Model tiers',
  tierRowTitle: 'Use {tier} ({model})',
  listHeader: 'Model list',
  agentTurnHeader: 'External agents',
  agentTurnBadge: 'ACP',
  navHint: '↑↓ select · Enter confirm',
  emptyCatalog: 'No models available; configure a provider key in Models & credentials first',
  openModelsCenter: 'Configure models',
  noMatches: 'No matching models',
  thinkingHeader: 'Thinking level',
  rowDefaultTitle: 'Use {model} (thinking level follows the default)',
  levelChipTitle: 'Use {model} · thinking {level}',
  catalogUnavailable: 'Model catalog unavailable',
  catalogPartialFailure: 'Some provider catalog refreshes failed',
  catalogRefreshed: 'Model catalog refreshed',
  catalogRefreshFailed: 'Failed to refresh model catalog',
})

export const ZH_CN_MODEL_PICKER_COPY: Readonly<ModelPickerControlCopy> = Object.freeze({
  buttonAria: '模型与思考档位：{model}{level}',
  levelSuffix: ' · {level}',
  defaultLabel: '默认模型',
  defaultModeLabel: '会话',
  nextTurnModeLabel: '临时',
  nextTurnModeHint: '仅对下一条消息生效（回合结束后恢复基线）',
  sessionModeHint: '切换会话模型，后续多轮持续生效',
  tempOverrideBadge: '临时',
  sessionPresetBadge: '会话',
  clearNextTurnLabel: '清除单轮换模',
  clearStagedSessionLabel: '取消待切换会话模型',
  modeBarAria: '模型选择模式',
  searchAria: '搜索模型',
  searchPlaceholder: '搜索模型…',
  refreshCatalog: '刷新动态模型目录',
  tiersHeader: '模型档位',
  tierRowTitle: '使用 {tier}（{model}）',
  listHeader: '模型列表',
  agentTurnHeader: '外部代理',
  agentTurnBadge: 'ACP',
  navHint: '↑↓ 选择 · Enter 确认',
  emptyCatalog: '暂无可用模型；请先在「模型与凭据」配置供应商密钥',
  openModelsCenter: '前往配置模型',
  noMatches: '没有匹配的模型',
  thinkingHeader: '思考档位',
  rowDefaultTitle: '使用 {model}（思考档位跟随默认）',
  levelChipTitle: '使用 {model} · 思考 {level}',
  catalogUnavailable: '模型目录不可用',
  catalogPartialFailure: '部分供应商目录刷新失败',
  catalogRefreshed: '已刷新模型目录',
  catalogRefreshFailed: '刷新模型目录失败',
})

export function resolveModelPickerCopy(locale: HelmxLocale): ModelPickerControlCopy {
  return locale === 'zh-CN' ? ZH_CN_MODEL_PICKER_COPY : DEFAULT_MODEL_PICKER_COPY
}

export function formatModelPickerCopy(text: string, params: Record<string, string | number>): string {
  let out = text
  for (const [key, value] of Object.entries(params)) {
    out = out.replaceAll(`{${key}}`, String(value))
  }
  return out
}

// ---------------------------------------------------------------------------
// ModelPickerControl public prop types & popover state hook
// ---------------------------------------------------------------------------

export interface ModelPickerNextTurnMode {
  model?: string
  thinkingLevel?: string
  scope?: PromptModelScope
  disabled?: boolean
  busy?: boolean
  onChange: (override: { model?: string; thinkingLevel?: string } | null) => void
}

export interface ModelPickerPresetScopeMode {
  scope: PromptModelScope
  onScopeChange: (scope: PromptModelScope) => void
}

export interface ModelPickerInitialMode {
  enabled?: boolean
  defaultModel?: string
  onChange?: (model: string | null) => void
}

export type ModelPickerVariant = 'composer' | 'field'
export type ModelPickerSize = 'sm' | 'md'

export interface ModelPickerControlProps {
  effectiveModel: string | undefined
  effectiveTierRef?: string
  activeThinkingLevel: string
  variant?: ModelPickerVariant
  size?: ModelPickerSize
  invalid?: boolean
  className?: string
  fallbackPanel?: HelmxPanel
  resetLabel?: string
  resetTitle?: string
  buttonTitle?: string
  buttonId?: string
  buttonAriaLabel?: string
  placeholderLabel?: string
  copy?: Partial<ModelPickerControlCopy>
  popoverSide?: 'top' | 'bottom'
  open?: boolean
  onOpenChange?: (open: boolean) => void
  showResetDefault?: boolean
  renderTrigger?: (state: { open: boolean; disabled: boolean; pending: boolean }) => ReactNode
  enableShortcut?: boolean
  nextTurnMode?: ModelPickerNextTurnMode
  presetScopeMode?: ModelPickerPresetScopeMode
  runtimeOverride?: boolean
  initialMode?: ModelPickerInitialMode
  showThinkingLevels?: boolean
  allowTiers?: boolean
  /** Exclude stateful `executionMode === 'agent_turn'` models and tiers resolving to them (e.g. stateless compaction picker). */
  excludeAgentTurnModels?: boolean
  disabled?: boolean
  pending?: boolean
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
  onApply: (model: string, thinkingLevel: string | null) => void | Promise<void>
  onResetDefault?: () => void | Promise<void>
  onCatalogRefreshed?: () => void | Promise<void>
  onOpenModelsCenter?: () => void
  onReturnFocus?: () => boolean | void
}

export function isAgentTurnModelEntry(model: Pick<HostModelEntry, 'executionMode'> | undefined): boolean {
  return model?.executionMode === 'agent_turn'
}

export function isAgentTurnTierEntry(
  tier: Pick<ModelTierCatalogEntry, 'model' | 'executionMode'> | undefined,
  modelsById: ReadonlyMap<string, Pick<HostModelEntry, 'executionMode'>>,
): boolean {
  if (tier === undefined) return false
  return tier.executionMode === 'agent_turn' || modelsById.get(tier.model)?.executionMode === 'agent_turn'
}

export interface ModelPickerFilteredCatalog {
  filteredTiers: ReadonlyArray<ModelTierCatalogEntry>
  filteredModels: ReadonlyArray<HostModelEntry>
  filteredLlmModels: ReadonlyArray<HostModelEntry>
  filteredAgentTurnModels: ReadonlyArray<HostModelEntry>
  navItems: ReadonlyArray<{ id: string }>
  syncKey: string
  initialActiveIndex: number
  allUnavailable: boolean
}

export const EMPTY_TIERS: ReadonlyArray<ModelTierCatalogEntry> = []
export const EMPTY_MODELS: ReadonlyArray<HostModelEntry> = []
const CLOSED_FILTERED_CATALOG: ModelPickerFilteredCatalog = {
  filteredTiers: EMPTY_TIERS,
  filteredModels: EMPTY_MODELS,
  filteredLlmModels: EMPTY_MODELS,
  filteredAgentTurnModels: EMPTY_MODELS,
  navItems: [],
  syncKey: '',
  initialActiveIndex: -1,
  allUnavailable: false,
}

export function filterModelPickerCatalog(
  open: boolean,
  query: string,
  rawTiers: ReadonlyArray<ModelTierCatalogEntry>,
  models: ReadonlyArray<HostModelEntry>,
  excludeAgentTurnModels = false,
): ModelPickerFilteredCatalog {
  if (!open) return CLOSED_FILTERED_CATALOG
  const queryLower = query.toLowerCase()
  const modelsById = new Map<string, HostModelEntry>()
  for (const model of models) modelsById.set(model.id, model)

  const eligibleTiers = excludeAgentTurnModels
    ? rawTiers.filter((tier) => !isAgentTurnTierEntry(tier, modelsById))
    : rawTiers
  const eligibleModels = excludeAgentTurnModels
    ? models.filter((model) => !isAgentTurnModelEntry(model))
    : models

  const filteredTiers = eligibleTiers.filter((tier) => {
    if (!tier.available || tier.disabled === true) return false
    if (queryLower === '') return true
    const tierRef = `${MODEL_TIER_PREFIX}/${tier.id}`
    return (
      tierRef.toLowerCase().includes(queryLower) ||
      tier.model.toLowerCase().includes(queryLower) ||
      (tier.description?.toLowerCase().includes(queryLower) ?? false)
    )
  })
  const matchingModels = eligibleModels.filter(
    (model) => model.available && model.disabled !== true && model.id.toLowerCase().includes(queryLower),
  )
  const filteredLlmModels: HostModelEntry[] = []
  const filteredAgentTurnModels: HostModelEntry[] = []
  for (const model of matchingModels) {
    if (isAgentTurnModelEntry(model)) filteredAgentTurnModels.push(model)
    else filteredLlmModels.push(model)
  }
  const filteredModels = [...filteredLlmModels, ...filteredAgentTurnModels]
  const navItems: Array<{ id: string }> = [
    ...filteredTiers.map((tier) => ({ id: `${MODEL_TIER_PREFIX}/${tier.id}` })),
    ...filteredModels.map((model) => ({ id: model.id })),
  ]
  const allUnavailable =
    eligibleModels.every((model) => !model.available || model.disabled === true) &&
    eligibleTiers.every((tier) => !tier.available || tier.disabled === true)
  return {
    filteredTiers,
    filteredModels,
    filteredLlmModels,
    filteredAgentTurnModels,
    navItems,
    syncKey: `${query}\0${navItems.map((item) => item.id).join('|')}`,
    initialActiveIndex: initialModelActiveIndex(navItems, query),
    allUnavailable,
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
  showThinkingLevels: boolean
  allowTiers: boolean
  excludeAgentTurnModels?: boolean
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
  activeLevelIndex: number
  setActiveLevelIndex: (next: number) => void
  filtered: ModelPickerFilteredCatalog
  rootRef: RefObject<HTMLSpanElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  searchInputRef: RefObject<HTMLInputElement | null>
  interactedOutsideRef: RefObject<boolean>
  setItemRef: (index: number, node: HTMLElement | null) => void
  refreshCatalog: () => Promise<void>
  applySelection: (model: string | undefined, level: string | null) => void
  resetDefault: () => void
  handlePopoverKeyDown: (event: KeyboardEvent<HTMLElement>) => void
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
    showThinkingLevels,
    allowTiers,
    excludeAgentTurnModels = false,
    disabled,
    pending,
    onNotice,
    onApply,
    onResetDefault,
    onCatalogRefreshed,
  } = options

  const models = catalog?.models ?? EMPTY_MODELS
  const stagedNextTurnModel = nextTurnMode?.model || undefined
  const stagedNextTurnThinking = nextTurnMode?.thinkingLevel || undefined
  const hasStagedNextTurn =
    nextTurnMode !== undefined &&
    (stagedNextTurnModel !== undefined || stagedNextTurnThinking !== undefined)
  const isNextTurnDisabled = nextTurnMode?.disabled === true || nextTurnMode?.busy === true

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [pickerScope, setPickerScope] = useState<'default' | 'nextTurn'>('default')
  const activeNextTurnTab = nextTurnMode !== undefined && !isNextTurnDisabled && pickerScope === 'nextTurn'
  const defaultOpenScope: 'default' | 'nextTurn' =
    hasStagedNextTurn && !isNextTurnDisabled && (nextTurnMode?.scope ?? 'nextTurn') !== 'session'
      ? 'nextTurn'
      : 'default'
  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen
  const openRef = useRef(open)
  openRef.current = open

  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      const resolved = typeof next === 'function' ? next(openRef.current) : next
      if (!resolved) setPickerScope('default')
      if (!isControlled) setUncontrolledOpen(resolved)
      onOpenChange?.(resolved)
    },
    [isControlled, onOpenChange],
  )

  const handlePopoverOpenChange = useCallback(
    (nextOpen: boolean): void => {
      setPickerScope(nextOpen ? defaultOpenScope : 'default')
      setOpen(nextOpen)
    },
    [defaultOpenScope, setOpen],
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
      setPickerScope(!openRef.current ? defaultOpenScope : 'default')
      setOpen((prev) => !prev)
    },
    fallbackPanel,
  )

  useEffect(() => {
    if (!open || nextTurnMode === undefined || isNextTurnDisabled) {
      setPickerScope('default')
    }
  }, [open, nextTurnMode, isNextTurnDisabled])

  const rawTiers = useMemo(
    () => (allowTiers ? (catalog?.modelTiers ?? EMPTY_TIERS) : EMPTY_TIERS),
    [allowTiers, catalog?.modelTiers],
  )
  const filtered = useMemo(
    () => filterModelPickerCatalog(open, query, rawTiers, models, excludeAgentTurnModels),
    [open, query, rawTiers, models, excludeAgentTurnModels],
  )
  const [activeIndex, setActiveIndex] = useState(-1)
  const [activeLevelIndex, setActiveLevelIndex] = useState(-1)

  useEffect(() => {
    setQuery('')
    setActiveLevelIndex(-1)
    interactedOutsideRef.current = false
  }, [open])

  useEffect(() => {
    setActiveIndex(filtered.syncKey === '' ? -1 : filtered.initialActiveIndex)
    setActiveLevelIndex(-1)
  }, [filtered.syncKey, filtered.initialActiveIndex])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex])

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
        onNotice?.(`${copy.catalogPartialFailure} — ${errors.map(([p, err]) => `${p}: ${err}`).join('; ')}`, 'warning')
      } else {
        onNotice?.(copy.catalogRefreshed, 'info')
      }
    } catch (err) {
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      onNotice?.(`${copy.catalogRefreshFailed} — ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      if (mountedRef.current && gen === refreshGenRef.current) setRefreshing(false)
    }
  }

  const applySelection = (model: string | undefined, level: string | null): void => {
    if (!model) return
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
    if (initialMode?.enabled) initialMode.onChange?.(model)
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
    if (initialMode?.enabled) initialMode.onChange?.(null)
    void onResetDefault?.()
  }

  const setItemRef = useCallback((index: number, node: HTMLElement | null): void => {
    itemRefs.current[index] = node
  }, [])

  const handlePopoverKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent?.isComposing === true || event.keyCode === 229) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return

    const target = event.target instanceof HTMLElement ? event.target : null
    const inModeBar = target?.closest('.composer-model-mode-bar') !== null
    const inSearchInput = target !== null && target === searchInputRef.current
    const onOutsideButton =
      target instanceof HTMLButtonElement &&
      !target.classList.contains('composer-model-row-main') &&
      !target.classList.contains('composer-model-level-chip')

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (filtered.navItems.length === 0) return
      event.preventDefault()
      setActiveIndex((prev) => stepActiveIndex(prev, filtered.navItems.length, event.key === 'ArrowDown' ? 1 : -1))
      setActiveLevelIndex(-1)
      return
    }

    if (event.key === 'Home' || event.key === 'End') {
      if (inModeBar || filtered.navItems.length === 0) return
      event.preventDefault()
      setActiveIndex(event.key === 'Home' ? 0 : filtered.navItems.length - 1)
      setActiveLevelIndex(-1)
      return
    }

    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      if (inModeBar || !showThinkingLevels || activeIndex < filtered.filteredTiers.length) return
      const model = filtered.filteredModels[activeIndex - filtered.filteredTiers.length]
      const levels = model?.thinkingLevels ?? ['off']
      if (model === undefined || !levels.some((level) => level !== 'off')) return
      if (inSearchInput && query !== '' && activeLevelIndex < 0) {
        const input = searchInputRef.current
        const atEnd =
          input !== null &&
          input.selectionStart === input.value.length &&
          input.selectionEnd === input.value.length
        if (!(event.key === 'ArrowRight' && atEnd)) return
      }
      event.preventDefault()
      event.stopPropagation()
      const delta: 1 | -1 = event.key === 'ArrowRight' ? 1 : -1
      setActiveLevelIndex((prev) => stepActiveIndex(prev, levels.length, delta))
      return
    }

    if (event.key === 'Enter') {
      if (inModeBar || onOutsideButton) return
      const chosen = filtered.navItems[activeIndex]
      if (chosen !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        let chosenLevel: string | null = null
        if (showThinkingLevels && activeIndex >= filtered.filteredTiers.length && activeLevelIndex >= 0) {
          const model = filtered.filteredModels[activeIndex - filtered.filteredTiers.length]
          const levels = model?.thinkingLevels ?? ['off']
          if (levels.some((level) => level !== 'off')) {
            chosenLevel = levels[activeLevelIndex] ?? null
          }
        }
        applySelection(chosen.id, chosenLevel)
      }
    }
  }

  return {
    open,
    setOpen,
    handlePopoverOpenChange,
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
    activeLevelIndex,
    setActiveLevelIndex,
    filtered,
    rootRef,
    contentRef,
    searchInputRef,
    interactedOutsideRef,
    setItemRef,
    refreshCatalog,
    applySelection,
    resetDefault,
    handlePopoverKeyDown,
  }
}
