/**
 * AskDock pure state/validation/keyboard helpers and card lifecycle hooks
 * (zero React components; Fast Refresh safe).
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { useStore } from 'zustand'
import type { AskAnswers, AskKind, AskSpec, ConversationSummary } from '@helmx/protocol/browser'
import { CONVERSATION_TREE_MAX_ANCESTORS, schemaFormErrorsFrom } from '@helmx/protocol/browser'
import type { AskDrafts } from './ask-dock/ask-drafts.js'
import type { AskDisplayField, AskDisplaySpec } from './ask-dock/schema-model.js'
import { ApiClientError, coreRpc } from '../lib/api.js'
import { isElementVisibleInDocument } from '@helmx/ui'
import { isImeComposing } from '../lib/ime.js'
import { PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { conversationIndex } from '../lib/conversation-index.js'
import { HelmxExternalStoreContext, useConversationList, usePendingAsks } from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { isInlineRightStageViewport } from '../lib/types.js'
import { hasAnyOpenOverlay, isEditableShortcutTarget } from '../shell/shortcuts-model.js'
import { useStableCallback } from '../lib/use-stable-callback.js'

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

type ReadParent = (id: number) => Pick<ConversationSummary, 'parentConversationId'> | undefined

/** Pending asks surfaced by the AskDock of `conversationId`: its own asks plus those of descendant conversations. */
export function selectAskDockPendingAsks(
  pendingAsks: readonly AskSpec[], read: ReadParent, conversationId: number,
): AskSpec[] {
  if (!pendingAsks.length) return NO_PENDING_ASKS
  return pendingAsks.filter(ask => {
    if (ask.status !== 'pending') return false
    let id: number | undefined = ask.conversationId
    const seen = new Set<number>()
    for (let depth = 0; id !== undefined && depth <= CONVERSATION_TREE_MAX_ANCESTORS && !seen.has(id); depth++) {
      if (id === conversationId) return true
      seen.add(id)
      id = read(id)?.parentConversationId
    }
    return false
  })
}

export function canOpenAsk(store: HelmxExternalStore, conversationId: number | undefined, askId: string): boolean {
  const { pendingAsks } = store.getLiveState()
  const read = (id: number) => store.requestActions.conversationSummaries.getConversationSummaryState(id)?.summary
  if (conversationId !== undefined && selectAskDockPendingAsks(pendingAsks, read, conversationId).some(ask => ask.id === askId)) return true
  store.actions.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('composer.ask.unavailable') })
  return false
}

export function openWithAsk(store: HelmxExternalStore, open: () => void, conversationId?: number, askId?: string) {
  if (askId === undefined) return open()
  if (!canOpenAsk(store, conversationId, askId) || conversationId === undefined) return
  store.runInBatch(() => {
    open()
    store.patchNav({ requestedAsk: { conversationId, id: askId } })
  })
}

export function useAskDockPending(conversationId: number) {
  const asks = usePendingAsks()
  const ids = useMemo(() => new Set(asks.filter(ask => ask.status === 'pending').map(ask => ask.conversationId)), [asks])
  const { summaries } = useRetainedConversationSummaries(ids, 'parents', 'list')
  const byId = conversationIndex(useConversationList())
  return useMemo(() => {
    const retained = new Map(summaries.map(summary => [summary.id, summary]))
    const read = (id: number) => retained.get(id) ?? byId.get(id)
    const pending = selectAskDockPendingAsks(asks, read, conversationId)
    return { pending, waiting: ids.size > 0, sourceTitle: (id: number) => read(id)?.title ?? '' }
  }, [asks, summaries, byId, ids, conversationId])
}

/** Stable primitive signature of the dock's pending asks. */
export function useAskDockPendingKey(conversationId: number): string {
  return useAskDockPending(conversationId).pending.map(ask => ask.id).join('\n')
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
  const selected = new Set(selectedPresets.filter(value => isPresetOptionValue(field, value)))
  if (customText?.trim()) selected.add(customText.trim())
  return [...selected]
}

export function multiChoice(field: AskDisplayField, value: unknown) {
  const list = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  const presets = list.filter(item => isPresetOptionValue(field, item))
  const custom = list.find(item => !isPresetOptionValue(field, item))
  return {
    presets, custom,
    toggle(item: string, other = custom) {
      const next = presets.includes(item) ? presets.filter(v => v !== item) : [...presets, item]
      return composeMultiChoiceValues(field, next, other)
    },
  }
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
      const { field, fieldIndex } = target
      const selected = multiChoice(field, kb.curAnswers[field.name])
      kb.applyFieldPatch(fieldIndex, { [field.name]: selected.toggle(optValue) })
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

export type AskCardSubmission = ReturnType<typeof useAskCardSubmission>

export function useAskCardSubmission({ ask, drafts, formRef, hasNextPendingAsk, onFocusReturn, onSuperseded }: {
  ask: AskSpec; drafts: AskDrafts; formRef: React.RefObject<HTMLFormElement | null>; hasNextPendingAsk: boolean; onFocusReturn?: () => void; onSuperseded?: () => void
}) {
  const paneId = useContext(PaneShortcutContext)
  const draft = drafts.get(ask)
  const state = useStore(draft)

  const runRequest = useCallback(async (kind: Exclude<AskSubmitting, null>, req: () => Promise<unknown>): Promise<void> => {
    const current = draft.getState()
    if (!drafts.isCurrent(ask, draft) || current.submitting !== null || (kind === 'answer' && current.locked)) return
    const hadFocus = formRef.current?.contains(document.activeElement) ?? false
    draft.setState({ submitting: kind, error: null, fieldErrors: {} })
    try {
      await req()
      if (!hasNextPendingAsk && paneId === undefined && (hadFocus || document.activeElement === document.body || document.activeElement === null)) onFocusReturn?.()
    } catch (err) {
      const c = err as { status?: unknown; code?: unknown } | null
      const conflict = kind === 'answer' && c?.status === 409 && (c.code === 'ask_state_conflict' || c.code === 'ask_already_settled')
      if (conflict && err instanceof ApiClientError && err.code === 'ask_state_conflict' && err.details?.['status'] === 'superseded') onSuperseded?.()
      draft.setState({ locked: conflict || current.locked, error: err instanceof Error ? err.message : String(err), fieldErrors: schemaFormErrorsFrom(err) })
    } finally {
      draft.setState({ submitting: null })
    }
  }, [ask, drafts, draft, formRef, hasNextPendingAsk, onFocusReturn, onSuperseded, paneId])

  const submitAnswers = useCallback((payload: AskAnswers, decision?: string): Promise<void> => {
    return runRequest(
      'answer',
      () => coreRpc.call('asks.answer', { id: ask.id, answers: payload, ...(decision !== undefined ? { decision } : {}), ...(ask.expectedStateSeq !== undefined ? { expectedStateSeq: ask.expectedStateSeq } : {}) }),
    )
  }, [ask.id, ask.expectedStateSeq, runRequest])

  const cancel = useCallback((): Promise<void> => runRequest('cancel', () => coreRpc.call('asks.cancel', { id: ask.id })), [ask.id, runRequest])
  return { draft, state, submitAnswers, cancel }
}

type AnswerOptions = Pick<AskCardKeyboardBridge, 'ask' | 'isStepper' | 'isSingleConfirm' | 'lastStepIndex' | 'submitAnswers' | 'focusStepPrimaryControl' | 'setActiveStep'> & {
  draft: ReturnType<AskDrafts['get']>
  isSingleQuickChoice: boolean
}

/** All cards for a request read the same answers and in-flight lock, even before React commits. */
export function createAnswerActions(options: AnswerOptions) {
  const { ask, draft, isStepper, isSingleConfirm, isSingleQuickChoice, lastStepIndex, submitAnswers, focusStepPrimaryControl, setActiveStep } = options
  function applyFieldPatch(fieldIndex: number, patch: AskAnswers, meta?: FieldPatchMeta): AskAnswers {
    const current = draft.getState()
    if (current.submitting !== null) return current.answers
    const answers = { ...current.answers, ...patch }
    draft.setState({ answers })
    const preset = meta?.fromPresetClick === true
    const field = ask.fields[fieldIndex]
    if (isSingleConfirm || (isSingleQuickChoice && preset)) {
      if (!draft.getState().locked) void submitAnswers(isSingleConfirm ? patch : answers)
    } else if (isStepper && preset && field?.type === 'choice' && !isMultiChoiceField(field)) {
      const next = findNextUnansweredStep(ask, answers, fieldIndex)
      if (next !== -1) setActiveStep(next)
    }
    return answers
  }

  function advanceOrSubmitFromStep(index: number, answers: AskAnswers) {
    const { submitting, locked } = draft.getState()
    if (isSingleConfirm || submitting !== null) return
    const missing = missingRequiredFields(ask, answers)[0]
    if (isStepper) {
      const next = findNextUnansweredStep(ask, answers, index)
      if (next !== -1 && (index < lastStepIndex || missing)) return setActiveStep(next)
    }
    if (!missing) {
      if (!locked) void submitAnswers(answers)
      return
    }
    const first = ask.fields.findIndex(field => field.name === missing.name)
    if (first < 0) return
    if (isStepper) setActiveStep(first)
    else focusStepPrimaryControl(first)
  }

  return {
    applyFieldPatch, advanceOrSubmitFromStep,
    submitSingleOption(index: number, name: string, value: string) {
      advanceOrSubmitFromStep(index, applyFieldPatch(index, { [name]: value }))
    },
    enterNextOrSubmit(index: number) { advanceOrSubmitFromStep(index, draft.getState().answers) },
    async submitForm() {
      const { submitting, locked, answers } = draft.getState()
      if (!isSingleConfirm && submitting === null && !locked && !missingRequiredFields(ask, answers).length) await submitAnswers(answers)
    },
  }
}

const FOCUSABLE_STEP_CONTROL_SELECTOR =
  '[role="radio"][tabindex="0"], [role="checkbox"][tabindex="0"], [role="radio"], [role="checkbox"], input:not(:disabled), textarea:not(:disabled), .helmx-select-trigger:not(:disabled), [role="combobox"]:not(:disabled):not([aria-disabled="true"]), .ask-dock-confirm-actions button:not(:disabled), button.helmx-model-picker-trigger:not(:disabled), [data-ask-decision]:not(:disabled), .ask-dock-submit-btn:not(:disabled)'

export function useAskCardFocus({ askId, formRef, isPrimaryCard, safeActiveStep, shortcutPanel, shortcutActive, hostConversationId, autoFocus = true }: {
  askId: string; formRef: React.RefObject<HTMLFormElement | null>; isPrimaryCard: boolean
  safeActiveStep: number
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
    if (paneId !== undefined) return false
    if (externalStore === null) return true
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

  const previous = useRef<{ primary: string | null; step: number }>(undefined)
  useEffect(() => {
    const primary = isPrimaryCard ? askId : null
    const last = previous.current
    previous.current = { primary, step: safeActiveStep }
    const newlyActive = primary !== null && last?.primary !== primary
    const stepChanged = last && last.step !== safeActiveStep
    if ((newlyActive && autoFocus && isWindowShortcutOwner() && shouldAutoFocusAskDock(document.activeElement, formRef.current)) ||
        (stepChanged && (formRef.current?.contains(document.activeElement) || isWindowShortcutOwner()))) {
      focusStepPrimaryControl(safeActiveStep)
    }
  }, [askId, isPrimaryCard, isWindowShortcutOwner, focusStepPrimaryControl, formRef, safeActiveStep, autoFocus])

  return { isWindowShortcutOwner, focusStepPrimaryControl }
}

/**
 * Explicit focus hand-off into a card (e.g. the tab strip that held focus was removed).
 * Coarse pointers land on the fold button so no soft keyboard pops up; otherwise the active step's primary control.
 */
export function useAskCardFocusRequest(request: number, focusStepPrimaryControl: (stepIndex: number) => boolean, safeActiveStep: number, headerBtnRef: React.RefObject<HTMLButtonElement | null>): void {
  const prevRequestRef = useRef(request)
  useEffect(() => {
    if (request === prevRequestRef.current) return
    prevRequestRef.current = request
    const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
    if (coarse && headerBtnRef.current !== null) { headerBtnRef.current.focus({ preventScroll: true }); return }
    focusStepPrimaryControl(safeActiveStep)
  }, [request, focusStepPrimaryControl, safeActiveStep, headerBtnRef])
}

export function useAskCardKeyboard(opts: AnswerOptions & ReturnType<typeof createAnswerActions> & {
  formRef: React.RefObject<HTMLFormElement | null>
  cancelBtnRef: React.RefObject<HTMLButtonElement | null>
  safeActiveStep: number
  isWindowShortcutOwner: () => boolean
  /** Folded cards ignore every keyboard path (digits, arrows, Enter and Mod+Enter must not touch or submit the hidden form). */
  disabled?: boolean
}) {
  const [choiceFocus, setChoiceFocus] = useState<{ name: string; index?: number }>()
  const handleSharedKeyDown = useStableCallback((e: AskSharedKeyEvent, sourceOrigin: 'form' | 'window'): void => {
    const o = opts
    const { submitting, answers } = o.draft.getState()
    if (o.disabled || submitting !== null || e.defaultPrevented || isImeComposing(e)) return
    const formEl = o.formRef.current
    if (formEl === null) return
    const targetEl = e.target instanceof Element ? (e.target as HTMLElement) : null
    if (sourceOrigin === 'window') {
      if (!o.isWindowShortcutOwner() || (targetEl !== null && formEl.contains(targetEl)) || !canWindowAskShortcutHandle(document.activeElement, formEl)) return
    }
    const curStep = o.safeActiveStep
    const kb: AskCardKeyboardBridge = {
      ...o, formEl, targetEl, sourceOrigin, curStep, curAnswers: answers,
      choiceTarget: resolveAskKeyboardChoiceTarget(o.ask, o.isStepper, curStep),
      requestOptionFocus: (name, index) => setChoiceFocus({ name, index }),
      requestCustomFocus: name => setChoiceFocus({ name }),
    }
    if (handleModifierEnter(kb, e)) return
    if (e.altKey || e.ctrlKey || e.metaKey || isEditableShortcutTarget(targetEl)) return
    if (handleEscapeToCancel(kb, e) || handleStepNavigationKeys(kb, e) || focusConfirmButtonByDigit(kb, e) || selectChoiceByDigit(kb, e) || handleArrowKeys(kb, e)) return
    handleEnterAdvance(kb, e)
  })

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent): void => handleSharedKeyDown(event, 'window')
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [handleSharedKeyDown])

  return { handleSharedKeyDown, choiceFocus }
}
