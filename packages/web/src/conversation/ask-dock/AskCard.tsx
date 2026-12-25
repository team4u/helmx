import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { isPlainObject, resolveLocalizedText, type AskAnswers, type AskDecision, type AskSpec } from '@helmx/protocol/browser'
import { Button, Callout, Dialog, DialogTitle, DialogTrigger, Field, HelmxIcon, HelperText, IconButton, MobileSheet, Stack, Textarea } from '@helmx/ui'
import { SchemaForm, validateAndBuildSchemaFormPayload, type SchemaFormDraftValue } from '@helmx/plugin-client'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../../lib/store-context.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import {
  type AskCardAnswers,
  areAskAnswersEqual,
  extractTerminalSnapshot,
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
import { askDraftKey } from './ask-drafts.js'
import { askInputLayout } from './schema-model.js'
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

interface AskCardProps {
  ask: AskSpec; source?: AskSourceInfo; hostConversationId: number; isPrimaryCard: boolean; hasNextPendingAsk: boolean
  shortcutPanel: 'primary' | 'split'; shortcutActive: boolean; compact?: boolean
  onOpenSource?: (conversationId: number) => void; onFocusReturn?: () => void
  collapse?: AskCardCollapseProps
  autoFocus?: boolean
  /** Monotonic counter: each increment moves focus into this card (see `useAskCardFocusRequest`). */
  focusRequest?: number
}

export function AskCard(props: AskCardProps) {
  return <AskCardForm key={askDraftKey(props.ask)} {...props} />
}

function AskCardForm({
  ask, source, hostConversationId, isPrimaryCard, hasNextPendingAsk, shortcutPanel, shortcutActive, compact = false, onOpenSource, onFocusReturn, collapse, autoFocus = true, focusRequest = 0,
}: AskCardProps) {
  const { openRightConversation, pushNotice } = useStoreActions()
  const { locale, t } = useWebLocale()
  const formId = useId()
  const snapshotPanelId = useId()
  const formRef = useRef<HTMLFormElement | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const collapseBtnRef = useRef<HTMLButtonElement | null>(null)
  const collapsed = collapse?.collapsed === true

  const layout = useMemo(() => askInputLayout(ask, locale), [ask, locale])
  const isMobile = useIsMobileViewport()
  const useSheet = isMobile && (layout.kind === 'form' || layout.kind === 'json')
  const [sheetOpen, setSheetOpen] = useState(false)
  const displayAsk = useMemo(() => ({ ...ask, fields: layout.kind === 'simple' ? layout.fields : [] }), [ask, layout])
  const drafts = useHelmxExternalStore()!.askDrafts
  const draftStore = drafts.get(ask)
  const { answers, form, json: jsonDraft, submitting, locked } = useStore(draftStore)
  const draft = form ?? (layout.kind === 'form' ? layout.initial : undefined)
  const initialJson = useMemo(() => JSON.stringify(ask.initialValues, null, 2), [ask.initialValues])
  const json = jsonDraft ?? initialJson
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({})
  const [jsonError, setJsonError] = useState(false)
  const defaultDecision = ask.decisions?.find((option) => option.recommended && option.validateAnswers) ??
    (ask.decisions?.length === 1 && ask.decisions[0]?.validateAnswers ? ask.decisions[0] : undefined)
  const askKind = resolveAskKind(ask)
  const isQuestion = askKind === 'question'
  const isStepper = shouldUseQuestionStepper(displayAsk)
  const isSingleConfirm = ask.decisions === undefined && isSingleRequiredConfirm(displayAsk)
  const isSingleQuickChoice = ask.decisions === undefined && isSingleQuickChoiceQuestion(displayAsk)
  const lastStepIndex = Math.max(0, displayAsk.fields.length - 1)

  const titleText = resolveLocalizedText(ask.title, locale)
  const singleField = displayAsk.fields.length === 1 ? displayAsk.fields[0] : undefined
  const promoteLabelToHeader = singleField !== undefined && shouldPromoteFieldLabelToHeader(displayAsk, titleText, resolveLocalizedText(singleField.label, locale))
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
  const submission = useAskCardSubmission({
    ask, formRef, hasNextPendingAsk, onFocusReturn,
    onSuperseded: () => pushNotice({ type: 'notification', level: 'warning', title: t('composer.ask.supersededNotice') }),
  })
  const { submittingRef, submitLockedRef, error, fieldErrors } = submission
  const submitLocked = locked || submission.submitLocked
  const runSubmission = async (kind: 'answer' | 'cancel', send: () => Promise<void>): Promise<void> => {
    const current = draftStore.getState()
    if (!drafts.isCurrent(ask, draftStore) || current.submitting !== null || (kind === 'answer' && current.locked)) return
    draftStore.setState({ submitting: kind })
    try { await send() } finally {
      draftStore.setState({ submitting: null, locked: current.locked || submitLockedRef.current })
    }
  }
  const cancel = () => runSubmission('cancel', submission.cancel)
  const submitDraft = async (simple: AskAnswers, option = defaultDecision): Promise<void> => {
    if (ask.decisions !== undefined && option === undefined) return
    // A sibling card may have edited the draft before React committed this view.
    const current = draftStore.getState()
    if (current.answers !== answers && current.answers !== simple) return
    const validate = option?.validateAnswers !== false
    let payload = simple
    setLocalErrors({})
    setJsonError(false)
    if (layout.kind === 'simple') {
      payload = Object.fromEntries(Object.entries(simple).filter(([name, value]) => {
        if (value !== '') return true
        const properties = ask.inputSchema['properties']
        const field = isPlainObject(properties) ? properties[name] : undefined
        return isPlainObject(field) && field['type'] === 'string' && field['pattern'] !== '\\S' &&
          field['enum'] === undefined && field['oneOf'] === undefined && field['anyOf'] === undefined
      }))
    } else if (layout.kind === 'form') {
      const latest = current.form ?? layout.initial
      const parsed = validateAndBuildSchemaFormPayload(layout.fields, latest.values, locale, { touched: latest.touched, partial: !validate })
      if (!parsed.ok && validate) { setLocalErrors(parsed.fieldErrors); return }
      payload = (parsed.ok ? parsed.payload : parsed.partialPayload ?? {}) as AskAnswers
    } else if (layout.kind === 'json') {
      try {
        const parsed: unknown = JSON.parse(current.json ?? initialJson)
        if (!isPlainObject(parsed)) throw new Error('expected a JSON object')
        payload = parsed as AskAnswers
      } catch {
        if (validate) { setJsonError(true); return }
        payload = {}
      }
    }
    await runSubmission('answer', () => submission.submitAnswers(payload, option?.value))
  }
  const { answersRef, applyFieldPatch: patchField, advanceOrSubmitFromStep, enterNextOrSubmit, submitForm } = useAskCardAnswers({
    ask: displayAsk, isStepper, isSingleConfirm, isSingleQuickChoice, lastStepIndex, submittingRef, submitLockedRef,
    submitAnswers: submitDraft, focusStepPrimaryControl, setActiveStep,
  })
  // The stepper and keyboard read this ref synchronously, including on the same event as a patch.
  answersRef.current = answers
  const applyFieldPatch: AskCardAnswers['applyFieldPatch'] = (index, patch, meta) => {
    const current = draftStore.getState()
    if (current.submitting !== null) return current.answers
    answersRef.current = current.answers
    const next = patchField(index, patch, meta)
    draftStore.setState({ answers: next })
    return next
  }
  const { handleSharedKeyDown, optionFocusReqs, customFocusSignals } = useAskCardKeyboard({
    ask: displayAsk, isStepper, isSingleConfirm, lastStepIndex, formRef, cancelBtnRef, safeActiveStepRef, answersRef, submittingRef,
    isWindowShortcutOwner, focusStepPrimaryControl, submitAnswers: submitDraft, applyFieldPatch, advanceOrSubmitFromStep, setActiveStep,
    disabled: collapsed || useSheet || submitting !== null,
  })
  useEffect(() => {
    if (!isStepper) return
    const first = displayAsk.fields.findIndex(({ name }) => Object.hasOwn(fieldErrors, name))
    if (first >= 0) setActiveStep(first)
  }, [fieldErrors, displayAsk.fields, isStepper])
  useAskCardFocusRequest(focusRequest, focusStepPrimaryControl, safeActiveStepRef, collapseBtnRef)

  const dirtySink = useConversationDirtySink()
  const isDraftDirty = submitting !== null || (layout.kind === 'simple' && !areAskAnswersEqual(answers, ask.initialValues)) ||
    (layout.kind === 'json' && json !== initialJson) || (layout.kind === 'form' && form !== undefined)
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

  const missingRequiredCount = useMemo(() => missingRequiredFields(displayAsk, answers).length, [displayAsk, answers])
  const visibleDescription = snapshot?.source === 'description' ? snapshot.prefix : descText.trim() ? descText : undefined
  const activeChoiceField = resolveAskKeyboardChoiceTarget(displayAsk, isStepper, safeActiveStep)?.field
  const shortcutHint = isStepper && displayAsk.fields[safeActiveStep] !== undefined
    ? t('composer.ask.shortcutHintStepper')
    : activeChoiceField !== undefined
      ? t(isMultiChoiceField(activeChoiceField) ? 'composer.ask.shortcutHintMulti' : 'composer.ask.shortcutHint')
      : resolveConfirmStepIndex(displayAsk, isStepper, safeActiveStep) >= 0 ? '1 / 2 · ←→ · Enter · Esc' : null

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

  const body = (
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

      {displayAsk.fields.length > 0 ? (
        <Stack gap="sm" className="ask-dock-fields">
          {displayAsk.fields.map((field, index) => {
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
                onSingleOptionEnter={(optValue) => advanceOrSubmitFromStep(index, applyFieldPatch(index, { [field.name]: optValue }))}
                onEnterNextOrSubmit={() => enterNextOrSubmit(index)}
                onExitTextToCard={() => formRef.current?.focus()}
              />
            )
            return (
              <div key={field.name} className="ask-dock-step-panel" hidden={isStepper && index !== safeActiveStep}>
                {promoteLabelToHeader ? (
                  <div className="ask-dock-field">{control}{fieldErrors[field.name] && <HelperText>{fieldErrors[field.name]}</HelperText>}</div>
                ) : (
                  <Field className="ask-dock-field" label={fieldLabel} required={!isQuestion && field.required === true} htmlFor={field.type === 'confirm' || field.type === 'choice' ? false : fieldId} error={fieldErrors[field.name]}>
                    {control}
                  </Field>
                )}
              </div>
            )
          })}
        </Stack>
      ) : null}

      {layout.kind === 'form' && draft && (
        <SchemaForm fields={layout.fields} locale={locale} values={draft.values} touched={draft.touched}
          fieldErrors={{ ...fieldErrors, ...localErrors }} disabled={submitting !== null} inline
          onFieldChange={(key, value: SchemaFormDraftValue | undefined) => {
            const current = draftStore.getState().form ?? layout.initial
            const values = { ...current.values }
            if (value === undefined) delete values[key]
            else values[key] = value
            draftStore.setState({ form: { values, touched: { ...current.touched, [key]: true } } })
            setLocalErrors({})
          }} />
      )}
      {layout.kind === 'json' && (
        <Field label={t('composer.ask.jsonAnswers')} error={jsonError ? t('composer.ask.invalidJsonObject') : undefined}>
          <Textarea mono value={json} rows={5} invalid={jsonError} disabled={submitting !== null}
            onChange={(event) => { draftStore.setState({ json: event.target.value }); setJsonError(false) }} />
        </Field>
      )}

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
  )
  const actions = (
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
      {ask.decisions !== undefined ? (
        <Stack direction="horizontal" justify="end" wrap gap="xs">
          {[...ask.decisions].sort((left, right) => Number(left === defaultDecision) - Number(right === defaultDecision)).map((decision: AskDecision) => (
            <Button key={decision.value} data-ask-decision={decision.value} size="sm" variant={decision === defaultDecision ? 'primary' : 'secondary'}
              title={decision.description && resolveLocalizedText(decision.description, locale)}
              disabled={submitLocked || submitting !== null || decision.validateAnswers && missingRequiredCount > 0}
              onClick={() => void submitDraft(answers, decision)}>{resolveLocalizedText(decision.label, locale)}</Button>
          ))}
        </Stack>
      ) : isSingleConfirm ? null : isStepper && safeActiveStep < lastStepIndex && missingRequiredCount > 0 ? (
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
  )
  const card = (
    <form
      ref={formRef}
      className={`ask-dock ask-dock--${askKind}${compact ? ' ask-dock--compact' : ''}`}
      data-ask-kind={askKind}
      data-collapsed={collapsed ? 'true' : undefined}
      tabIndex={-1}
      noValidate
      onKeyDown={(e) => handleSharedKeyDown(e, 'form')}
      onSubmit={(e) => { e.preventDefault(); if (!collapsed && !useSheet) void submitForm() }}
    >
      <div className="ask-dock-header">
        <span className="ask-dock-title">{headerTitle}</span>
        {isStepper && !collapsed ? (
          <div className="ask-dock-step-nav">
            <button type="button" className="ask-dock-step-nav-btn" aria-label={t('composer.ask.stepPrev')} title={t('composer.ask.stepPrev')} disabled={submitting !== null || safeActiveStep === 0} onClick={goToPrevStep}>
              <HelmxIcon name="chevron-left" size={13} />
            </button>
            <span className="ask-dock-step-counter tabular-nums" aria-live="polite">
              {t('composer.ask.stepCounter', { current: safeActiveStep + 1, total: displayAsk.fields.length })}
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
      ) : useSheet ? (
        <>
          {visibleDescription !== undefined ? <div className="ask-dock-desc">{visibleDescription}</div> : null}
          <Stack direction="horizontal" justify="end">
            <DialogTrigger asChild><Button size="sm" variant="primary">{t('composer.ask.openAnswerForm')}</Button></DialogTrigger>
          </Stack>
        </>
      ) : <>{body}{actions}</>}
    </form>
  )
  if (!useSheet) return card
  return (
    <Dialog open={sheetOpen && (isPrimaryCard || compact) && !collapsed} onOpenChange={setSheetOpen}>
      {card}
      <MobileSheet heading={<DialogTitle>{headerTitle}</DialogTitle>}>
        <form noValidate onSubmit={(event) => { event.preventDefault(); void submitForm() }}>
          <Stack gap="md">{body}{actions}</Stack>
        </form>
      </MobileSheet>
    </Dialog>
  )
}
