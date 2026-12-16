import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { resolveLocalizedText, type AskSpec } from '@helmx/protocol/browser'
import { Button, Callout, Field, HelmxIcon, HelperText, IconButton, Stack } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { useStoreActions } from '../../lib/store-context.js'
import {
  areAskAnswersEqual,
  extractTerminalSnapshot,
  initialAskAnswers,
  isMultiChoiceField,
  isSingleQuickChoiceQuestion,
  isSingleRequiredConfirm,
  missingRequiredFields,
  resolveAskKeyboardChoiceTarget,
  resolveAskKind,
  resolveConfirmStepIndex,
  shouldPromoteFieldLabelToHeader,
  shouldUseQuestionStepper,
  useAskCardAnswers,
  useAskCardFocus,
  useAskCardFocusRequest,
  useAskCardKeyboard,
  useAskCardSubmission,
} from '../ask-dock-model.js'
import { AskFieldInput } from '../AskDockFields.js'
import { clearConversationFormDirty, setConversationFormDirty } from '../conversation-stores.js'
import { useConversationDirtySink } from '../conversation-window-model.js'

export interface AskSourceInfo {
  conversationId: number
  title: string
}

export interface AskCardCollapseProps {
  /** UI-only folded state: the request stays pending while the body is hidden to free the timeline above. */
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
}

export function AskCard({
  ask, source, hostConversationId, isPrimaryCard, hasNextPendingAsk, shortcutPanel, shortcutActive, compact = false, onOpenSource, onFocusReturn, collapse, autoFocus = true, focusRequest = 0,
}: {
  ask: AskSpec; source?: AskSourceInfo; hostConversationId: number; isPrimaryCard: boolean; hasNextPendingAsk: boolean
  shortcutPanel: 'primary' | 'split'; shortcutActive: boolean; compact?: boolean
  onOpenSource?: (conversationId: number) => void; onFocusReturn?: () => void
  collapse?: AskCardCollapseProps
  autoFocus?: boolean
  /** Monotonic counter: each increment moves focus into this card (see `useAskCardFocusRequest`). */
  focusRequest?: number
}) {
  const { openRightConversation } = useStoreActions()
  const { locale, t } = useWebLocale()
  const formId = useId()
  const snapshotPanelId = useId()
  const formRef = useRef<HTMLFormElement | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const collapseBtnRef = useRef<HTMLButtonElement | null>(null)
  const collapsed = collapse?.collapsed === true

  const askKind = resolveAskKind(ask)
  const isQuestion = askKind === 'question'
  const isStepper = shouldUseQuestionStepper(ask)
  const isSingleConfirm = isSingleRequiredConfirm(ask)
  const isSingleQuickChoice = isSingleQuickChoiceQuestion(ask)
  const lastStepIndex = Math.max(0, ask.fields.length - 1)

  const titleText = resolveLocalizedText(ask.title, locale)
  const singleField = ask.fields.length === 1 ? ask.fields[0] : undefined
  const promoteLabelToHeader = singleField !== undefined && shouldPromoteFieldLabelToHeader(ask, titleText, resolveLocalizedText(singleField.label, locale))
  const headerTitle = promoteLabelToHeader && singleField !== undefined ? resolveLocalizedText(singleField.label, locale) : titleText
  const descText = ask.description !== undefined ? resolveLocalizedText(ask.description, locale) : ''
  const hintText = ask.hint !== undefined ? resolveLocalizedText(ask.hint, locale) : ''
  const snapshot = useMemo(() => extractTerminalSnapshot(ask, descText), [ask, descText])

  const [activeStep, setActiveStep] = useState(0)
  const safeActiveStep = isStepper ? Math.min(activeStep, lastStepIndex) : 0
  const safeActiveStepRef = useRef(safeActiveStep); safeActiveStepRef.current = safeActiveStep
  const [snapshotOpen, setSnapshotOpen] = useState(false)

  // A folded card must never own window-level shortcuts: its fields are hidden and digit/arrow keys would act invisibly.
  const { isWindowShortcutOwner, focusStepPrimaryControl } = useAskCardFocus({
    askId: ask.id, formRef, isPrimaryCard, safeActiveStep, safeActiveStepRef, shortcutPanel, shortcutActive: shortcutActive && !collapsed, hostConversationId, autoFocus,
  })
  const { submitting, submittingRef, submitLocked, submitLockedRef, error, submitAnswers, cancel } = useAskCardSubmission({
    ask, formRef, hasNextPendingAsk, onFocusReturn,
  })
  const { answers, answersRef, applyFieldPatch, advanceOrSubmitFromStep, submitSingleOption, enterNextOrSubmit, submitForm } = useAskCardAnswers({
    ask, isStepper, isSingleConfirm, isSingleQuickChoice, lastStepIndex, submittingRef, submitLockedRef, submitAnswers, focusStepPrimaryControl, setActiveStep,
  })
  const { handleSharedKeyDown, optionFocusReqs, customFocusSignals } = useAskCardKeyboard({
    ask, isStepper, isSingleConfirm, lastStepIndex, formRef, cancelBtnRef, safeActiveStepRef, answersRef, submittingRef,
    isWindowShortcutOwner, focusStepPrimaryControl, submitAnswers, applyFieldPatch, advanceOrSubmitFromStep, setActiveStep,
    disabled: collapsed,
  })
  useAskCardFocusRequest(focusRequest, focusStepPrimaryControl, safeActiveStepRef, collapseBtnRef)

  const dirtySink = useConversationDirtySink()
  const baselineAnswers = useMemo(() => initialAskAnswers(ask.fields), [ask.fields])
  const isDraftDirty = submitting !== null || !areAskAnswersEqual(answers, baselineAnswers)
  const formDirtyKey = `ask-card:${formId}`
  if (dirtySink?.forms !== undefined) {
    if (isDraftDirty) dirtySink.forms.set(formDirtyKey, true)
    else dirtySink.forms.delete(formDirtyKey)
  }
  useEffect(() => { setConversationFormDirty(formDirtyKey, isDraftDirty, hostConversationId) }, [formDirtyKey, isDraftDirty, hostConversationId])
  useEffect(() => () => {
    clearConversationFormDirty(formDirtyKey)
    if (dirtySink?.isHidden !== true) dirtySink?.forms?.delete(formDirtyKey)
  }, [formDirtyKey, dirtySink])

  const missingRequiredCount = useMemo(() => missingRequiredFields(ask, answers).length, [ask, answers])
  const visibleDescription = snapshot?.source === 'description' ? snapshot.prefix : descText.trim() ? descText : undefined
  const activeChoiceField = resolveAskKeyboardChoiceTarget(ask, isStepper, safeActiveStep)?.field
  const shortcutHint = isStepper && ask.fields[safeActiveStep] !== undefined
    ? t('composer.ask.shortcutHintStepper')
    : activeChoiceField !== undefined
      ? t(isMultiChoiceField(activeChoiceField) ? 'composer.ask.shortcutHintMulti' : 'composer.ask.shortcutHint')
      : resolveConfirmStepIndex(ask, isStepper, safeActiveStep) >= 0 ? '1 / 2 · ←→ · Enter · Esc' : null

  const goToPrevStep = (): void => setActiveStep((s) => Math.max(0, s - 1))
  const goToNextStep = (): void => setActiveStep((s) => Math.min(lastStepIndex, s + 1))
  const openSource = onOpenSource ?? openRightConversation
  const toggleCollapsed = (): void => {
    if (collapse === undefined) return
    const next = !collapsed
    // Focus must not stay inside the region that is about to be hidden.
    if (next && formRef.current !== null && formRef.current.contains(document.activeElement)) collapseBtnRef.current?.focus({ preventScroll: true })
    collapse.onCollapsedChange(next)
  }

  return (
    <form
      ref={formRef}
      className={`ask-dock ask-dock--${askKind}${compact ? ' ask-dock--compact' : ''}`}
      data-ask-kind={askKind}
      data-collapsed={collapsed ? 'true' : undefined}
      tabIndex={-1}
      onKeyDown={(e) => handleSharedKeyDown(e, 'form')}
      onSubmit={(e) => { e.preventDefault(); if (!collapsed) void submitForm() }}
    >
      <div className="ask-dock-header">
        <span className="ask-dock-title">{headerTitle}</span>
        {isStepper && !collapsed ? (
          <div className="ask-dock-step-nav">
            <button type="button" className="ask-dock-step-nav-btn" aria-label={t('composer.ask.stepPrev')} title={t('composer.ask.stepPrev')} disabled={submitting !== null || safeActiveStep === 0} onClick={goToPrevStep}>
              <HelmxIcon name="chevron-left" size={13} />
            </button>
            <span className="ask-dock-step-counter tabular-nums" aria-live="polite">
              {t('composer.ask.stepCounter', { current: safeActiveStep + 1, total: ask.fields.length })}
            </span>
            <button type="button" className="ask-dock-step-nav-btn" aria-label={t('composer.ask.stepNext')} title={t('composer.ask.stepNext')} disabled={submitting !== null || safeActiveStep >= lastStepIndex} onClick={goToNextStep}>
              <HelmxIcon name="chevron-right" size={13} />
            </button>
          </div>
        ) : null}
        {source !== undefined ? (
          <Button
            variant="ghost" size="sm" icon={<HelmxIcon name="corner-down-right" size={11} />} className="ask-dock-source-btn"
            title={source.title !== '' ? t('composer.ask.openChildTitle', { id: source.conversationId, title: source.title }) : t('composer.ask.openChildDrawer', { id: source.conversationId })}
            aria-label={t('composer.ask.openChildDrawer', { id: source.conversationId })}
            onClick={() => openSource(source.conversationId)}
          >
            {t('composer.ask.fromSource', { id: source.conversationId })}
          </Button>
        ) : null}
        {collapse !== undefined ? (
          <IconButton
            ref={collapseBtnRef}
            variant="ghost" size="sm"
            icon={<HelmxIcon name={collapsed ? 'chevron-down' : 'chevron-up'} size={13} />}
            className="ask-dock-collapse-btn"
            label={t(collapsed ? 'composer.ask.expand' : 'composer.ask.collapse')}
            title={t(collapsed ? 'composer.ask.expandTitle' : 'composer.ask.collapseTitle')}
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          />
        ) : null}
      </div>

      {collapsed ? (
        visibleDescription !== undefined ? <div className="ask-dock-collapsed-summary truncate">{visibleDescription}</div> : null
      ) : (
        <div className="ask-dock-body">
          {visibleDescription !== undefined ? <div className="ask-dock-desc">{visibleDescription}</div> : null}

          {snapshot !== undefined ? (
            <div className="ask-dock-snapshot">
              <Button variant="ghost" size="sm" icon={<HelmxIcon name={snapshotOpen ? 'chevron-down' : 'chevron-right'} size={12} />} className="ask-dock-snapshot-btn" aria-expanded={snapshotOpen} aria-controls={snapshotPanelId} onClick={() => setSnapshotOpen((v) => !v)}>
                {t('composer.ask.terminalSnapshot')}
              </Button>
              {snapshotOpen ? (
                <pre id={snapshotPanelId} tabIndex={0} role="region" aria-label={t('composer.ask.terminalSnapshot')} className="code-block-pre selectable ask-dock-snapshot-pre">
                  <code>{snapshot.text}</code>
                </pre>
              ) : null}
            </div>
          ) : null}

          {ask.fields.length > 0 ? (
            <Stack gap="sm" className="ask-dock-fields">
              {ask.fields.map((field, index) => {
                const fieldLabel = resolveLocalizedText(field.label, locale)
                const fieldId = `${formId}-${field.name}`
                const rawThinking = typeof field.thinkingLevelField === 'string' && field.thinkingLevelField !== '' ? answers[field.thinkingLevelField] : undefined
                const control = (
                  <AskFieldInput
                    conversationId={ask.conversationId}
                    askKind={askKind}
                    isStepper={isStepper}
                    field={field}
                    fieldId={fieldId}
                    fieldLabel={fieldLabel}
                    value={answers[field.name]}
                    thinkingLevelValue={typeof rawThinking === 'string' ? rawThinking : undefined}
                    focusCustomSignal={customFocusSignals[field.name] ?? 0}
                    focusOptionReq={optionFocusReqs[field.name]}
                    disabled={submitting !== null || (submitLocked && isSingleConfirm)}
                    onPatchAnswers={(patch, meta) => applyFieldPatch(index, patch, meta)}
                    onSingleOptionEnter={(optValue) => submitSingleOption(index, field.name, optValue)}
                    onEnterNextOrSubmit={() => enterNextOrSubmit(index)}
                    onExitTextToCard={() => formRef.current?.focus()}
                  />
                )
                return (
                  <div key={field.name} className="ask-dock-step-panel" hidden={isStepper && index !== safeActiveStep}>
                    {promoteLabelToHeader ? (
                      <div className="ask-dock-field">{control}</div>
                    ) : (
                      <Field className="ask-dock-field" label={fieldLabel} required={!isQuestion && field.required === true} htmlFor={field.type === 'confirm' || field.type === 'choice' ? false : fieldId}>
                        {control}
                      </Field>
                    )}
                  </div>
                )
              })}
            </Stack>
          ) : null}

          {hintText.trim() !== '' ? <HelperText className="ask-dock-hint">{hintText}</HelperText> : null}

          {error !== null || submitLocked ? (
            <Callout tone="err">
              <span className="callout-text">
                {error}
                {submitLocked ? (error ? ` — ${t('composer.ask.conflictLockedHint')}` : t('composer.ask.conflictLockedHint')) : ''}
              </span>
            </Callout>
          ) : null}
        </div>
      )}

      {collapsed ? null : (
        <Stack direction="horizontal" justify="between" wrap gap="sm" className="ask-dock-actions">
          <div className="ask-dock-actions-left">
            <Button
              ref={cancelBtnRef} variant="ghost" size="sm" className="ask-dock-cancel-btn" pending={submitting === 'cancel'}
              disabled={submitting !== null && submitting !== 'cancel'} onClick={() => void cancel()}
              title={t(isQuestion ? 'composer.ask.skipTitle' : 'composer.ask.cancelTitle')}
            >
              {t(isQuestion ? 'composer.ask.skip' : 'common.cancel')}
            </Button>
            {shortcutHint !== null ? <span className="ask-dock-shortcut-hint">{shortcutHint}</span> : null}
          </div>
          {isSingleConfirm ? null : isStepper && safeActiveStep < lastStepIndex && missingRequiredCount > 0 ? (
            <Button variant="primary" size="sm" className="ask-dock-submit-btn" disabled={submitting !== null} onClick={goToNextStep}>{t('composer.ask.stepNext')}</Button>
          ) : (
            <Button
              type="submit" variant="primary" size="sm" className="ask-dock-submit-btn"
              icon={<HelmxIcon name="check" size={12} />} pending={submitting === 'answer'}
              disabled={submitLocked || (submitting !== null && submitting !== 'answer') || missingRequiredCount > 0}
            >
              {t(isQuestion ? 'composer.ask.confirm' : 'composer.ask.submit')}
            </Button>
          )}
        </Stack>
      )}
    </form>
  )
}
