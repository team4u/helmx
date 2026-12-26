import { useCallback, useRef, type FormEvent, type KeyboardEvent, type RefObject } from 'react'
import { isImeComposingEvent, useIsomorphicLayoutEffect } from '@helmx/ui'
import {
  KEYDOWN_SPECIAL_MAP, applyMobileModifiersToInput, extractSendBoxModifiedInput, hasActiveMobileModifier,
} from './keybindings.ts'
import type { SendBoxProps } from './SendBox.tsx'

const PURE_MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock'])

/** Physical keydown, mobile beforeinput and the input fallback can describe the same keystroke. */
export function useSendBoxInput(
  { activeModifiers, disabled, onModifierIntercept, onSendSequence, onConsumeOnceModifiers }: SendBoxProps,
  textarea: RefObject<HTMLTextAreaElement | null>, editingTemplate: boolean,
) {
  const composing = useRef(false)
  const compositionEnd = useRef(0)
  const interceptedAt = useRef(0)
  const hasActiveMods = !!activeModifiers && hasActiveMobileModifier(activeModifiers)
  const intercept = hasActiveMods && !disabled
  const sendKey = useCallback((key: string) => {
    if (!activeModifiers) return
    interceptedAt.current = Date.now()
    const send = onModifierIntercept ?? onSendSequence
    send(applyMobileModifiersToInput(key, activeModifiers))
    onConsumeOnceModifiers?.()
  }, [activeModifiers, onModifierIntercept, onSendSequence, onConsumeOnceModifiers])

  const beforeInput = useCallback((event: InputEvent | FormEvent<HTMLTextAreaElement>) => {
    if (!intercept) return
    if (Date.now() - interceptedAt.current < 30) { event.preventDefault(); return }
    const { inputType, data } = ('nativeEvent' in event ? event.nativeEvent : event) as InputEvent
    const raw = inputType === 'deleteContentBackward' ? '\x7f' : inputType === 'insertLineBreak' ? '\r'
      : inputType === 'insertText' && data?.length === 1 ? data : null
    if (raw === null) return
    event.preventDefault()
    sendKey(raw)
  }, [intercept, sendKey])

  useIsomorphicLayoutEffect(() => {
    const el = textarea.current
    if (editingTemplate || !intercept || !el) return
    el.addEventListener('beforeinput', beforeInput)
    return () => el.removeEventListener('beforeinput', beforeInput)
  }, [textarea, editingTemplate, intercept, beforeInput])

  function interceptChange(el: HTMLTextAreaElement, text: string) {
    const duplicate = Date.now() - interceptedAt.current < 30
    if (!duplicate && !intercept) return false
    const diff = extractSendBoxModifiedInput(text, el.value)
    if (!diff || (!duplicate && composing.current && !/^[\x20-\x7f\r]$/.test(diff))) return false
    const pos = el.selectionStart - (el.value.length - text.length)
    el.value = text
    el.setSelectionRange(Math.max(0, pos), Math.max(0, pos))
    composing.current = false
    if (!duplicate) sendKey(diff)
    return true
  }

  function interceptKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    const ime = isImeComposingEvent(e)
    if (intercept) {
      if (PURE_MODIFIER_KEYS.has(e.key)) return true
      const raw = KEYDOWN_SPECIAL_MAP[e.key] ?? (!ime && e.key.length === 1 ? e.key : undefined)
      if (raw !== undefined) { e.preventDefault(); sendKey(raw); return true }
    }
    return ime || composing.current || Date.now() - compositionEnd.current < 50
  }

  return {
    hasActiveMods, interceptChange, interceptKey,
    handlers: {
      onBeforeInput: beforeInput,
      onCompositionStart: () => { composing.current = true },
      onCompositionEnd: () => { composing.current = false; compositionEnd.current = Date.now() },
    },
  }
}
