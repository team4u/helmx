/**
 * AskDock pure state/validation/keyboard helpers and card lifecycle hooks
 * (zero React components; Fast Refresh safe).
 */
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { AskAnswers, AskKind, AskSpec, ConversationSummary } from '@helmx/protocol/browser'
import { schemaFormErrorsFrom } from '@helmx/protocol/browser'
import type { AskDisplayField, AskDisplaySpec } from './ask-dock/schema-model.js'
import { ApiClientError, coreRpc } from '../lib/api.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { isImeComposing } from '../lib/ime.js'
import { focusedPaneShortcutScope, PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { HelmxExternalStoreContext, useHelmxSelector } from '../lib/store-context.js'
import { isInlineRightStageViewport } from '../lib/types.js'
import { hasAnyOpenOverlay, isEditableShortcutTarget } from '../shell/shortcuts-model.js'
import { collectSubtreeIds } from './ancestry-model.js'
import type { FocusChoiceOptionRequest } from './AskDockFields.js'

export interface TerminalSnapshot { source: 'context' | 'description'; text: string; prefix?: string }
export type AskSubmitting = 'answer' | 'cancel' | null
export type AskSharedKeyEvent = KeyboardEvent | React.KeyboardEvent
type FieldPatchMeta = { fromPresetClick?: boolean }

export interface AskKeyEvent {
  key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean
  defaultPrevented: boolean; target: EventTarget | null
  preventDefault(): void; stopPropagation(): void
}

// ── Dock Aggregation (host conversation + descendants) ───────────────────────

const NO_PENDING_ASKS: AskSpec[] = []

/** Pending asks surfaced by the AskDock of `conversationId`: its own asks plus those of descendant conversations. */
export function selectAskDockPendingAsks(
  pendingAsks: ReadonlyArray<AskSpec>, conversations: ReadonlyArray<ConversationSummary>, conversationId: number,
): AskSpec[] {
  if (!pendingAsks.some((a) => a.status === 'pending')) return NO_PENDING_ASKS
  const subtreeIds = collectSubtreeIds(conversations as ConversationSummary[], conversationId)
  return pendingAsks.filter((a) => a.status === 'pending' && subtreeIds.has(a.conversationId))
}

/** Stable primitive signature of the dock's pending asks (cheap subscription for gates such as the Composer collapse). */
export function askDockPendingKey(pendingAsks: ReadonlyArray<AskSpec>, conversations: ReadonlyArray<ConversationSummary>, conversationId: number): string {
  return selectAskDockPendingAsks(pendingAsks, conversations, conversationId).map((a) => a.id).join('\n')
}

/** Reactive `askDockPendingKey`; empty string when the dock renders no card. */
export function useAskDockPendingKey(conversationId: number): string {
  return useHelmxSelector((s) => askDockPendingKey(s.live.pendingAsks, s.live.conversations, conversationId))
}

/** Keeps the user's selected ask when still pending, otherwise falls back to the first pending ask. */
export function resolveActiveAskId(current: string | null, asks: ReadonlyArray<AskSpec>): string | null {
  if (asks.length === 0) return null
  return current !== null && asks.some((a) => a.id === current) ? current : asks[0]!.id
}

// ── Pure AskDoc Helpers ───────────────────────────────────────────────────────

function lastLines(text: string, max: number): string {
  const lines = text.replace(/\s+$/, '').split('\n')
  return lines.length <= max ? lines.join('\n') : lines.slice(-max).join('\n')
}

export function extractTerminalSnapshot(ask: AskSpec, descriptionText: string): TerminalSnapshot | undefined {
  const fromContext = ask.context?.terminalSnapshot
  if (typeof fromContext === 'string' && fromContext.trim() !== '') return { source: 'context', text: lastLines(fromContext, 40) }
  const marker = descriptionText.indexOf('```')
  if (marker !== -1) {
    const prefix = descriptionText.slice(0, marker).trim()
    let body = descriptionText.slice(marker + 3)
    const nl = body.indexOf('\n')
    if (nl !== -1) body = body.slice(nl + 1)
    const closing = body.lastIndexOf('```')
    if (closing !== -1) body = body.slice(0, closing)
    if (body.trim() !== '') return { source: 'description', text: lastLines(body, 40), ...(prefix !== '' ? { prefix } : {}) }
  }
  return undefined
}

export const resolveAskKind = (ask: Pick<AskSpec, 'kind'>): AskKind => (ask.kind === 'question' ? 'question' : 'approval')
export const isMultiChoiceField = (field: AskDisplayField): boolean => field.type === 'choice' && field.multiple === true
export const shouldUseQuestionStepper = (ask: Pick<AskDisplaySpec, 'kind' | 'fields'>): boolean => resolveAskKind(ask) === 'question' && ask.fields.length >= 2

export function isFieldAnswered(field: AskDisplayField, answers: AskAnswers): boolean {
  const val = answers[field.name]
  return isMultiChoiceField(field)
    ? Array.isArray(val) && val.some((item) => typeof item === 'string' && item.trim() !== '')
    : typeof val === 'boolean' || typeof val === 'string' && (field.allowEmpty === true || val.trim() !== '')
}

export const missingRequiredFields = (ask: Pick<AskDisplaySpec, 'fields'>, answers: AskAnswers): AskDisplayField[] =>
  ask.fields.filter((f) => f.required === true && !isFieldAnswered(f, answers))

export function findNextUnansweredStep(ask: Pick<AskDisplaySpec, 'fields'>, answers: AskAnswers, fromIndex: number): number {
  const total = ask.fields.length
  for (let offset = 1; offset < total; offset++) {
    const idx = (fromIndex + offset) % total
    if (ask.fields[idx] !== undefined && !isFieldAnswered(ask.fields[idx]!, answers)) return idx
  }
  return -1
}

export const isSingleRequiredConfirm = (ask: Pick<AskDisplaySpec, 'fields'>): boolean =>
  ask.fields.length === 1 && ask.fields[0]?.type === 'confirm' && ask.fields[0].required !== false

export const isSingleQuickChoiceQuestion = (ask: Pick<AskDisplaySpec, 'kind' | 'fields'>): boolean =>
  resolveAskKind(ask) === 'question' && ask.fields.length === 1 && ask.fields[0]?.type === 'choice' && ask.fields[0].multiple !== true

export function shouldPromoteFieldLabelToHeader(ask: Pick<AskDisplaySpec, 'kind' | 'fields'>, titleText: string, firstFieldLabel: string): boolean {
  if (resolveAskKind(ask) !== 'question' || ask.fields.length !== 1) return false
  const t = titleText.trim()
  return t === '' || t === 'Clarifying Questions' || t === '问题确认' || t === firstFieldLabel.trim()
}

export function resolveAskKeyboardChoiceTarget(ask: Pick<AskDisplaySpec, 'fields'>, isStepper: boolean, activeStep: number): { field: AskDisplayField; fieldIndex: number } | undefined {
  if (isStepper) {
    const active = ask.fields[activeStep]
    return active?.type === 'choice' ? { field: active, fieldIndex: activeStep } : undefined
  }
  const indices = ask.fields.flatMap((f, i) => (f.type === 'choice' ? [i] : []))
  return indices.length === 1 && ask.fields[indices[0]!] !== undefined ? { field: ask.fields[indices[0]!]!, fieldIndex: indices[0]! } : undefined
}

export function shouldAutoFocusAskDock(activeElement: Element | null, formEl: HTMLElement | null): boolean {
  if (formEl === null) return false
  if (activeElement === null || formEl.contains(activeElement)) return true
  if (activeElement.tagName === 'BODY' || activeElement.tagName === 'HTML') return true
  const managed = activeElement.getAttribute('data-composer-draft-managed') === 'true'
    ? activeElement
    : typeof activeElement.closest === 'function' ? activeElement.closest('[data-composer-draft-managed="true"]') : null
  if (managed === null) return false
  if (managed.tagName === 'TEXTAREA') return (managed as HTMLTextAreaElement).value === ''
  return (managed.textContent ?? '') === '' && managed.querySelector('img, hr, pre, table') === null
}

export const isPresetOptionValue = (field: AskDisplayField, value: string): boolean => (field.options ?? []).some((o) => o.value === value)

export function composeMultiChoiceValues(field: AskDisplayField, selectedPresets: ReadonlyArray<string>, customText: string | undefined): string[] {
  const seen = new Set<string>(), out: string[] = []
  for (const val of selectedPresets) {
    if (isPresetOptionValue(field, val) && !seen.has(val)) { seen.add(val); out.push(val) }
  }
  const trimmed = customText?.trim() ?? ''
  if (trimmed !== '' && !seen.has(trimmed)) out.push(trimmed)
  return out
}

const normEmpty = (v: unknown): unknown => (v === undefined || v === '' || (Array.isArray(v) && v.length === 0) ? undefined : v)

export function areAskAnswersEqual(a: AskAnswers, b: AskAnswers): boolean {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const va = normEmpty(a[key]), vb = normEmpty(b[key])
    if (va === vb) continue
    if (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length || va.some((x, i) => x !== vb[i])) return false
  }
  return true
}

// ── Keyboard Model ────────────────────────────────────────────────────────────

export type AskKeyboardChoiceTarget = NonNullable<ReturnType<typeof resolveAskKeyboardChoiceTarget>>
export interface AskCardKeyboardBridge {
  ask: AskDisplaySpec; isStepper: boolean; isSingleConfirm: boolean; lastStepIndex: number
  formEl: HTMLFormElement; targetEl: HTMLElement | null; sourceOrigin: 'form' | 'window'
  curStep: number; curAnswers: AskAnswers; choiceTarget: AskKeyboardChoiceTarget | undefined
  cancelBtnRef: React.RefObject<HTMLButtonElement | null>
  setActiveStep: React.Dispatch<React.SetStateAction<number>>
  focusStepPrimaryControl: (stepIndex: number) => boolean
  submitAnswers: (payload: AskAnswers) => Promise<void>
  applyFieldPatch: (fieldIndex: number, patch: AskAnswers, meta?: FieldPatchMeta) => AskAnswers
  advanceOrSubmitFromStep: (fieldIndex: number, candidateAnswers: AskAnswers) => void
  requestOptionFocus: (fieldName: string, index: number) => void
  requestCustomFocus: (fieldName: string) => void
}

export const canWindowAskShortcutHandle = shouldAutoFocusAskDock

export function resolveConfirmStepIndex(ask: AskDisplaySpec, isStepper: boolean, activeStep: number): number {
  if (isStepper) return ask.fields[activeStep]?.type === 'confirm' ? activeStep : -1
  const indices = ask.fields.flatMap((f, i) => (f.type === 'confirm' ? [i] : []))
  return indices.length === 1 ? indices[0]! : -1
}

export function handleModifierEnter(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.key !== 'Enter' || e.altKey) return false
  e.preventDefault()
  if (!kb.isSingleConfirm && missingRequiredFields(kb.ask, kb.curAnswers).length === 0) void kb.submitAnswers(kb.curAnswers)
  else if (kb.isStepper) kb.advanceOrSubmitFromStep(kb.curStep, kb.curAnswers)
  return true
}

export function handleEscapeToCancel(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  if (kb.sourceOrigin !== 'form' || e.key !== 'Escape' || e.shiftKey) return false
  const btn = kb.cancelBtnRef.current
  if (kb.targetEl !== btn && btn !== null && !btn.disabled) { e.preventDefault(); e.stopPropagation(); btn.focus() }
  return true
}

export function handleStepNavigationKeys(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  if (!kb.isStepper) return false
  if (e.key === 'PageUp' || e.key === '[' || (!e.shiftKey && e.key === 'ArrowLeft')) { e.preventDefault(); kb.setActiveStep((s) => Math.max(0, s - 1)); return true }
  if (e.key === 'PageDown' || e.key === ']' || (!e.shiftKey && e.key === 'ArrowRight')) { e.preventDefault(); kb.setActiveStep((s) => Math.min(kb.lastStepIndex, s + 1)); return true }
  return false
}

export function focusConfirmButtonByDigit(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  if (kb.choiceTarget !== undefined || e.shiftKey || !/^[1-9]$/.test(e.key)) return false
  const decision = kb.formEl.querySelectorAll<HTMLButtonElement>('[data-ask-decision]:not(:disabled)')[Number(e.key) - 1]
  if (decision !== undefined) { e.preventDefault(); decision.focus(); return true }
  if (e.key !== '1' && e.key !== '2') return false
  const confirmIdx = resolveConfirmStepIndex(kb.ask, kb.isStepper, kb.curStep)
  if (confirmIdx < 0) return false
  const panelEl = kb.formEl.querySelectorAll<HTMLElement>('.ask-dock-step-panel')[confirmIdx] ?? kb.formEl
  const targetBtn = panelEl.querySelectorAll<HTMLButtonElement>('.ask-dock-confirm-actions button:not(:disabled)')[Number(e.key) - 1]
  if (targetBtn === undefined) return false
  e.preventDefault(); targetBtn.focus()
  return true
}

export function selectChoiceByDigit(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  const target = kb.choiceTarget
  if (e.shiftKey || !/^[1-9]$/.test(e.key) || target === undefined) return false
  const opts = target.field.options ?? []
  const idx = Number(e.key) - 1
  if (idx >= 0 && idx < opts.length) {
    e.preventDefault()
    const optValue = opts[idx]!.value
    if (isMultiChoiceField(target.field)) {
      const current = kb.curAnswers[target.field.name]
      const cur = Array.isArray(current) ? current.filter((value): value is string => typeof value === 'string') : []
      const presetSet = new Set(cur.filter((v) => isPresetOptionValue(target.field, v)))
      if (presetSet.has(optValue)) presetSet.delete(optValue); else presetSet.add(optValue)
      const customItem = cur.find((v) => !isPresetOptionValue(target.field, v))
      kb.applyFieldPatch(target.fieldIndex, { [target.field.name]: composeMultiChoiceValues(target.field, [...presetSet], customItem) })
      kb.requestOptionFocus(target.field.name, idx)
    } else {
      const next = kb.applyFieldPatch(target.fieldIndex, { [target.field.name]: optValue }, { fromPresetClick: kb.isStepper })
      if (!kb.isStepper || findNextUnansweredStep(kb.ask, next, target.fieldIndex) === -1) kb.requestOptionFocus(target.field.name, idx)
    }
    return true
  }
  if (target.field.allowCustom === true && idx === opts.length) { e.preventDefault(); kb.requestCustomFocus(target.field.name); return true }
  return false
}

export function handleArrowKeys(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  const role = kb.targetEl?.getAttribute('role') ?? ''
  if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || role === 'radio' || role === 'checkbox') return false
  if (kb.choiceTarget !== undefined) {
    const { field, fieldIndex } = kb.choiceTarget
    const opts = field.options ?? []
    const total = opts.length + (field.allowCustom === true ? 1 : 0)
    if (total === 0) return true
    e.preventDefault()
    if (isMultiChoiceField(field)) { kb.requestOptionFocus(field.name, e.key === 'ArrowDown' ? 0 : total - 1); return true }
    const curVal = typeof kb.curAnswers[field.name] === 'string' ? (kb.curAnswers[field.name] as string) : ''
    const curIdx = opts.findIndex((o) => o.value === curVal)
    const nextIdx = e.key === 'ArrowDown' ? (curIdx >= 0 ? (curIdx + 1) % total : 0) : (curIdx >= 0 ? (curIdx - 1 + total) % total : total - 1)
    if (nextIdx >= opts.length) { kb.requestCustomFocus(field.name); return true }
    kb.applyFieldPatch(fieldIndex, { [field.name]: opts[nextIdx]!.value }, { fromPresetClick: false })
    kb.requestOptionFocus(field.name, nextIdx)
    return true
  }
  if (kb.sourceOrigin === 'window' || kb.targetEl === kb.formEl) { e.preventDefault(); kb.focusStepPrimaryControl(kb.curStep) }
  return true
}

export function handleEnterAdvance(kb: AskCardKeyboardBridge, e: AskKeyEvent): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false
  const tag = kb.targetEl?.tagName ?? ''
  if (tag === 'BUTTON' || tag === 'A' || (kb.targetEl !== null && kb.targetEl.closest('button, a, [role="button"], [role="menuitem"], [role="option"]') !== null)) return false
  e.preventDefault()
  kb.advanceOrSubmitFromStep(kb.curStep, kb.curAnswers)
  return true
}

// ── AskCard Hooks ─────────────────────────────────────────────────────────────

export interface AskCardSubmission {
  submitting: AskSubmitting; submittingRef: React.RefObject<AskSubmitting>
  submitLocked: boolean; submitLockedRef: React.RefObject<boolean>
  error: string | null; fieldErrors: Record<string, string>; submitAnswers: (payload: AskAnswers, decision?: string) => Promise<void>; cancel: () => Promise<void>
}

export function useAskCardSubmission({ ask, formRef, hasNextPendingAsk, onFocusReturn, onSuperseded }: {
  ask: AskSpec; formRef: React.RefObject<HTMLFormElement | null>; hasNextPendingAsk: boolean; onFocusReturn?: () => void; onSuperseded?: () => void
}): AskCardSubmission {
  const externalStore = useContext(HelmxExternalStoreContext)
  const paneId = useContext(PaneShortcutContext)
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const [submitting, setSubmitting] = useState<AskSubmitting>(null)
  const submittingRef = useRef<AskSubmitting>(submitting); submittingRef.current = submitting
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [conflictLock, setConflictLock] = useState<{ askId: string; expectedStateSeq: number | undefined } | null>(null)
  const askSnapRef = useRef({ askId: ask.id, expectedStateSeq: ask.expectedStateSeq })
  askSnapRef.current = { askId: ask.id, expectedStateSeq: ask.expectedStateSeq }
  const submitLocked = conflictLock !== null && conflictLock.askId === ask.id && conflictLock.expectedStateSeq === ask.expectedStateSeq
  const submitLockedRef = useRef(submitLocked); submitLockedRef.current = submitLocked

  const runRequest = useCallback(async (kind: Exclude<AskSubmitting, null>, req: () => Promise<unknown>, meta?: { askId: string; expectedStateSeq: number | undefined }): Promise<void> => {
    if (submittingRef.current !== null) return
    const hadFocus = formRef.current?.contains(document.activeElement) ?? false
    setSubmitting(kind); submittingRef.current = kind; setError(null); setFieldErrors({})
    try {
      await req()
      if (mountedRef.current && kind === 'answer') setConflictLock(null)
      const scope = externalStore === null ? undefined : focusedPaneShortcutScope(externalStore)
      if (!hasNextPendingAsk && scope?.id === paneId && (hadFocus || document.activeElement === document.body || document.activeElement === null)) onFocusReturn?.()
    } catch (err) {
      const c = err as { status?: unknown; code?: unknown } | null
      if (kind === 'answer' && meta !== undefined && c?.status === 409 && (c.code === 'ask_state_conflict' || c.code === 'ask_already_settled')) {
        if (askSnapRef.current.askId === meta.askId && askSnapRef.current.expectedStateSeq === meta.expectedStateSeq) submitLockedRef.current = true
        if (mountedRef.current) setConflictLock(meta)
        if (err instanceof ApiClientError && err.code === 'ask_state_conflict' && err.details?.['status'] === 'superseded') {
          onSuperseded?.()
        }
      }
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
        setFieldErrors(schemaFormErrorsFrom(err))
      }
    } finally {
      submittingRef.current = null
      if (mountedRef.current) setSubmitting(null)
    }
  }, [externalStore, formRef, hasNextPendingAsk, onFocusReturn, onSuperseded, paneId])

  const submitAnswers = useCallback((payload: AskAnswers, decision?: string): Promise<void> => {
    if (submitLockedRef.current) return Promise.resolve()
    return runRequest(
      'answer',
      () => coreRpc.call('asks.answer', { id: ask.id, answers: payload, ...(decision !== undefined ? { decision } : {}), ...(ask.expectedStateSeq !== undefined ? { expectedStateSeq: ask.expectedStateSeq } : {}) }),
      { askId: ask.id, expectedStateSeq: ask.expectedStateSeq },
    )
  }, [ask.id, ask.expectedStateSeq, runRequest])

  const cancel = useCallback((): Promise<void> => runRequest('cancel', () => coreRpc.call('asks.cancel', { id: ask.id })), [ask.id, runRequest])
  return { submitting, submittingRef, submitLocked, submitLockedRef, error, fieldErrors, submitAnswers, cancel }
}

export interface AskCardAnswers {
  answers: AskAnswers; answersRef: React.RefObject<AskAnswers>
  applyFieldPatch: (fieldIndex: number, patch: AskAnswers, meta?: FieldPatchMeta) => AskAnswers
  advanceOrSubmitFromStep: (fieldIndex: number, candidateAnswers: AskAnswers) => void
  submitSingleOption: (fieldIndex: number, fieldName: string, optValue: string) => void
  enterNextOrSubmit: (fieldIndex: number) => void
  submitForm: () => Promise<void>
}

export function useAskCardAnswers({
  ask, isStepper, isSingleConfirm, isSingleQuickChoice, lastStepIndex, submittingRef, submitLockedRef, submitAnswers, focusStepPrimaryControl, setActiveStep,
}: {
  ask: AskDisplaySpec; isStepper: boolean; isSingleConfirm: boolean; isSingleQuickChoice: boolean; lastStepIndex: number
  submittingRef: React.RefObject<AskSubmitting>; submitLockedRef?: React.RefObject<boolean>
  submitAnswers: (payload: AskAnswers) => Promise<void>; focusStepPrimaryControl: (stepIndex: number) => boolean
  setActiveStep: React.Dispatch<React.SetStateAction<number>>
}): AskCardAnswers {
  const [answers, setAnswers] = useState<AskAnswers>(() => ask.initialValues)
  const answersRef = useRef<AskAnswers>(answers); answersRef.current = answers

  const applyFieldPatch = useCallback((fieldIndex: number, patch: AskAnswers, meta?: FieldPatchMeta): AskAnswers => {
    const nextAnswers: AskAnswers = { ...answersRef.current, ...patch }
    answersRef.current = nextAnswers
    setAnswers((prev) => ({ ...prev, ...patch }))
    if (isSingleConfirm || (isSingleQuickChoice && meta?.fromPresetClick === true)) {
      if (submitLockedRef?.current !== true) void submitAnswers(isSingleConfirm ? patch : nextAnswers)
      return nextAnswers
    }
    const field = ask.fields[fieldIndex]
    if (isStepper && meta?.fromPresetClick === true && field?.type === 'choice' && !isMultiChoiceField(field)) {
      const nextIdx = findNextUnansweredStep(ask, nextAnswers, fieldIndex)
      if (nextIdx !== -1) setActiveStep(nextIdx)
    }
    return nextAnswers
  }, [ask, isSingleConfirm, isSingleQuickChoice, isStepper, submitAnswers, submitLockedRef, setActiveStep])

  const advanceOrSubmitFromStep = useCallback((fieldIndex: number, candidateAnswers: AskAnswers): void => {
    if (isSingleConfirm || submittingRef.current !== null) return
    const missing = missingRequiredFields(ask, candidateAnswers)
    if (isStepper) {
      const nextUnanswered = findNextUnansweredStep(ask, candidateAnswers, fieldIndex)
      if (nextUnanswered !== -1 && fieldIndex < lastStepIndex) { setActiveStep(nextUnanswered); return }
      if (missing.length === 0) { if (submitLockedRef?.current !== true) void submitAnswers(candidateAnswers); return }
      if (nextUnanswered !== -1) { setActiveStep(nextUnanswered); return }
    }
    if (missing.length === 0) { if (submitLockedRef?.current !== true) void submitAnswers(candidateAnswers); return }
    const firstMissingIdx = ask.fields.findIndex((f) => f.name === missing[0]?.name)
    if (firstMissingIdx >= 0) { if (isStepper) setActiveStep(firstMissingIdx); else focusStepPrimaryControl(firstMissingIdx) }
  }, [ask, focusStepPrimaryControl, isSingleConfirm, isStepper, lastStepIndex, setActiveStep, submitAnswers, submitLockedRef, submittingRef])

  const submitSingleOption = useCallback((fieldIndex: number, fieldName: string, optValue: string): void => {
    advanceOrSubmitFromStep(fieldIndex, applyFieldPatch(fieldIndex, { [fieldName]: optValue }, { fromPresetClick: false }))
  }, [advanceOrSubmitFromStep, applyFieldPatch])

  const enterNextOrSubmit = useCallback((fieldIndex: number): void => { advanceOrSubmitFromStep(fieldIndex, answersRef.current) }, [advanceOrSubmitFromStep])

  const submitForm = async (): Promise<void> => {
    const cur = answersRef.current
    if (isSingleConfirm || submittingRef.current !== null || submitLockedRef?.current === true || missingRequiredFields(ask, cur).length > 0) return
    await submitAnswers(cur)
  }

  return { answers, answersRef, applyFieldPatch, advanceOrSubmitFromStep, submitSingleOption, enterNextOrSubmit, submitForm }
}

const FOCUSABLE_STEP_CONTROL_SELECTOR =
  '[role="radio"][tabindex="0"], [role="checkbox"][tabindex="0"], [role="radio"], [role="checkbox"], input:not(:disabled), textarea:not(:disabled), .helmx-select-trigger:not(:disabled), [role="combobox"]:not(:disabled):not([aria-disabled="true"]), .ask-dock-confirm-actions button:not(:disabled), button.helmx-model-picker-trigger:not(:disabled), [data-ask-decision]:not(:disabled), .ask-dock-submit-btn:not(:disabled)'

export function useAskCardFocus({ askId, formRef, isPrimaryCard, safeActiveStep, safeActiveStepRef, shortcutPanel, shortcutActive, hostConversationId, autoFocus = true }: {
  askId: string; formRef: React.RefObject<HTMLFormElement | null>; isPrimaryCard: boolean
  safeActiveStep: number; safeActiveStepRef: React.RefObject<number>
  shortcutPanel: 'primary' | 'split'; shortcutActive: boolean; hostConversationId: number
  /** false when the card became primary only because the user switched to it: never steal focus from the tab strip. */
  autoFocus?: boolean
}) {
  const externalStore = useContext(HelmxExternalStoreContext)
  const paneId = useContext(PaneShortcutContext)

  const isWindowShortcutOwner = useCallback((): boolean => {
    if (!isPrimaryCard || !shortcutActive) return false
    const formEl = formRef.current
    if (formEl === null || formEl.closest('[aria-hidden="true"]') !== null ||
      !isElementVisibleInDocument(formEl, { checkInert: true, checkVisibilityStyle: true })) return false
    if ((externalStore?.getActiveModal() ?? null) !== null || hasAnyOpenOverlay(null, false)) return false
    if (externalStore === null) return paneId === undefined
    const scope = focusedPaneShortcutScope(externalStore)
    if (scope || paneId !== undefined) {
      return scope?.id === paneId && scope?.target.kind === 'conversation' && scope.target.conversationId === hostConversationId
    }
    const rightOpen = externalStore.getRightOpen()
    const activeRight = activeRightStageFrame(externalStore.getRightStage())
    if (rightOpen && !isInlineRightStageViewport()) {
      return activeRight?.kind === 'conversation' && shortcutPanel === 'split' && activeRight.conversationId === hostConversationId
    }
    if (shortcutPanel === 'split') {
      return rightOpen && activeRight?.kind === 'conversation' && activeRight.conversationId === hostConversationId && resolveFocusedPanel(externalStore.getFocusedPanel(), rightOpen) === 'split'
    }
    return resolveFocusedPanel(externalStore.getFocusedPanel(), rightOpen) === 'primary'
  }, [isPrimaryCard, shortcutActive, externalStore, shortcutPanel, hostConversationId, formRef, paneId])

  const focusStepPrimaryControl = useCallback((stepIndex: number): boolean => {
    const formEl = formRef.current
    if (formEl === null) return false
    const panelEl = formEl.querySelectorAll<HTMLElement>('.ask-dock-step-panel')[stepIndex] ?? formEl
    const target = panelEl.querySelector<HTMLElement>(FOCUSABLE_STEP_CONTROL_SELECTOR)
    if (target === null) return false
    target.focus()
    return true
  }, [formRef])

  const prevAutoFocusKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const nextKey = isPrimaryCard ? askId : null
    if (nextKey === null || prevAutoFocusKeyRef.current === nextKey) {
      if (nextKey === null) prevAutoFocusKeyRef.current = null
      return
    }
    prevAutoFocusKeyRef.current = nextKey
    if (autoFocus && isWindowShortcutOwner() && shouldAutoFocusAskDock(document.activeElement, formRef.current)) {
      focusStepPrimaryControl(safeActiveStepRef.current)
    }
  }, [askId, isPrimaryCard, isWindowShortcutOwner, focusStepPrimaryControl, formRef, safeActiveStepRef, autoFocus])

  const prevStepRef = useRef<number | null>(null)
  useEffect(() => {
    if (prevStepRef.current === null || prevStepRef.current === safeActiveStep) { prevStepRef.current = safeActiveStep; return }
    prevStepRef.current = safeActiveStep
    if (formRef.current?.contains(document.activeElement) || isWindowShortcutOwner()) {
      focusStepPrimaryControl(safeActiveStep)
    }
  }, [safeActiveStep, focusStepPrimaryControl, isWindowShortcutOwner, formRef])

  return { isWindowShortcutOwner, focusStepPrimaryControl }
}

/**
 * Explicit focus hand-off into a card (e.g. the tab strip that held focus was removed).
 * Coarse pointers land on the fold button so no soft keyboard pops up; otherwise the active step's primary control.
 */
export function useAskCardFocusRequest(request: number, focusStepPrimaryControl: (stepIndex: number) => boolean, safeActiveStepRef: React.RefObject<number>, headerBtnRef: React.RefObject<HTMLButtonElement | null>): void {
  const prevRequestRef = useRef(request)
  useEffect(() => {
    if (request === prevRequestRef.current) return
    prevRequestRef.current = request
    const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
    if (coarse && headerBtnRef.current !== null) { headerBtnRef.current.focus({ preventScroll: true }); return }
    focusStepPrimaryControl(safeActiveStepRef.current)
  }, [request, focusStepPrimaryControl, safeActiveStepRef, headerBtnRef])
}

export function useAskCardKeyboard(opts: {
  ask: AskDisplaySpec; isStepper: boolean; isSingleConfirm: boolean; lastStepIndex: number
  formRef: React.RefObject<HTMLFormElement | null>; cancelBtnRef: React.RefObject<HTMLButtonElement | null>
  safeActiveStepRef: React.RefObject<number>; answersRef: React.RefObject<AskAnswers>; submittingRef: React.RefObject<AskSubmitting>
  isWindowShortcutOwner: () => boolean; focusStepPrimaryControl: (stepIndex: number) => boolean
  submitAnswers: (payload: AskAnswers) => Promise<void>
  applyFieldPatch: (fieldIndex: number, patch: AskAnswers, meta?: FieldPatchMeta) => AskAnswers
  advanceOrSubmitFromStep: (fieldIndex: number, candidateAnswers: AskAnswers) => void
  setActiveStep: React.Dispatch<React.SetStateAction<number>>
  /** Folded cards ignore every keyboard path (digits, arrows, Enter and Mod+Enter must not touch or submit the hidden form). */
  disabled?: boolean
}) {
  const [optionFocusReqs, setOptionFocusReqs] = useState<Record<string, FocusChoiceOptionRequest>>({})
  const [customFocusSignals, setCustomFocusSignals] = useState<Record<string, number>>({})
  const optsRef = useRef(opts); optsRef.current = opts
  const disabledRef = useRef(opts.disabled === true); disabledRef.current = opts.disabled === true

  const requestOptionFocus = useCallback((fieldName: string, index: number): void => {
    setOptionFocusReqs((p) => ({ ...p, [fieldName]: { index, seq: (p[fieldName]?.seq ?? 0) + 1 } }))
  }, [])
  const requestCustomFocus = useCallback((fieldName: string): void => {
    setCustomFocusSignals((p) => ({ ...p, [fieldName]: (p[fieldName] ?? 0) + 1 }))
  }, [])

  const handleSharedKeyDown = useCallback((e: AskSharedKeyEvent, sourceOrigin: 'form' | 'window'): void => {
    const o = optsRef.current
    if (disabledRef.current || o.submittingRef.current !== null || e.defaultPrevented || isImeComposing(e)) return
    const formEl = o.formRef.current
    if (formEl === null) return
    const targetEl = e.target instanceof Element ? (e.target as HTMLElement) : null
    if (sourceOrigin === 'window') {
      if (!o.isWindowShortcutOwner() || (targetEl !== null && formEl.contains(targetEl)) || !canWindowAskShortcutHandle(document.activeElement, formEl)) return
    }
    const curStep = o.safeActiveStepRef.current
    const kb: AskCardKeyboardBridge = {
      ask: o.ask, isStepper: o.isStepper, isSingleConfirm: o.isSingleConfirm, lastStepIndex: o.lastStepIndex,
      formEl, targetEl, sourceOrigin, curStep, curAnswers: o.answersRef.current,
      choiceTarget: resolveAskKeyboardChoiceTarget(o.ask, o.isStepper, curStep),
      cancelBtnRef: o.cancelBtnRef, setActiveStep: o.setActiveStep, focusStepPrimaryControl: o.focusStepPrimaryControl,
      submitAnswers: o.submitAnswers, applyFieldPatch: o.applyFieldPatch, advanceOrSubmitFromStep: o.advanceOrSubmitFromStep,
      requestOptionFocus, requestCustomFocus,
    }
    if (handleModifierEnter(kb, e)) return
    if (e.altKey || e.ctrlKey || e.metaKey || isEditableShortcutTarget(targetEl)) return
    if (handleEscapeToCancel(kb, e) || handleStepNavigationKeys(kb, e) || focusConfirmButtonByDigit(kb, e) || selectChoiceByDigit(kb, e) || handleArrowKeys(kb, e)) return
    handleEnterAdvance(kb, e)
  }, [requestCustomFocus, requestOptionFocus])

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent): void => handleSharedKeyDown(event, 'window')
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [handleSharedKeyDown])

  return { handleSharedKeyDown, optionFocusReqs, customFocusSignals }
}
