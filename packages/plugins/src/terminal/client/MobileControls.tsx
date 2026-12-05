/**
 * Mobile ergonomic terminal controls (`MobileControls`):
 * - Quick keybar (`Esc`, `Tab`, `Ctrl`, `Ctrl+C`, arrows with press-and-hold repeat, `Enter`,
 *   plus user-customizable keys persisted via `@helmx/ui` `usePersistedState`);
 * - Scroll-to-bottom button, Text Selection Mode toggle, and optional built-in virtual keyboard;
 * - Customization popover using `@helmx/ui` `<Popover>` + `<Input>` + `<Button>` (zero hand-rolled popovers).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  Field,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverPortal,
  PopoverTrigger,
  Stack,
  usePersistedState,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import {
  DEFAULT_MOBILE_QUICK_KEYS,
  TERMINAL_COPY,
  parsePersistedBoolean,
  parsePersistedMobileKeys,
  type MobileQuickKey,
} from './types.ts'
import { decodeKeySequenceInput, encodeKeySequenceForEdit } from './mobile-helpers.ts'
import { MobileVirtualKeyboard } from './MobileVirtualKeyboard.tsx'

export interface MobileControlsProps {
  disabled?: boolean
  onSendSequence: (sequence: string) => void
  onScrollBottom?: () => void
  onOpenSelectMode?: () => void
  /** Optional externally synced Ctrl latch state. */
  ctrlLatched?: boolean
  onCtrlLatchedChange?: (next: boolean) => void
}

const REPEAT_DELAY_MS = 350
const REPEAT_INTERVAL_MS = 75

export function MobileControls({
  disabled = false,
  onSendSequence,
  onScrollBottom,
  onOpenSelectMode,
  ctrlLatched: ctrlLatchedProp,
  onCtrlLatchedChange,
}: MobileControlsProps): ReactNode {
  const t = usePluginTranslator()
  const [keys, setKeys] = usePersistedState<MobileQuickKey[]>(
    'mobile-quick-keys',
    [...DEFAULT_MOBILE_QUICK_KEYS],
    {
      tier: 'local',
      parse: parsePersistedMobileKeys,
    },
  )
  const [vkOpen, setVkOpen] = usePersistedState<boolean>(
    'mobile-virtual-keyboard',
    false,
    {
      tier: 'local',
      parse: parsePersistedBoolean,
    },
  )

  const [internalCtrl, setInternalCtrl] = useState(false)
  const ctrlLatched = ctrlLatchedProp ?? internalCtrl
  const setCtrlLatched = useCallback(
    (next: boolean): void => {
      if (onCtrlLatchedChange) onCtrlLatchedChange(next)
      else setInternalCtrl(next)
    },
    [onCtrlLatchedChange],
  )

  const [editPopoverOpen, setEditPopoverOpen] = useState(false)
  const [newLabel, setNewLabel] = useState('')
  const [newSeq, setNewSeq] = useState('')

  const repeatDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const stopRepeat = useCallback((): void => {
    if (repeatDelayRef.current !== null) {
      clearTimeout(repeatDelayRef.current)
      repeatDelayRef.current = null
    }
    if (repeatIntervalRef.current !== null) {
      clearInterval(repeatIntervalRef.current)
      repeatIntervalRef.current = null
    }
  }, [])

  useEffect(() => stopRepeat, [stopRepeat])
  useEffect(() => {
    if (disabled) stopRepeat()
  }, [disabled, stopRepeat])

  const triggerKey = useCallback(
    (item: MobileQuickKey): void => {
      if (disabled) return
      if (item.modifier === 'ctrl') {
        setCtrlLatched(!ctrlLatched)
        return
      }
      if (item.sequence.length > 0) {
        onSendSequence(item.sequence)
      }
    },
    [disabled, ctrlLatched, setCtrlLatched, onSendSequence],
  )

  const handleKeyPointerDown = (item: MobileQuickKey): void => {
    if (disabled || !item.repeatable) return
    stopRepeat()
    repeatDelayRef.current = setTimeout(() => {
      repeatDelayRef.current = null
      onSendSequence(item.sequence)
      repeatIntervalRef.current = setInterval(() => {
        onSendSequence(item.sequence)
      }, REPEAT_INTERVAL_MS)
    }, REPEAT_DELAY_MS)
  }

  const handleAddCustomKey = (): void => {
    const label = newLabel.trim()
    const seq = decodeKeySequenceInput(newSeq)
    if (label === '' || seq === '') return
    const nextItem: MobileQuickKey = {
      id: `custom-${Date.now()}`,
      label: label.slice(0, 16),
      sequence: seq,
      custom: true,
    }
    setKeys([...keys, nextItem])
    setNewLabel('')
    setNewSeq('')
  }

  const handleRemoveCustomKey = (id: string): void => {
    setKeys(keys.filter((k) => k.id !== id))
  }

  const handleResetDefaults = (): void => {
    setKeys([...DEFAULT_MOBILE_QUICK_KEYS])
  }

  return (
    <div className="term-mobile-controls" data-testid="terminal-mobile-controls">
      <div className="term-mobile-keybar" role="toolbar" aria-label={t(TERMINAL_COPY.customizeKeys)}>
        <div className="term-mobile-keybar-scroll">
          {keys.map((item) => {
            const isCtrlActive = item.modifier === 'ctrl' && ctrlLatched
            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                aria-pressed={item.modifier === 'ctrl' ? ctrlLatched : undefined}
                className={`term-keycap${isCtrlActive ? ' term-keycap--active' : ''}`}
                onPointerDown={(e) => {
                  e.preventDefault()
                  handleKeyPointerDown(item)
                }}
                onPointerUp={stopRepeat}
                onPointerCancel={stopRepeat}
                onPointerLeave={stopRepeat}
                onClick={() => triggerKey(item)}
              >
                {item.label}
              </button>
            )
          })}
        </div>

        <div className="term-mobile-keybar-trailing">
          {onScrollBottom ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="arrow-down-to-line"
              label={t(TERMINAL_COPY.scrollBottom)}
              onClick={onScrollBottom}
            />
          ) : null}
          {onOpenSelectMode ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="copy"
              label={t(TERMINAL_COPY.selectText)}
              onClick={onOpenSelectMode}
            />
          ) : null}
          <IconButton
            variant={vkOpen ? 'secondary' : 'ghost'}
            size="sm"
            icon="sliders"
            active={vkOpen}
            aria-pressed={vkOpen}
            label={t(TERMINAL_COPY.virtualKeyboard)}
            onClick={() => setVkOpen(!vkOpen)}
          />
          <Popover open={editPopoverOpen} onOpenChange={setEditPopoverOpen}>
            <PopoverTrigger asChild>
              <IconButton
                variant="ghost"
                size="sm"
                icon="plus"
                label={t(TERMINAL_COPY.customizeKeys)}
              />
            </PopoverTrigger>
            <PopoverPortal>
              <PopoverContent side="top" align="end" className="term-keybar-popover">
                <PopoverHeader
                  title={t(TERMINAL_COPY.customizeKeys)}
                  trailing={
                    <Button variant="inline" size="xs" onClick={handleResetDefaults}>
                      {t(TERMINAL_COPY.resetKeys)}
                    </Button>
                  }
                  divider
                />
                <div className="term-keybar-popover-body">
                  <Stack gap="sm">
                    <div className="term-keybar-custom-list">
                      {keys.filter((k) => k.custom).map((item) => (
                        <div key={item.id} className="term-keybar-custom-row">
                          <span className="term-keybar-custom-label">{item.label}</span>
                          <span className="mono text-muted">
                            {encodeKeySequenceForEdit(item.sequence)}
                          </span>
                          <IconButton
                            variant="ghost"
                            size="xs"
                            icon="x"
                            label={t(TERMINAL_COPY.delete)}
                            onClick={() => handleRemoveCustomKey(item.id)}
                          />
                        </div>
                      ))}
                    </div>
                    <Field label={t(TERMINAL_COPY.keyLabel)}>
                      <Input
                        size="sm"
                        value={newLabel}
                        placeholder="Ctrl+D"
                        onChange={(e) => setNewLabel(e.target.value)}
                      />
                    </Field>
                    <Field label={t(TERMINAL_COPY.keySequence)}>
                      <Input
                        size="sm"
                        mono
                        value={newSeq}
                        placeholder="\\x04"
                        onChange={(e) => setNewSeq(e.target.value)}
                      />
                    </Field>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={newLabel.trim() === '' || newSeq === ''}
                      onClick={handleAddCustomKey}
                    >
                      {t(TERMINAL_COPY.addKey)}
                    </Button>
                  </Stack>
                </div>
              </PopoverContent>
            </PopoverPortal>
          </Popover>
        </div>
      </div>

      {vkOpen ? (
        <MobileVirtualKeyboard
          disabled={disabled}
          ctrlActive={ctrlLatched}
          onInput={onSendSequence}
          onBackspace={() => onSendSequence('\x7f')}
          onEnter={() => onSendSequence('\r')}
          onConsumeCtrl={() => setCtrlLatched(false)}
          onClose={() => setVkOpen(false)}
        />
      ) : null}
    </div>
  )
}
