import { Fragment, useMemo, type ReactNode } from 'react'
import { MODEL_TIER_PREFIX, type HostModelEntry, type ModelTierCatalogEntry } from '@helmx/protocol/browser'
import { Button, HelmxIcon, PopoverHeader } from '@helmx/ui'
import {
  DEFAULT_MODEL_PICKER_COPY,
  formatModelPickerCopy,
  formatModelRowDisplay,
  formatModelShortName,
  resolveEffectiveThinkingLevel,
  type ModelPickerControlCopy,
} from '../model-picker-model.js'
import type { ModelPickerFilteredCatalog } from './types.js'

export interface ModelPickerTierRowProps {
  tier: ModelTierCatalogEntry
  index: number
  isActive: boolean
  isCurrent: boolean
  disabled: boolean
  perModelThinkingLevel?: string
  targetModelLevels?: ReadonlyArray<string>
  copy: ModelPickerControlCopy
  setItemRef: (index: number, node: HTMLElement | null) => void
  onHover: (index: number) => void
  onSelect: (modelId: string, level: string | null) => void
}

export function ModelPickerTierRow({
  tier,
  index,
  isActive,
  isCurrent,
  disabled,
  perModelThinkingLevel,
  targetModelLevels,
  copy,
  setItemRef,
  onHover,
  onSelect,
}: ModelPickerTierRowProps): ReactNode {
  const tierRef = `${MODEL_TIER_PREFIX}/${tier.id}`
  const targetShort = formatModelShortName(tier.model)
  // The badge shows the level the kernel will actually run for this tier:
  // tier preset > per-model default, converged the way the kernel clamps.
  const rawTierLevel =
    tier.thinkingLevel !== undefined && tier.thinkingLevel !== ''
      ? tier.thinkingLevel
      : (perModelThinkingLevel ?? '').trim()
  const effectiveTierLevels = tier.thinkingLevels ?? targetModelLevels
  const tierSupportsThinking =
    effectiveTierLevels === undefined || effectiveTierLevels.some((level) => level !== 'off')
  const tierPresetBadge =
    rawTierLevel !== '' && tierSupportsThinking
      ? resolveEffectiveThinkingLevel(effectiveTierLevels ?? [rawTierLevel], rawTierLevel)
      : ''
  const titleModel = tier.model
  const hasDisplayLabel = tier.displayLabel !== undefined && tier.displayLabel !== ''
  const primaryLabel = hasDisplayLabel ? tier.displayLabel! : tierRef
  const detailText =
    tier.displayDetail !== undefined && tier.displayDetail !== '' ? tier.displayDetail : `· ${targetShort}`
  const iconName = tier.displayGroup === 'orchestrator' ? 'git-pull-request' : 'layers'
  const hasDisplayGroup = tier.displayGroup !== undefined && tier.displayGroup !== ''
  const subtitle = tier.description || (hasDisplayGroup ? tierRef : titleModel)

  return (
    <div
      ref={(node) => setItemRef(index, node)}
      data-current={isCurrent ? 'true' : undefined}
      className={`popover-item composer-model-row${isActive ? ' popover-item-active' : ''}`}
      onMouseEnter={() => onHover(index)}
    >
      <button
        type="button"
        className="composer-model-row-main"
        title={formatModelPickerCopy(copy.tierRowTitle, { tier: tierRef, model: titleModel })}
        disabled={disabled}
        aria-current={isCurrent ? 'true' : undefined}
        onClick={() => onSelect(tierRef, null)}
      >
        <span className="composer-model-row-name-line">
          <HelmxIcon name={iconName} size={12} className="composer-model-tier-icon" />
          <span className={hasDisplayLabel ? 'composer-model-row-name' : 'mono composer-model-row-name'}>
            {primaryLabel}
          </span>
          <span className="popover-item-meta">{detailText}</span>
          {isCurrent ? <HelmxIcon name="check" size={12} className="composer-model-row-check" /> : null}
        </span>
        <span className="popover-item-meta composer-model-row-source">{subtitle}</span>
      </button>
      {tierPresetBadge !== '' ? (
        <span className="badge badge-neutral">{tierPresetBadge}</span>
      ) : null}
    </div>
  )
}

export interface ModelPickerModelRowProps {
  model: HostModelEntry
  index: number
  isActive: boolean
  isCurrent: boolean
  activeThinkingLevel: string
  showThinkingLevels: boolean
  disabled: boolean
  copy: ModelPickerControlCopy
  setItemRef: (index: number, node: HTMLElement | null) => void
  onHover: (index: number) => void
  onSelect: (modelId: string, level: string | null) => void
}

export function ModelPickerModelRow({
  model,
  index,
  isActive,
  isCurrent,
  activeThinkingLevel,
  showThinkingLevels,
  disabled,
  copy,
  setItemRef,
  onHover,
  onSelect,
}: ModelPickerModelRowProps): ReactNode {
  const levels = model.thinkingLevels ?? ['off']
  const rowSupportsThinking = showThinkingLevels && levels.some((level) => level !== 'off')
  // Level highlight only for the effective model's row: for other
  // models the default chain resolves server-side.
  const activeRowLevel = isCurrent ? resolveEffectiveThinkingLevel(levels, activeThinkingLevel) : ''
  const display = formatModelRowDisplay(model)

  return (
    <div
      ref={(node) => setItemRef(index, node)}
      data-current={isCurrent ? 'true' : undefined}
      className={`popover-item composer-model-row${isActive ? ' popover-item-active' : ''}`}
      onMouseEnter={() => onHover(index)}
    >
      <button
        type="button"
        className="composer-model-row-main"
        title={formatModelPickerCopy(copy.rowDefaultTitle, { model: model.id })}
        disabled={disabled}
        aria-current={isCurrent ? 'true' : undefined}
        onClick={() => onSelect(model.id, null)}
      >
        <span className="composer-model-row-name-line">
          <span className="mono composer-model-row-name">{display.name}</span>
          {isCurrent ? <HelmxIcon name="check" size={12} className="composer-model-row-check" /> : null}
        </span>
        <span className="popover-item-meta composer-model-row-source">{display.source}</span>
      </button>
      {rowSupportsThinking ? (
        <span className="segmented-control composer-model-row-levels" role="group" aria-label={copy.thinkingHeader}>
          {levels.map((level) => (
            <button
              key={level}
              type="button"
              className="segmented-control-btn composer-model-level-chip"
              disabled={disabled}
              aria-pressed={isCurrent && level === activeRowLevel ? 'true' : undefined}
              title={formatModelPickerCopy(copy.levelChipTitle, { model: model.id, level })}
              onClick={() => onSelect(model.id, level)}
            >
              {level}
            </button>
          ))}
        </span>
      ) : null}
    </div>
  )
}

export interface ModelPickerEmptyStateProps {
  catalogUnknown: boolean
  allUnavailable: boolean
  hasItems: boolean
  copy: ModelPickerControlCopy
  onOpenModelsCenter?: () => void
  onClosePopover: () => void
}

export function ModelPickerEmptyState({
  catalogUnknown,
  allUnavailable,
  hasItems,
  copy,
  onOpenModelsCenter,
  onClosePopover,
}: ModelPickerEmptyStateProps): ReactNode {
  if (catalogUnknown) {
    return <div className="popover-item composer-model-empty">{copy.catalogUnavailable}</div>
  }
  if (allUnavailable) {
    return (
      <div className="popover-item composer-model-empty">
        <span>{copy.emptyCatalog}</span>
        {onOpenModelsCenter !== undefined ? (
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              onClosePopover()
              onOpenModelsCenter()
            }}
          >
            {copy.openModelsCenter}
          </Button>
        ) : null}
      </div>
    )
  }
  if (!hasItems) {
    return <div className="popover-item composer-model-empty">{copy.noMatches}</div>
  }
  return null
}

export interface ModelPickerCatalogListProps {
  filtered: ModelPickerFilteredCatalog
  models: ReadonlyArray<HostModelEntry>
  modelThinkingLevels?: Readonly<Record<string, string>>
  catalogUnknown: boolean
  activeIndex: number
  listEffectiveModel: string | undefined
  listActiveThinkingLevel: string
  showThinkingLevels: boolean
  disabled: boolean
  copy: ModelPickerControlCopy
  setItemRef: (index: number, node: HTMLElement | null) => void
  onActiveIndexChange: (index: number) => void
  onSelect: (modelId: string, level: string | null) => void
  onOpenModelsCenter?: () => void
  onClosePopover: () => void
}

export function ModelPickerCatalogList({
  filtered,
  models,
  modelThinkingLevels,
  catalogUnknown,
  activeIndex,
  listEffectiveModel,
  listActiveThinkingLevel,
  showThinkingLevels,
  disabled,
  copy,
  setItemRef,
  onActiveIndexChange,
  onSelect,
  onOpenModelsCenter,
  onClosePopover,
}: ModelPickerCatalogListProps): ReactNode {
  const modelLevelsById = useMemo(() => {
    const map = new Map<string, ReadonlyArray<string>>()
    for (const model of models) {
      if (model.thinkingLevels !== undefined) {
        map.set(model.id, model.thinkingLevels)
      }
    }
    return map
  }, [models])

  let runningTierIndex = 0
  return (
    <div className="composer-model-scroll" onMouseLeave={() => onActiveIndexChange(-1)}>
      {filtered.groupedTiers.map(({ group, tiers }) => {
        const groupOffset = runningTierIndex
        runningTierIndex += tiers.length
        const groupLabel =
          copy.tierGroupLabels?.[group] ??
          DEFAULT_MODEL_PICKER_COPY.tierGroupLabels?.[group] ??
          group
        return (
          <Fragment key={`tier-group-${group}`}>
            <PopoverHeader>
              <span>{groupLabel}</span>
            </PopoverHeader>
            {tiers.map((tier, tierIdx) => {
              const idx = groupOffset + tierIdx
              return (
                <ModelPickerTierRow
                  key={`${MODEL_TIER_PREFIX}/${tier.id}`}
                  tier={tier}
                  index={idx}
                  isActive={idx === activeIndex}
                  isCurrent={`${MODEL_TIER_PREFIX}/${tier.id}` === listEffectiveModel}
                  disabled={disabled}
                  perModelThinkingLevel={modelThinkingLevels?.[tier.model]}
                  targetModelLevels={modelLevelsById.get(tier.model)}
                  copy={copy}
                  setItemRef={setItemRef}
                  onHover={onActiveIndexChange}
                  onSelect={onSelect}
                />
              )
            })}
          </Fragment>
        )
      })}
      {filtered.ungroupedTiers.length > 0 ? (
        <>
          <PopoverHeader>
            <span>{copy.tiersHeader}</span>
          </PopoverHeader>
          {filtered.ungroupedTiers.map((tier, idx) => {
            const navIndex = filtered.filteredTiers.length - filtered.ungroupedTiers.length + idx
            return (
              <ModelPickerTierRow
                key={`${MODEL_TIER_PREFIX}/${tier.id}`}
                tier={tier}
                index={navIndex}
                isActive={navIndex === activeIndex}
                isCurrent={`${MODEL_TIER_PREFIX}/${tier.id}` === listEffectiveModel}
                disabled={disabled}
                perModelThinkingLevel={modelThinkingLevels?.[tier.model]}
                targetModelLevels={modelLevelsById.get(tier.model)}
                copy={copy}
                setItemRef={setItemRef}
                onHover={onActiveIndexChange}
                onSelect={onSelect}
              />
            )
          })}
        </>
      ) : null}
      <PopoverHeader>
        <span>{copy.listHeader}</span>
      </PopoverHeader>
      {filtered.filteredModels.map((model, modelIdx) => {
        const idx = filtered.filteredTiers.length + modelIdx
        return (
          <ModelPickerModelRow
            key={model.id}
            model={model}
            index={idx}
            isActive={idx === activeIndex}
            isCurrent={model.id === listEffectiveModel}
            activeThinkingLevel={listActiveThinkingLevel}
            showThinkingLevels={showThinkingLevels}
            disabled={disabled}
            copy={copy}
            setItemRef={setItemRef}
            onHover={onActiveIndexChange}
            onSelect={onSelect}
          />
        )
      })}
      <ModelPickerEmptyState
        catalogUnknown={catalogUnknown}
        allUnavailable={filtered.allUnavailable}
        hasItems={filtered.navItems.length > 0}
        copy={copy}
        onOpenModelsCenter={onOpenModelsCenter}
        onClosePopover={onClosePopover}
      />
    </div>
  )
}
