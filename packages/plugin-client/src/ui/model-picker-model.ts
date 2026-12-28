/**
 * Display helpers, popover state hook, and host panel-shortcut
 * listener for `ModelPickerControl` (pure `.ts` module, Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  MODEL_TIER_PREFIX,
  formatModelShortName,
  type HelmxLocale,
  type HostModelEntry,
  type HostModelsSlice,
  type ModelProvidersRefreshResult,
  type ModelTierCatalogEntry,
  type UiNoticeLevel,
  type PromptModelScope,
} from '@helmx/protocol/browser'
import { isImeComposingEvent, useListKeyboardNav } from '@helmx/ui'
import type { PluginClientModelsPort } from '../host-port.js'
import { formatErrorMessage } from '../client-utils.js'
import { useAsyncRequest } from '../internal/hooks.js'
import { usePanelShortcut, type HelmxPanel } from './pane-shortcut.js'
import { createScopedCopy, formatCopyTemplate, type ScopedCopyStrings } from '../internal/scoped-copy.js'

export { formatModelShortName }

export interface ModelRowDisplay { name: string; source: string }

export function formatModelRowDisplay(model: Pick<HostModelEntry, 'provider' | 'modelId' | 'label'>): ModelRowDisplay {
  const provider = model.provider.trim()
  const rawModelId = model.modelId.trim()
  const slashIdx = rawModelId.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < rawModelId.length - 1) {
    const prefix = rawModelId.slice(0, slashIdx)
    return { name: model.label || rawModelId.slice(slashIdx + 1), source: prefix !== '' ? (provider !== '' ? `${provider}/${prefix}` : prefix) : provider }
  }
  return { name: model.label || rawModelId || provider, source: provider }
}

export const initialModelActiveIndex = (models: ReadonlyArray<{ id: string }>, query = ''): number =>
  models.length === 0 ? -1 : query.trim() !== '' ? 0 : -1

export function stepActiveIndex(current: number, length: number, delta: 1 | -1): number {
  if (length <= 0) return -1
  return current < 0 || current >= length ? (delta > 0 ? 0 : length - 1) : (current + delta + length) % length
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
  allowedThinkingLevels?: readonly string[]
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

type PickerRow = HostModelEntry | { id: string; tier: ModelTierCatalogEntry }

export function selectableThinkingLevels(row: PickerRow, enabled: boolean, allowed?: readonly string[]): readonly string[] {
  if (!enabled || 'tier' in row || !row.thinkingLevels?.some(level => level !== 'off')) return []
  return allowed === undefined ? row.thinkingLevels : row.thinkingLevels.filter(level => allowed.includes(level))
}

export function useModelPickerState(
  props: ModelPickerControlProps,
  catalog: HostModelsSlice | undefined,
  host: PluginClientModelsPort,
  copy: ModelPickerFullCopy,
) {
  const {
    fallbackPanel = 'primary', open: openProp, onOpenChange, enableShortcut = true,
    nextTurnMode, presetScopeMode, initialMode, showThinkingLevels = true, allowedThinkingLevels, allowTiers = true,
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

  const setOpen = useCallback((next: boolean): void => {
    if (!next) setPickerScope('default')
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [isControlled, onOpenChange])

  const handlePopoverOpenChange = useCallback((next: boolean): void => {
    if (next) setPickerScope(defaultOpenScope)
    setOpen(next)
  }, [defaultOpenScope, setOpen])

  const refreshReq = useAsyncRequest()
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const interactedOutsideRef = useRef(false)

  usePanelShortcut(rootRef, 'toggle-model-picker', () => {
    if (enableShortcut) handlePopoverOpenChange(!disabled && !pending && !open)
  }, fallbackPanel)

  useEffect(() => {
    if (open && pickerScope === 'nextTurn' && (nextTurnMode === undefined || isNextTurnDisabled)) setOpen(false)
  }, [open, pickerScope, nextTurnMode, isNextTurnDisabled, setOpen])

  const modelsById = useMemo(() => new Map(models.map(model => [model.id, model])), [models])
  const rawTiers = allowTiers ? catalog?.modelTiers ?? EMPTY_TIERS : EMPTY_TIERS
  const { tiers, choices, rows, syncKey, allUnavailable } = useMemo(() => {
    const search = query.toLowerCase()
    const matches = (text?: string) => text?.toLowerCase().includes(search)
    const available = (item: HostModelEntry | ModelTierCatalogEntry) => item.available && item.disabled !== true
    const tiers: Array<{ id: string; tier: ModelTierCatalogEntry }> = []
    const choices: HostModelEntry[] = []
    let allUnavailable = open
    if (open) {
      for (const tier of rawTiers) {
        if (!available(tier) || (excludeAgentTurnModels && isAgentTurnTierEntry(tier, modelsById))) continue
        allUnavailable = false
        const id = `${MODEL_TIER_PREFIX}/${tier.id}`
        if (matches(id) || matches(tier.model) || matches(modelsById.get(tier.model)?.label) || matches(tier.description)) tiers.push({ id, tier })
      }
      for (const model of models) {
        if (!available(model) || (excludeAgentTurnModels && isAgentTurnModelEntry(model))) continue
        allUnavailable = false
        if (matches(model.id) || matches(model.label)) choices.push(model)
      }
    }
    const rows: PickerRow[] = [...tiers, ...choices]
    const syncKey = open ? `${query}\0${rows.map(row => row.id).join('|')}` : ''
    return { tiers, choices, rows, syncKey, allUnavailable }
  }, [open, query, rawTiers, models, modelsById, excludeAgentTurnModels])
  const [activeLevelIndex, setActiveLevelIndex] = useState(-1)
  const { activeIndex, setActiveIndex, hoverIndex: hoverItem, getItemRef, onKeyDown } = useListKeyboardNav({
    count: rows.length,
    enabled: open,
    resetKey: syncKey,
    initialIndex: initialModelActiveIndex(rows, query),
    onHover: () => setActiveLevelIndex(-1),
  })
  useEffect(() => {
    setQuery('')
    if (open) interactedOutsideRef.current = false
  }, [open])
  useEffect(() => { setActiveLevelIndex(-1) }, [syncKey, open])

  const refreshCatalog = async (): Promise<void> => {
    const refresh = host.refreshModels
    if (!refresh) return
    await refreshReq.run(async signal => {
      const result = await refresh.call(host)
      if (!signal.aborted) await onCatalogRefreshed?.()
      return result
    }, result => {
      const notice = modelCatalogRefreshNotice(result, copy)
      onNotice?.(notice.title, notice.level, notice.body)
    }, error => onNotice?.(copy.catalogRefreshFailed, 'error', formatErrorMessage(error)))
  }

  const applySelection = (model: string | null, level: string | null, temporary = false): void => {
    if (model === '') return
    const nextTurn = activeNextTurnTab || temporary
    if (nextTurn && (!nextTurnMode || isNextTurnDisabled)) return
    setOpen(false)
    if (nextTurn && nextTurnMode) {
      nextTurnMode.onChange(model === null ? null : { model, ...(level ? { thinkingLevel: level } : {}) })
      return
    }
    if (initialMode?.enabled) initialMode.onChange?.(model)
    if (model === null) void onResetDefault?.()
    else void onApply(model, level)
  }
  const openNextTurnPicker = (): void => {
    setPickerScope('nextTurn')
    setOpen(true)
  }
  const resetDefault = (): void => applySelection(null, null)

  const active = rows[activeIndex]
  const levels = active ? selectableThinkingLevels(active, showThinkingLevels, allowedThinkingLevels) : []

  const handlePopoverKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (isImeComposingEvent(event)) return
    const temporary = event.shiftKey && nextTurnMode !== undefined && presetScopeMode === undefined
    if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && (!temporary || event.key !== 'Enter'))) return
    const target = event.target instanceof HTMLElement ? event.target : null
    const inModeBar = target?.closest('.composer-model-mode-bar') != null
    const onOutsideButton =
      target instanceof HTMLButtonElement &&
      !target.classList.contains('composer-model-row-main') &&
      !target.classList.contains('composer-model-level-chip')

    const jump = event.key === 'Home' || event.key === 'End'
    if (jump || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if ((jump && inModeBar) || !rows.length) return
      onKeyDown(event)
      setActiveLevelIndex(-1)
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      if (inModeBar || levels.length === 0) return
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
      if (!active) return
      event.preventDefault()
      event.stopPropagation()
      applySelection(active.id, levels[activeLevelIndex] ?? null, temporary)
    }
  }

  return {
    open, setOpen, handlePopoverOpenChange, setPickerScope,
    activeNextTurnTab, hasStagedNextTurn, stagedNextTurnModel, stagedNextTurnThinking, isNextTurnDisabled,
    refreshing: refreshReq.loading, query, setQuery, activeIndex, setActiveIndex, hoverItem, activeLevelIndex, setActiveLevelIndex,
    tiers, choices, rows, allUnavailable, modelsById, rootRef, contentRef, searchInputRef, interactedOutsideRef, getItemRef,
    refreshCatalog, applySelection, openNextTurnPicker, resetDefault, handlePopoverKeyDown,
  }
}
