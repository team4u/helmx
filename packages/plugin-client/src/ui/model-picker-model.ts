/**
 * Pure display/thinking-level helpers, popover state hook, and host panel-shortcut
 * listener for `ModelPickerControl` (pure `.ts` module, Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  MODEL_TIER_PREFIX,
  formatModelShortName,
  parseModelTierRef,
  type HelmxLocale,
  type HostModelEntry,
  type HostModelsSlice,
  type ModelProvidersRefreshResult,
  type ModelTierCatalogEntry,
  type UiNoticeLevel,
  type PromptModelScope,
} from '@helmx/protocol/browser'
import { scrollListItemIntoView, useListHoverGuard, type ListHoverPointerEvent } from '@helmx/ui'
import type { PluginClientModelsPort } from '../host-port.js'
import { formatErrorMessage } from '../client-utils.js'
import { useAsyncRequest, useLatest } from '../internal/hooks.js'
import { createScopedCopy, formatCopyTemplate, type ScopedCopyStrings } from '../internal/scoped-copy.js'

export { formatModelShortName }

export type HelmxPanel = 'primary' | 'split'
export const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

export interface HelmxShortcutEventDetail {
  action: 'toggle-model-picker' | 'toggle-process-groups' | 'run-plugin-command' | 'toggle-plus-menu' | 'focus-composer' | string
  panel: HelmxPanel
  pluginId?: string
  commandId?: string
}

export interface ModelRowDisplay { name: string; source: string }

export function formatModelRowDisplay(model: { provider: string; modelId: string }): ModelRowDisplay {
  const provider = model.provider.trim()
  const rawModelId = model.modelId.trim()
  const slashIdx = rawModelId.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < rawModelId.length - 1) {
    const prefix = rawModelId.slice(0, slashIdx)
    return { name: rawModelId.slice(slashIdx + 1), source: prefix !== '' ? (provider !== '' ? `${provider}/${prefix}` : prefix) : provider }
  }
  return { name: rawModelId !== '' ? rawModelId : provider, source: provider }
}

const THINKING_LEVEL_ORDER: ReadonlyArray<string> = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function resolveEffectiveThinkingLevel(levels: ReadonlyArray<string>, activeLevel: string): string {
  if (levels.length === 0 || activeLevel === '') return ''
  if (levels.includes(activeLevel) || activeLevel === 'off') return activeLevel
  const requested = THINKING_LEVEL_ORDER.indexOf(activeLevel)
  if (requested < 0) return ''
  for (let i = requested + 1; i < THINKING_LEVEL_ORDER.length; i++) if (levels.includes(THINKING_LEVEL_ORDER[i]!)) return THINKING_LEVEL_ORDER[i]!
  for (let i = requested - 1; i >= 0; i--) if (levels.includes(THINKING_LEVEL_ORDER[i]!)) return THINKING_LEVEL_ORDER[i]!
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
  const tier = tierId !== undefined ? catalog?.modelTiers?.find((e) => e.id === tierId) : undefined
  if (tierId !== undefined && (tier === undefined || tier.thinkingLevels === undefined)) return ''
  const perModel = (catalog?.modelThinkingLevels?.[tier?.model ?? ref] ?? '').trim()
  const candidates =
    chain === 'compaction' ? [configured, tier?.thinkingLevel, perModel]
      : chain === 'tier' ? [configured, perModel]
      : [tier?.thinkingLevel, perModel, configured]
  const raw = candidates.find((c) => c !== undefined && c !== '') ?? ''
  if (tierId === undefined) {
    const levels = catalog?.models.find((e) => e.id === ref)?.thinkingLevels
    return levels === undefined ? raw : resolveEffectiveThinkingLevel(levels, raw)
  }
  return resolveEffectiveThinkingLevel(tier?.thinkingLevels ?? [], raw)
}

export const initialModelActiveIndex = (models: ReadonlyArray<{ id: string }>, query = ''): number =>
  models.length === 0 ? -1 : query.trim() !== '' ? 0 : -1

export function stepActiveIndex(current: number, length: number, delta: 1 | -1): number {
  if (length <= 0) return -1
  return current < 0 || current >= length ? (delta > 0 ? 0 : length - 1) : (current + delta + length) % length
}

export function resolveElementPanel(el: Element | null | undefined, fallback: HelmxPanel = 'primary'): HelmxPanel {
  const attr = el?.closest?.('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
  return attr === 'primary' || attr === 'split' ? attr : fallback
}

export const isShortcutPanelMatch = (el: Element | null | undefined, targetPanel: unknown, fallback: HelmxPanel = 'primary'): boolean =>
  (targetPanel === 'primary' || targetPanel === 'split') && resolveElementPanel(el, fallback) === targetPanel

/**
 * Claim protocol for host-dispatched panel shortcuts: the host dispatches ONE cancelable
 * `helmx:shortcut` per keypress to the focused panel and consumes the original key only when a
 * consumer claims it (`handler` returns `true` → `preventDefault`). `helmx:shortcut` is a window
 * broadcast, so every mounted consumer in that panel hears it; an already-claimed event is skipped
 * so two visible consumers never both act on one keypress. The handler owns its own gating
 * (visibility, inert, open state) and must only claim after actually handling the action.
 */
export function usePanelShortcut(
  rootRef: { current: Element | null },
  action: HelmxShortcutEventDetail['action'],
  handler: (event: Event) => boolean | void,
  fallback: HelmxPanel = 'primary',
): void {
  const handlerRef = useLatest(handler)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      if (event.defaultPrevented) return
      const detail = (event as CustomEvent<Partial<HelmxShortcutEventDetail> | undefined>).detail
      if (detail == null || detail.action !== action || !isShortcutPanelMatch(rootRef.current, detail.panel, fallback)) return
      if (handlerRef.current(event) === true) event.preventDefault()
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [rootRef, action, fallback, handlerRef])
}

const MODEL_PICKER_COPY_ENTRIES = {
  buttonAria: ['Model and thinking level: {model}{level}', '模型与思考档位：{model}{level}'],
  levelSuffix: [' · {level}', ' · {level}'],
  defaultLabel: ['Default model', '默认模型'],
  defaultModeLabel: ['Session', '会话'],
  nextTurnModeLabel: ['Temp', '临时'],
  nextTurnModeHint: ['Applies to the next message only (restores baseline after turn ends)', '仅对下一条消息生效（回合结束后恢复基线）'],
  sessionModeHint: ['Switches the conversation model for subsequent turns', '切换会话模型，后续多轮持续生效'],
  tempOverrideBadge: ['Temp', '临时'],
  sessionPresetBadge: ['Session', '会话'],
  clearNextTurnLabel: ['Clear one-turn override', '清除单轮换模'],
  clearStagedSessionLabel: ['Clear staged session model switch', '取消待切换会话模型'],
  nextTurnShortcutHint: ['Right-click for next turn (Ctrl+Shift+L)', '右键临时切换（Ctrl+Shift+L）'],
  modeBarAria: ['Model selection mode', '模型选择模式'],
  searchAria: ['Search models', '搜索模型'],
  searchPlaceholder: ['Search models…', '搜索模型…'],
  refreshCatalog: ['Refresh dynamic model catalog', '刷新动态模型目录'],
  tiersHeader: ['Model tiers', '模型档位'],
  tierRowTitle: ['Use {tier} ({model})', '使用 {tier}（{model}）'],
  listHeader: ['Model list', '模型列表'],
  navHint: ['↑↓ select · Enter confirm', '↑↓ 选择 · Enter 确认'],
  thinkingNavHint: ['↑↓ model · ←→ effort · Enter confirm', '↑↓ 模型 · ←→ 思考 · Enter 确认'],
  shiftHint: ['Shift temp', 'Shift 临时'],
  shiftHintDetail: ['Shift+click or press Shift+Enter to use this model for the next turn only.', '按住 Shift 点击或按 Shift+Enter，仅下一轮生效。'],
  emptyCatalog: ['No models available; configure a provider key in Models & credentials first', '暂无可用模型；请先在「模型与凭据」配置供应商密钥'],
  openModelsCenter: ['Configure models', '前往配置模型'],
  noMatches: ['No matching models', '没有匹配的模型'],
  thinkingHeader: ['Thinking level', '思考档位'],
  rowDefaultTitle: ['Use {model} (thinking level follows the default)', '使用 {model}（思考档位跟随默认）'],
  levelChipTitle: ['Use {model} · thinking {level}', '使用 {model} · 思考 {level}'],
  catalogUnavailable: ['Model catalog unavailable', '模型目录不可用'],
  catalogPartialFailure: ['Some provider catalog refreshes failed', '部分供应商目录刷新失败'],
  catalogRefreshed: ['Model catalog refreshed', '已刷新模型目录'],
  catalogRefreshCancelled: ['Model catalog refresh was cancelled; retry.', '模型目录刷新已取消，请重试。'],
  catalogRefreshFailed: ['Failed to refresh model catalog', '刷新模型目录失败'],
} as const

type ModelPickerFullCopy = ScopedCopyStrings<typeof MODEL_PICKER_COPY_ENTRIES>
type ModelPickerOptionalCopyKey =
  | 'defaultModeLabel' | 'nextTurnModeLabel' | 'nextTurnModeHint' | 'sessionModeHint'
  | 'tempOverrideBadge' | 'sessionPresetBadge' | 'clearNextTurnLabel' | 'clearStagedSessionLabel'
  | 'modeBarAria' | 'openModelsCenter' | 'nextTurnShortcutHint' | 'thinkingNavHint' | 'shiftHint' | 'shiftHintDetail'

export type ModelPickerControlCopy =
  Omit<ModelPickerFullCopy, ModelPickerOptionalCopyKey> & Partial<Pick<ModelPickerFullCopy, ModelPickerOptionalCopyKey>>

export const MODEL_PICKER_COPY = createScopedCopy<typeof MODEL_PICKER_COPY_ENTRIES, ModelPickerFullCopy, Partial<ModelPickerControlCopy>>(
  MODEL_PICKER_COPY_ENTRIES,
)
export const DEFAULT_MODEL_PICKER_COPY: Readonly<ModelPickerControlCopy> = MODEL_PICKER_COPY.en
export const ZH_CN_MODEL_PICKER_COPY: Readonly<ModelPickerControlCopy> = MODEL_PICKER_COPY.zhCN
export const resolveModelPickerCopy = (locale: HelmxLocale): ModelPickerControlCopy => MODEL_PICKER_COPY.resolve(locale)
export const formatModelPickerCopy = formatCopyTemplate

type ModelCatalogRefreshCopy = Pick<ModelPickerControlCopy, 'catalogPartialFailure' | 'catalogRefreshed' | 'catalogRefreshFailed' | 'catalogRefreshCancelled'>

export function modelCatalogRefreshNotice(
  result: Pick<ModelProvidersRefreshResult, 'aborted' | 'errors' | 'providers' | 'providerCatalog'>,
  copy: ModelCatalogRefreshCopy,
): { level: UiNoticeLevel; title: string; body?: string } {
  const failures = Object.entries(result.errors)
  const body = failures.map(([provider, error]) => `${provider}: ${error}`).join('\n')
  if (result.aborted) return { level: 'error', title: copy.catalogRefreshCancelled, body: body || undefined }
  if (failures.length === 0) return { level: 'success', title: copy.catalogRefreshed }
  const requested = result.providers.length > 0 ? result.providers : result.providerCatalog.filter(({ dynamic }) => dynamic).map(({ id }) => id)
  return requested.some((id) => !Object.hasOwn(result.errors, id))
    ? { level: 'warning', title: copy.catalogPartialFailure, body }
    : { level: 'error', title: copy.catalogRefreshFailed, body }
}

export interface ModelPickerNextTurnMode {
  model?: string
  thinkingLevel?: string
  scope?: PromptModelScope
  disabled?: boolean
  busy?: boolean
  onChange: (override: { model?: string; thinkingLevel?: string } | null) => void
}
export interface ModelPickerPresetScopeMode { scope: PromptModelScope; onScopeChange: (scope: PromptModelScope) => void }
export interface ModelPickerInitialMode { enabled?: boolean; defaultModel?: string; onChange?: (model: string | null) => void }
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
  excludeAgentTurnModels?: boolean
  disabled?: boolean
  pending?: boolean
  onNotice?: (message: string, tone: UiNoticeLevel, body?: string) => void
  onApply: (model: string, thinkingLevel: string | null) => void | Promise<void>
  onResetDefault?: () => void | Promise<void>
  onCatalogRefreshed?: () => void | Promise<void>
  onOpenModelsCenter?: () => void
  onReturnFocus?: () => boolean | void
}

export const isAgentTurnModelEntry = (model: Pick<HostModelEntry, 'executionMode'> | undefined): boolean =>
  model?.executionMode === 'agent_turn'

export const isAgentTurnTierEntry = (
  tier: Pick<ModelTierCatalogEntry, 'model' | 'executionMode'> | undefined,
  modelsById: ReadonlyMap<string, Pick<HostModelEntry, 'executionMode'>>,
): boolean =>
  tier !== undefined && (tier.executionMode === 'agent_turn' || modelsById.get(tier.model)?.executionMode === 'agent_turn')

export const EMPTY_TIERS: ReadonlyArray<ModelTierCatalogEntry> = []
export const EMPTY_MODELS: ReadonlyArray<HostModelEntry> = []

const CLOSED_CATALOG = {
  filteredTiers: EMPTY_TIERS,
  filteredModels: EMPTY_MODELS,
  navItems: [] as ReadonlyArray<{ id: string }>,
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
) {
  if (!open) return CLOSED_CATALOG
  const q = query.toLowerCase()
  const modelsById = new Map(models.map((m) => [m.id, m]))
  const eligibleTiers = excludeAgentTurnModels ? rawTiers.filter((t) => !isAgentTurnTierEntry(t, modelsById)) : rawTiers
  const eligibleModels = excludeAgentTurnModels ? models.filter((m) => !isAgentTurnModelEntry(m)) : models
  const filteredTiers = eligibleTiers.filter(
    (t) =>
      t.available && t.disabled !== true &&
      (q === '' || `${MODEL_TIER_PREFIX}/${t.id}`.toLowerCase().includes(q) || t.model.toLowerCase().includes(q) || (t.description?.toLowerCase().includes(q) ?? false)),
  )
  const filteredModels = eligibleModels.filter((m) => m.available && m.disabled !== true && m.id.toLowerCase().includes(q))
  const navItems = [
    ...filteredTiers.map((t) => ({ id: `${MODEL_TIER_PREFIX}/${t.id}` })),
    ...filteredModels.map((m) => ({ id: m.id })),
  ]
  return {
    filteredTiers,
    filteredModels,
    navItems,
    syncKey: `${query}\0${navItems.map((i) => i.id).join('|')}`,
    initialActiveIndex: initialModelActiveIndex(navItems, query),
    allUnavailable:
      eligibleModels.every((m) => !m.available || m.disabled === true) &&
      eligibleTiers.every((t) => !t.available || t.disabled === true),
  }
}

export function useModelPickerState(
  props: ModelPickerControlProps,
  catalog: HostModelsSlice | undefined,
  host: PluginClientModelsPort,
  copy: ModelPickerFullCopy,
) {
  const {
    fallbackPanel = 'primary', open: openProp, onOpenChange, enableShortcut = true,
    nextTurnMode, presetScopeMode, initialMode, showThinkingLevels = true, allowTiers = true,
    excludeAgentTurnModels = false, disabled = false, pending = false,
    onNotice, onApply, onResetDefault, onCatalogRefreshed,
  } = props

  const models = catalog?.models ?? EMPTY_MODELS
  const stagedNextTurnModel = nextTurnMode?.model || undefined
  const stagedNextTurnThinking = nextTurnMode?.thinkingLevel || undefined
  const hasStagedNextTurn = nextTurnMode !== undefined && (stagedNextTurnModel !== undefined || stagedNextTurnThinking !== undefined)
  const isNextTurnDisabled = nextTurnMode?.disabled === true || nextTurnMode?.busy === true

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [pickerScope, setPickerScope] = useState<'default' | 'nextTurn'>('default')
  const activeNextTurnTab = nextTurnMode !== undefined && pickerScope === 'nextTurn'
  const defaultOpenScope: 'default' | 'nextTurn' =
    hasStagedNextTurn && !isNextTurnDisabled && (nextTurnMode?.scope ?? 'nextTurn') !== 'session' ? 'nextTurn' : 'default'
  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen
  const openRef = useLatest(open)

  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      const resolved = typeof next === 'function' ? next(openRef.current) : next
      if (!resolved) setPickerScope('default')
      if (!isControlled) setUncontrolledOpen(resolved)
      onOpenChange?.(resolved)
    },
    [isControlled, onOpenChange, openRef],
  )

  const handlePopoverOpenChange = useCallback(
    (nextOpen: boolean): void => {
      setPickerScope(nextOpen ? defaultOpenScope : 'default')
      setOpen(nextOpen)
    },
    [defaultOpenScope, setOpen],
  )

  const refreshReq = useAsyncRequest()
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const itemRefs = useRef<Array<HTMLElement | null>>([])
  const interactedOutsideRef = useRef(false)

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
    if (open && pickerScope === 'nextTurn' && (nextTurnMode === undefined || isNextTurnDisabled)) setOpen(false)
  }, [open, pickerScope, nextTurnMode, isNextTurnDisabled, setOpen])

  const rawTiers = useMemo(() => (allowTiers ? (catalog?.modelTiers ?? EMPTY_TIERS) : EMPTY_TIERS), [allowTiers, catalog?.modelTiers])
  const filtered = useMemo(
    () => filterModelPickerCatalog(open, query, rawTiers, models, excludeAgentTurnModels),
    [open, query, rawTiers, models, excludeAgentTurnModels],
  )
  const [activeIndex, setActiveIndex] = useState(-1)
  const [activeLevelIndex, setActiveLevelIndex] = useState(-1)
  const skipNextScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()
  const navCountRef = useRef(filtered.navItems.length)
  navCountRef.current = filtered.navItems.length

  useEffect(() => {
    setQuery(''); setActiveLevelIndex(-1)
    if (open) interactedOutsideRef.current = false
    else hoverGuard.unlock()
  }, [open, hoverGuard])
  useEffect(() => {
    skipNextScrollRef.current = false
    hoverGuard.unlock()
    setActiveIndex(filtered.syncKey === '' ? -1 : filtered.initialActiveIndex)
    setActiveLevelIndex(-1)
  }, [filtered.syncKey, filtered.initialActiveIndex, hoverGuard])
  useEffect(() => {
    if (skipNextScrollRef.current) { skipNextScrollRef.current = false; return }
    if (open && activeIndex >= 0) scrollListItemIntoView(itemRefs.current[activeIndex])
  }, [open, activeIndex])

  const hoverItem = useCallback((idx: number, event?: ListHoverPointerEvent): void => {
    if (!hoverGuard.allowHover(event)) return
    skipNextScrollRef.current = true
    setActiveIndex(idx)
    setActiveLevelIndex(-1)
  }, [hoverGuard])

  const refreshCatalog = async (): Promise<void> => {
    if (host.refreshModels === undefined) return
    const { gen, isCurrent } = refreshReq.start()
    try {
      const res = await host.refreshModels()
      if (!isCurrent()) return
      await onCatalogRefreshed?.()
      if (!isCurrent()) return
      const notice = modelCatalogRefreshNotice(res, copy)
      onNotice?.(notice.title, notice.level, notice.body)
    } catch (err) {
      if (isCurrent()) onNotice?.(copy.catalogRefreshFailed, 'error', formatErrorMessage(err))
    } finally {
      refreshReq.finish(gen)
    }
  }

  const commitSelection = (model: string | null, level: string | null, asNextTurn = activeNextTurnTab): void => {
    if (asNextTurn && (nextTurnMode === undefined || isNextTurnDisabled)) return
    setOpen(false)
    if (asNextTurn && nextTurnMode !== undefined) {
      nextTurnMode.onChange(model === null ? null : { model, ...(level !== null && level !== '' ? { thinkingLevel: level } : {}) })
      return
    }
    if (initialMode?.enabled) initialMode.onChange?.(model)
    if (model === null) void onResetDefault?.()
    else void onApply(model, level)
  }

  const applySelection = (model: string | undefined, level: string | null, temporary = false): void => {
    if (model) commitSelection(model, level, activeNextTurnTab || temporary)
  }
  const openNextTurnPicker = (): void => {
    setPickerScope('nextTurn')
    setOpen(true)
  }
  const resetDefault = (): void => commitSelection(null, null)
  const setItemRef = useCallback((index: number, node: HTMLElement | null): void => { itemRefs.current[index] = node }, [])

  const activeModelLevels = (): ReadonlyArray<string> | null => {
    if (!showThinkingLevels || activeIndex < filtered.filteredTiers.length) return null
    const levels = filtered.filteredModels[activeIndex - filtered.filteredTiers.length]?.thinkingLevels ?? ['off']
    return levels.some((l) => l !== 'off') ? levels : null
  }

  const handlePopoverKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent?.isComposing === true || event.keyCode === 229) return
    const temporary = event.shiftKey && nextTurnMode !== undefined && presetScopeMode === undefined
    if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && (!temporary || event.key !== 'Enter'))) return
    const target = event.target instanceof HTMLElement ? event.target : null
    const inModeBar = target?.closest('.composer-model-mode-bar') != null
    const onOutsideButton =
      target instanceof HTMLButtonElement &&
      !target.classList.contains('composer-model-row-main') &&
      !target.classList.contains('composer-model-level-chip')

    const lockHoverForKeyboard = (): void => {
      hoverGuard.lock((target) => {
        if (!(target instanceof Node)) return
        const len = navCountRef.current
        for (let i = 0; i < len; i += 1) {
          const el = itemRefs.current[i]
          if (el !== null && el !== undefined && el.isConnected && el.contains(target)) {
            skipNextScrollRef.current = true
            setActiveIndex(i)
            setActiveLevelIndex(-1)
            return
          }
        }
      })
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (filtered.navItems.length === 0) return
      event.preventDefault()
      skipNextScrollRef.current = false
      lockHoverForKeyboard()
      setActiveIndex((prev) => stepActiveIndex(prev, filtered.navItems.length, event.key === 'ArrowDown' ? 1 : -1))
      setActiveLevelIndex(-1)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (inModeBar || filtered.navItems.length === 0) return
      event.preventDefault()
      skipNextScrollRef.current = false
      lockHoverForKeyboard()
      setActiveIndex(event.key === 'Home' ? 0 : filtered.navItems.length - 1)
      setActiveLevelIndex(-1)
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const levels = inModeBar ? null : activeModelLevels()
      if (levels === null) return
      if (target !== null && target === searchInputRef.current && query !== '' && activeLevelIndex < 0) {
        const input = searchInputRef.current
        const atEnd = input !== null && input.selectionStart === input.value.length && input.selectionEnd === input.value.length
        if (!(event.key === 'ArrowRight' && atEnd)) return
      }
      event.preventDefault()
      event.stopPropagation()
      setActiveLevelIndex((prev) => stepActiveIndex(prev, levels.length, event.key === 'ArrowRight' ? 1 : -1))
      return
    }
    if (event.key === 'Enter' && !inModeBar && !onOutsideButton) {
      const chosen = filtered.navItems[activeIndex]
      if (chosen === undefined) return
      event.preventDefault()
      event.stopPropagation()
      const levels = activeLevelIndex >= 0 ? activeModelLevels() : null
      applySelection(chosen.id, levels?.[activeLevelIndex] ?? null, temporary)
    }
  }

  return {
    open, setOpen, handlePopoverOpenChange, setPickerScope,
    activeNextTurnTab, hasStagedNextTurn, stagedNextTurnModel, stagedNextTurnThinking, isNextTurnDisabled,
    refreshing: refreshReq.loading, query, setQuery, activeIndex, setActiveIndex, hoverItem, activeLevelIndex, setActiveLevelIndex,
    filtered, rootRef, contentRef, searchInputRef, interactedOutsideRef, setItemRef,
    refreshCatalog, applySelection, openNextTurnPicker, resetDefault, handlePopoverKeyDown,
  }
}
