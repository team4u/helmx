/**
 * Shared presentation primitives across the 6 System Centers (Fast Refresh safe: components & types only).
 */
import type * as React from 'react'
import type { PromptModelScope } from '@helmx/protocol/browser'
import { ModelPickerControl, useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import {
  Button,
  Callout,
  CopyButton,
  HelmxIcon,
  SegmentedControl,
  Stack,
  TabCount,
  type ButtonProps,
  type CalloutProps,
  type HelmxIconName,
} from '@helmx/ui'
import { useModelPickerControlAdapter } from '../conversation/model-picker-adapter.js'

export interface SectionTitleProps { icon: HelmxIconName; label: React.ReactNode; size?: number }
export function SectionTitle({ icon, label, size = 13 }: SectionTitleProps): React.JSX.Element {
  return (
    <Stack direction="horizontal" gap="xs" align="center" inline>
      <HelmxIcon name={icon} size={size} />
      <span>{label}</span>
    </Stack>
  )
}

export interface StatusCalloutProps {
  tone: NonNullable<CalloutProps['tone']>
  title?: string
  role?: 'alert' | 'status' | 'note'
  selectable?: boolean
  breakWord?: boolean
  textClassName?: string
  action?: React.ReactNode
  children: React.ReactNode
}

export function StatusCallout({
  tone, title, role, selectable = false, breakWord = false, textClassName, action, children,
}: StatusCalloutProps): React.JSX.Element {
  const cls = [
    'callout-text',
    selectable && 'selectable',
    breakWord && 'break-word',
    textClassName,
  ]
    .filter(Boolean)
    .join(' ')
  const text = <span className={cls} role={role ?? (tone === 'err' ? 'alert' : undefined)}>{children}</span>
  return (
    <Callout tone={tone} title={title}>
      {action !== undefined ? (
        <Stack direction="horizontal" gap="sm" align="center" wrap>{text}{action}</Stack>
      ) : (
        text
      )}
    </Callout>
  )
}

export interface ToolbarActionProps extends Omit<ButtonProps, 'size' | 'children' | 'icon'> {
  label: React.ReactNode
  icon: HelmxIconName
  /**
   * When provided (boolean), always renders a 12px HelmxIcon so idle and spinning states
   * share the exact same glyph size without jumping. When omitted, passes the bare icon name
   * so Button renders its default 13px icon.
   */
  spin?: boolean
}

export function ToolbarAction({
  label, icon, spin, variant = 'secondary', ...rest
}: ToolbarActionProps): React.JSX.Element {
  const iconProp =
    spin !== undefined ? <HelmxIcon name={icon} size={12} className={spin ? 'spin' : undefined} /> : icon
  return (
    <Button variant={variant} size="sm" icon={iconProp} {...rest}>
      <span className="pane-action-label">{label}</span>
    </Button>
  )
}

export interface CenterTabOption<T extends string = string> {
  value: T
  icon: HelmxIconName
  label: React.ReactNode
  count?: number
  title?: string
}

export interface CenterTabSwitchProps<T extends string = string> {
  ariaLabel: string
  value: T
  onChange: (next: T) => void
  items: ReadonlyArray<CenterTabOption<T>>
  className?: string
  iconSize?: number
}

export function CenterTabSwitch<T extends string = string>({
  ariaLabel, value, onChange, items, className, iconSize = 13,
}: CenterTabSwitchProps<T>): React.JSX.Element {
  return (
    <SegmentedControl
      size="sm"
      className={className}
      aria-label={ariaLabel}
      value={value}
      onValueChange={(next) => onChange(next as T)}
      items={items.map((item) => ({
        value: item.value,
        title: item.title,
        icon: <HelmxIcon name={item.icon} size={iconSize} />,
        label:
          item.count !== undefined ? (
            <>
              <span>{item.label}</span>
              <TabCount>{item.count}</TabCount>
            </>
          ) : (
            <span>{item.label}</span>
          ),
      }))}
    />
  )
}

export interface CenterModelPickerProps {
  buttonId: string
  ariaLabel: string
  placeholder: string
  resetLabel?: string
  model: string
  thinkingLevel?: string
  /** When `'raw'`, displays `thinkingLevel` directly instead of resolving the default chain. */
  chain?: 'conversation' | 'compaction' | 'raw'
  size?: 'sm' | 'md'
  disabled?: boolean
  allowTiers?: boolean
  excludeAgentTurnModels?: boolean
  /** Omit `onOpenModelsCenter` when already rendered inside the Models center (e.g. GlobalDefaultsPanel). */
  omitOpenModelsCenter?: boolean
  presetScopeMode?: { scope: PromptModelScope; onScopeChange: (scope: PromptModelScope) => void }
  onApply: (model: string, level: string | undefined) => void
  onReset: () => void
}

export function CenterModelPicker({
  buttonId, ariaLabel, placeholder, resetLabel, model, thinkingLevel, chain = 'conversation',
  size, disabled, allowTiers, excludeAgentTurnModels, omitOpenModelsCenter = false, presetScopeMode, onApply, onReset,
}: CenterModelPickerProps): React.JSX.Element {
  const hostModels = useHostModels()
  const pickerAdapter = useModelPickerControlAdapter()
  const adapterProps = omitOpenModelsCenter
    ? { copy: pickerAdapter.copy, onNotice: pickerAdapter.onNotice }
    : pickerAdapter
  const activeThinkingLevel =
    chain === 'raw' ? (thinkingLevel ?? '') : resolveDefaultChainThinkingLevel(hostModels, model, thinkingLevel, chain)
  const effectiveReset = resetLabel ?? placeholder
  return (
    <ModelPickerControl
      variant="field"
      size={size}
      buttonId={buttonId}
      buttonAriaLabel={ariaLabel}
      buttonTitle={model || placeholder}
      placeholderLabel={placeholder}
      effectiveModel={model}
      activeThinkingLevel={activeThinkingLevel}
      resetLabel={effectiveReset}
      resetTitle={effectiveReset}
      enableShortcut={false}
      allowTiers={allowTiers}
      excludeAgentTurnModels={excludeAgentTurnModels}
      presetScopeMode={presetScopeMode}
      disabled={disabled}
      {...adapterProps}
      onApply={(nextModel, nextLevel) => onApply(nextModel, nextLevel ?? undefined)}
      onResetDefault={onReset}
    />
  )
}

export function MonoValue({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <span className="mono selectable">{children}</span>
}

export function CopyableCodeRow({ text, label }: { text: string; label?: string }): React.JSX.Element {
  return (
    <Stack direction="horizontal" gap="sm" align="center" wrap>
      <code className="code-box selectable flex-1 mono">{text}</code>
      <CopyButton text={text} label={label} />
    </Stack>
  )
}
