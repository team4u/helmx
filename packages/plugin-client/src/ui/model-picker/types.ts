import type { ReactNode } from 'react'
import type { HostModelEntry, ModelTierCatalogEntry, PromptModelScope } from '@helmx/protocol/browser'
import type { HelmxPanel, ModelPickerControlCopy } from '../model-picker-model.js'

export interface ModelPickerNextTurnMode {
  /** Staged model (`'provider/modelId'` or `'tier/<id>'`), when set. */
  model?: string
  /** Staged thinking level, when set. */
  thinkingLevel?: string
  /** Scope for the staged override (`'nextTurn'` default, or `'session'` for staged multi-turn switch). */
  scope?: PromptModelScope
  /** Disable staging an override. */
  disabled?: boolean
  /** Disable staging an override while conversation is actively working/blocked. */
  busy?: boolean
  /** Called when user stages `{ model?, thinkingLevel? }` or clears (`null`). */
  onChange: (override: { model?: string; thinkingLevel?: string } | null) => void
}

export interface ModelPickerPresetScopeMode {
  scope: PromptModelScope
  onScopeChange: (scope: PromptModelScope) => void
}

export interface ModelPickerInitialMode {
  /** Standby initial-model mode active. */
  enabled?: boolean
  /** Fallback default model displayed when no explicit draft/effective model is selected. */
  defaultModel?: string
  /** Optional callback invoked alongside apply/reset when standby changes its draft model. */
  onChange?: (model: string | null) => void
}

export type ModelPickerVariant = 'composer' | 'field'
export type ModelPickerSize = 'sm' | 'md'

export interface ModelPickerControlProps {
  /** Currently effective model id (button label, capability lookup, initial highlight unless `effectiveTierRef` names the tier it was resolved from). */
  effectiveModel: string | undefined
  /**
   * When `effectiveModel` was resolved from a `tier/<id>` selection, the tier ref the user chose.
   * The trigger label always shows the concrete `effectiveModel`; this ref only marks the tier row
   * as current in the list instead of the resolved concrete model row.
   */
  effectiveTierRef?: string
  /**
   * The thinking level to display, converged against the model's supported list.
   * Empty = no level to show for a concrete model; for a selected `tier/<id>` the
   * tier's own preset is used. Default-chain consumers (global default / Profile
   * binding) pass the chain result from `resolveDefaultChainThinkingLevel`; an
   * explicit conversation override is passed as-is.
   */
  activeThinkingLevel: string
  /**
   * Trigger visual variant:
   * - `'composer'` (default): compact ghost trigger for composer bars;
   * - `'field'`: full-width bordered form trigger matching `<Select>` (32px `md` / 28px `sm`)
   *   and automatically wiring to enclosing `<Field>` via `FieldContext`.
   */
  variant?: ModelPickerVariant
  /** Control height tier for `variant="field"` (default `'md'`: 32px; `'sm'`: 28px). */
  size?: ModelPickerSize
  /** Marks the trigger invalid (`aria-invalid="true"`) with error border styling. */
  invalid?: boolean
  /** Extra class name appended to the root container. */
  className?: string
  /** Panel fallback when no `[data-helmx-panel]` ancestor exists. */
  fallbackPanel?: HelmxPanel
  /** Copy for the clear-override button (label and title). */
  resetLabel?: string
  resetTitle?: string
  /** Trigger button title and disabled state. */
  buttonTitle?: string
  /** Optional trigger button id / aria-label / unset placeholder (defaults to composer label). */
  buttonId?: string
  buttonAriaLabel?: string
  placeholderLabel?: string
  /** Control-internal display copy (defaults to English; hosts pass localized strings). */
  copy?: Partial<ModelPickerControlCopy>
  /** Popover placement side. */
  popoverSide?: 'top' | 'bottom'
  /** Optional controlled open state; omit for uncontrolled behavior. */
  open?: boolean
  /** Optional open-state change callback (works in both controlled and uncontrolled modes). */
  onOpenChange?: (open: boolean) => void
  /** Show the top "reset to default" item inside the popover (default `true`). */
  showResetDefault?: boolean
  /**
   * Optional custom trigger renderer. Return `null` to mount a non-focusable
   * zero-width PopoverAnchor instead of a trigger button.
   */
  renderTrigger?: (state: { open: boolean; disabled: boolean; pending: boolean }) => ReactNode
  /** Enable the host Ctrl+L panel shortcut toggle. */
  enableShortcut?: boolean
  /** Built-in one-turn local draft mode (`Temp` toggle inside the popover and indicator on trigger). */
  nextTurnMode?: ModelPickerNextTurnMode
  /** Single-layer preset scope switcher (`[Session | Temp]` header toggle for starter/template editors). */
  presetScopeMode?: ModelPickerPresetScopeMode
  /**
   * Marks an active server-side transient runtime model override.
   * Renders the unified inline temporary badge inside the trigger button (no
   * staged-draft background fill or clear button; composer variant only).
   */
  runtimeOverride?: boolean
  /** Optional standby initial-model configuration mode. */
  initialMode?: ModelPickerInitialMode
  /** Hide inline thinking-level chips (plain model-id config fields, e.g. plugin config format:'model'). */
  showThinkingLevels?: boolean
  /** Include mounted runtime model tiers (`tier/<id>`) at the top of the picker (default `true`; pass `false` when selecting concrete models only). */
  allowTiers?: boolean
  disabled?: boolean
  pending?: boolean
  /**
   * Notice channel for catalog refresh outcomes. Absent = no toast (the
   * refresh action itself still runs and surfaces nothing silently fake);
   * hosts pass their notification pipeline here.
   */
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
  /** Apply the candidate model; thinkingLevel null = follow the default chain. */
  onApply: (model: string, thinkingLevel: string | null) => void | Promise<void>
  onResetDefault?: () => void | Promise<void>
  onCatalogRefreshed?: () => void | Promise<void>
  /** Optional callback to open Models & credentials when the catalog has zero usable models. */
  onOpenModelsCenter?: () => void
  /**
   * Optional callback invoked when the picker closes via keyboard or selection
   * (not outside click). Return `true` after moving focus explicitly to prevent
   * Radix from restoring focus to the trigger button.
   */
  onReturnFocus?: () => boolean | void
}

export interface ModelPickerFilteredCatalog {
  filteredTiers: ReadonlyArray<ModelTierCatalogEntry>
  filteredModels: ReadonlyArray<HostModelEntry>
  navItems: ReadonlyArray<{ id: string }>
  syncKey: string
  initialActiveIndex: number
  allUnavailable: boolean
}
