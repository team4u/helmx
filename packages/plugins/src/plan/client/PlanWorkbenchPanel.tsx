/**
 * Plan workbench panel (`workbenchPanel` for builtin:plan).
 * Subscribes to `usePluginSessionDocState('plan')` and renders mode state,
 * current draft markdown (with inline human editing & CAS conflict detection),
 * latest approved artifact metadata, and mode toggle.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  Card,
  CopyButton,
  EmptyState,
  ErrorText,
  Field,
  HelmxIcon,
  Input,
  KvGrid,
  LoadingState,
  MarkdownEditor,
  MonoId,
  PaneToolbar,
  SegmentedControl,
  Stack,
  formatCompactTimestamp,
  resolveLocalizedText,
  usePersistedState,
} from '@helmx/ui'
import {
  MarkdownView,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
  usePluginSessionDocState,
} from '@helmx/plugin-client'
import {
  PLAN_COPY,
  planActionFailedNotice,
  planDiffSkippedLabel,
  planDiffTabLabel,
  planHandoffConversationLabel,
  planModeLabel,
  planStaleDraftWarning,
  planUpdatedLabel,
  planVersionLabel,
} from './copy.ts'
import { computePlanDraftDiff, type PlanDraftDiffResult } from './diff.ts'
import { isPlanEligibleConversation, parsePlanSessionView } from './models.ts'
import { PLAN_SESSION_DOC, type PlanSessionView } from './types.ts'

const DEFAULT_NORMAL_VIEW: PlanSessionView = { mode: 'normal', awaitingApproval: false }

interface EditingDraftState {
  baseVersion: number
  title: string
  markdown: string
}

type PlanViewMode = 'preview' | 'diff'

const parsePersistedPlanViewMode = (raw: unknown): PlanViewMode | undefined =>
  raw === 'preview' || raw === 'diff' ? raw : undefined

function PlanDiffSection({ diffResult, locale }: { diffResult: PlanDraftDiffResult; locale: 'en' | 'zh-CN' }): ReactNode {
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  if (diffResult.kind === 'too_large') return <Callout tone="info">{t(PLAN_COPY.diffTooLarge)}</Callout>
  if (!diffResult.hasChanges) return <div className="text-muted">{t(PLAN_COPY.diffNoChanges)}</div>
  return (
    <Stack gap="xs">
      {diffResult.titleChanged ? (
        <div className="plan-diff-title-change flex-row flex-wrap text-sm">
          <span className="plan-diff-title-label">{t(PLAN_COPY.diffTitleChanged)}</span>
          <span className="plan-diff-title-prev">{diffResult.prevTitle}</span>
          <HelmxIcon name="arrow-right" size={12} />
          <span className="plan-diff-title-next font-medium">{diffResult.nextTitle}</span>
        </div>
      ) : null}
      {diffResult.hunks.length > 0 ? (
        <div className="plan-diff-view flex-col mono selectable">
          {diffResult.hunks.map((hunk, hunkIdx) => (
            <Fragment key={hunkIdx}>
              {hunk.skippedBefore > 0 ? (
                <div className="plan-diff-hunk-gap text-xs">{planDiffSkippedLabel(hunk.skippedBefore, locale)}</div>
              ) : null}
              {hunk.rows.map((row, rowIdx) => (
                <div
                  key={`${hunkIdx}-${rowIdx}`}
                  className={
                    row.kind === 'add'
                      ? 'plan-diff-row w-full plan-diff-row--add'
                      : row.kind === 'remove'
                        ? 'plan-diff-row w-full plan-diff-row--remove'
                        : 'plan-diff-row w-full'
                  }
                >
                  <span className="plan-diff-ln tabular-nums">{row.oldLine ?? ''}</span>
                  <span className="plan-diff-ln tabular-nums">{row.newLine ?? ''}</span>
                  <span className="plan-diff-sign">{row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}</span>
                  <code className="plan-diff-code min-w-0">{row.text === '' ? ' ' : row.text}</code>
                </div>
              ))}
            </Fragment>
          ))}
          {diffResult.trailingSkipped > 0 ? (
            <div className="plan-diff-hunk-gap text-xs">{planDiffSkippedLabel(diffResult.trailingSkipped, locale)}</div>
          ) : null}
        </div>
      ) : null}
    </Stack>
  )
}

function PlanWorkbenchPanelInner({
  conversationId,
  onDirtyChange,
}: {
  conversationId: number
  onDirtyChange?: (dirty: boolean) => void
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const markdownFieldId = useId()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const docState = usePluginSessionDocState<unknown>(PLAN_SESSION_DOC, { conversationId })
  const rawDocRef = useRef<unknown>(docState.data)
  rawDocRef.current = docState.data

  const [pendingView, setPendingView] = useState<{ conversationId: number; baseDoc: unknown; view: PlanSessionView } | null>(null)
  const [editing, setEditing] = useState<EditingDraftState | null>(null)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const wasEditingRef = useRef(false)
  const prevConversationIdRef = useRef(conversationId)
  const [viewMode, setViewMode, clearViewMode] = usePersistedState<PlanViewMode>('view-mode', 'preview', {
    scopeKey: `conv:${conversationId}`,
    tier: 'local',
    parse: parsePersistedPlanViewMode,
  })

  useEffect(() => {
    if (prevConversationIdRef.current === conversationId) return
    prevConversationIdRef.current = conversationId
    setEditing(null)
  }, [conversationId])

  const isEditing = editing !== null
  useEffect(() => {
    onDirtyChange?.(isEditing)
  }, [onDirtyChange, isEditing])

  useEffect(() => {
    const justEnteredEdit = isEditing && !wasEditingRef.current
    wasEditingRef.current = isEditing
    if (justEnteredEdit) {
      titleInputRef.current?.focus({ preventScroll: true })
    }
  }, [isEditing])

  useEffect(() => {
    setPendingView((prev) =>
      prev && prev.conversationId === conversationId && prev.baseDoc === docState.data ? prev : null,
    )
  }, [conversationId, docState.data])

  const formatErr = (label: { en: string; 'zh-CN': string }) => (err: unknown) =>
    planActionFailedNotice(t(label), err instanceof Error ? err.message : String(err), locale)
  const toggleAction = usePluginAction({ notifyError: true, formatError: formatErr(PLAN_COPY.actionToggle) })
  const saveDraftAction = usePluginAction({ notifyError: true, formatError: formatErr(PLAN_COPY.actionUpdateDraft) })

  const docView = parsePlanSessionView(docState.data)
  const hasActionOverride =
    pendingView !== null && pendingView.conversationId === conversationId && pendingView.baseDoc === docState.data
  const effectiveView = hasActionOverride ? pendingView.view : (docView ?? DEFAULT_NORMAL_VIEW)

  const applyViewOverride = (baseDoc: unknown, raw: unknown): void => {
    const parsed = parsePlanSessionView(raw)
    if (parsed && rawDocRef.current === baseDoc) setPendingView({ conversationId, baseDoc, view: parsed })
  }

  const handleToggle = (): void => {
    const baseDoc = rawDocRef.current
    void toggleAction.run('toggle', { conversationId }, { conversationId, onSuccess: (raw) => applyViewOverride(baseDoc, raw) })
  }

  const handleSaveDraft = (): void => {
    if (!editing || saveDraftAction.pending) return
    const trimmedTitle = editing.title.trim()
    if (!trimmedTitle || !editing.markdown.trim()) return
    const baseDoc = rawDocRef.current
    void saveDraftAction.run(
      'update_draft',
      { conversationId, title: trimmedTitle, markdown: editing.markdown, expectedVersion: editing.baseVersion },
      {
        conversationId,
        onSuccess: (raw) => {
          applyViewOverride(baseDoc, raw)
          setEditing(null)
        },
      },
    )
  }

  const isPlanning = effectiveView.mode === 'planning'
  const modeTone = effectiveView.awaitingApproval ? 'warn' : isPlanning ? 'accent' : 'neutral'
  const modeText = planModeLabel(effectiveView.mode, effectiveView.awaitingApproval, locale)
  const { draft, previousDraft, approved } = effectiveView

  const hasLoadedView = docView !== undefined || hasActionOverride
  useEffect(() => {
    if ((editing !== null || (hasLoadedView && previousDraft === undefined)) && viewMode !== 'preview') {
      clearViewMode()
    }
  }, [editing, hasLoadedView, previousDraft, viewMode, clearViewMode])

  const diffResult = useMemo(
    () => (draft && previousDraft ? computePlanDraftDiff(previousDraft, draft) : null),
    [draft, previousDraft],
  )

  const startEditing = (): void => {
    if (draft) setEditing({ baseVersion: draft.version, title: draft.title, markdown: draft.markdown })
  }

  const draftSubtitle = draft ? (
    <Stack direction="horizontal" gap="xs" align="center" wrap>
      <Badge tone="neutral" mono>{planVersionLabel(draft.version)}</Badge>
      {draft.updatedAt > 0 ? (
        <span className="tabular-nums">{planUpdatedLabel(formatCompactTimestamp(draft.updatedAt), locale)}</span>
      ) : null}
    </Stack>
  ) : undefined

  const approvedItems = approved
    ? [
        {
          key: t(PLAN_COPY.approvedKvPlan),
          value: (
            <Stack direction="horizontal" gap="xs" align="center" wrap>
              <span>{approved.title}</span>
              <Badge tone="neutral" mono>{planVersionLabel(approved.version)}</Badge>
            </Stack>
          ),
        },
        {
          key: t(PLAN_COPY.approvedKvArtifact),
          value: (
            <Button variant="inline" size="xs" icon="file-text" onClick={() => ctx.openArtifact(approved.artifactId)}>
              {approved.artifactName}
            </Button>
          ),
        },
        { key: t(PLAN_COPY.approvedKvArtifactId), value: <MonoId value={approved.artifactId} /> },
        ...(approved.approvedAt > 0
          ? [{ key: t(PLAN_COPY.approvedKvApprovedAt), value: <span className="tabular-nums">{formatCompactTimestamp(approved.approvedAt)}</span> }]
          : []),
        {
          key: t(PLAN_COPY.approvedKvHandoff),
          value: t(
            approved.handoffConversationId !== undefined
              ? PLAN_COPY.handoffCrossProfile
              : approved.handoffUsed
                ? PLAN_COPY.handoffYes
                : PLAN_COPY.handoffNo,
          ),
        },
        ...(approved.executionProfileId
          ? [{ key: t(PLAN_COPY.approvedKvExecutionProfile), value: <span className="mono">{approved.executionProfileId}</span> }]
          : []),
        ...(approved.handoffConversationId !== undefined
          ? [
              {
                key: t(PLAN_COPY.approvedKvHandoffConversation),
                value: (
                  <Button
                    variant="inline"
                    size="xs"
                    icon="arrow-right"
                    onClick={() => ctx.openScreen(`conversation:${approved.handoffConversationId}`)}
                  >
                    {planHandoffConversationLabel(approved.handoffConversationId, locale)}
                  </Button>
                ),
              },
            ]
          : []),
        ...(approved.executionModel
          ? [{ key: t(PLAN_COPY.approvedKvExecutionModel), value: <span className="mono">{approved.executionModel}</span> }]
          : []),
      ]
    : undefined

  return (
    <Stack gap="md" className="plan-workbench">
      <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
        <span className="plan-workbench-title min-w-0">
          <HelmxIcon name="list-tree" size={14} />
          <span>{t(PLAN_COPY.panelTitle)}</span>
          <Badge tone={modeTone}>{modeText}</Badge>
        </span>
        <Button
          size="sm"
          variant={isPlanning ? 'secondary' : 'primary'}
          icon={isPlanning ? 'x' : 'list-tree'}
          pending={toggleAction.pending}
          disabled={toggleAction.pending}
          onClick={handleToggle}
        >
          {t(isPlanning ? PLAN_COPY.exitPlanning : PLAN_COPY.enterPlanning)}
        </Button>
      </Stack>

      {docState.status === 'loading' && docView === undefined && !hasActionOverride ? (
        <LoadingState label={t(PLAN_COPY.loading)} />
      ) : docState.status === 'error' && docView === undefined ? (
        <Callout tone="err" title={t(PLAN_COPY.loadError)}>
          <Stack gap="xs">
            {docState.error ? <ErrorText>{docState.error}</ErrorText> : null}
            <div>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={docState.retry}>{t(PLAN_COPY.retry)}</Button>
            </div>
          </Stack>
        </Callout>
      ) : (
        <>
          {draft ? (
            <Card
              variant="elevated"
              className="plan-draft-card"
              title={draft.title}
              subtitle={draftSubtitle}
              actions={
                editing === null ? (
                  <Stack direction="horizontal" gap="xs" align="center">
                    <Button variant="ghost" size="sm" icon="edit-3" onClick={startEditing}>{t(PLAN_COPY.editDraft)}</Button>
                    {draft.markdown.trim() !== '' ? <CopyButton text={draft.markdown} label={t(PLAN_COPY.copyDraft)} /> : null}
                  </Stack>
                ) : undefined
              }
            >
              {editing ? (
                <form
                  className="plan-editor flex-col"
                  onSubmit={(e) => { e.preventDefault(); handleSaveDraft() }}
                  onKeyDown={(e) => {
                    if (e.defaultPrevented) return
                    if (e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229) return
                    if (
                      e.key === 'Escape' &&
                      !e.altKey &&
                      !e.ctrlKey &&
                      !e.metaKey &&
                      !e.shiftKey &&
                      !saveDraftAction.pending
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditing(null)
                    }
                  }}
                >
                  {draft.version !== editing.baseVersion ? (
                    <Callout tone="warn">
                      <Stack gap="xs">
                        <span>{planStaleDraftWarning(draft.version, locale)}</span>
                        <div>
                          <Button type="button" size="xs" variant="secondary" icon="rotate-cw" onClick={startEditing}>
                            {t(PLAN_COPY.loadLatestDraft)}
                          </Button>
                        </div>
                      </Stack>
                    </Callout>
                  ) : null}
                  <Field label={t(PLAN_COPY.editTitleLabel)} required>
                    <Input
                      ref={titleInputRef}
                      size="sm"
                      value={editing.title}
                      disabled={saveDraftAction.pending}
                      onChange={(e) => setEditing((prev) => (prev ? { ...prev, title: e.target.value } : null))}
                    />
                  </Field>
                  <Field label={t(PLAN_COPY.editMarkdownLabel)} required htmlFor={markdownFieldId}>
                    <MarkdownEditor
                      id={markdownFieldId}
                      variant="document"
                      promptSafe
                      className="plan-editor-markdown"
                      aria-label={t(PLAN_COPY.editMarkdownLabel)}
                      value={editing.markdown}
                      disabled={saveDraftAction.pending}
                      minRows={10}
                      onSave={handleSaveDraft}
                      onChange={(nextMarkdown) => setEditing((prev) => (prev ? { ...prev, markdown: nextMarkdown } : null))}
                    />
                  </Field>
                  <Stack direction="horizontal" align="center" justify="end" gap="sm">
                    <Button type="button" variant="ghost" size="sm" disabled={saveDraftAction.pending} onClick={() => setEditing(null)}>
                      {t(PLAN_COPY.cancelEdit)}
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      icon="save"
                      pending={saveDraftAction.pending}
                      disabled={saveDraftAction.pending || editing.title.trim() === '' || editing.markdown.trim() === ''}
                    >
                      {t(PLAN_COPY.saveDraft)}
                    </Button>
                  </Stack>
                </form>
              ) : (
                <>
                  {previousDraft && diffResult ? (
                    <PaneToolbar
                      surface="transparent"
                      border="none"
                      className="plan-view-bar"
                      label={t(PLAN_COPY.viewModeAria)}
                      start={
                        <SegmentedControl<'preview' | 'diff'>
                          size="sm"
                          aria-label={t(PLAN_COPY.viewModeAria)}
                          value={viewMode}
                          onValueChange={(next) => (next === 'preview' ? clearViewMode() : setViewMode(next))}
                          items={[
                            { value: 'preview', label: t(PLAN_COPY.viewModePreview) },
                            { value: 'diff', label: planDiffTabLabel(previousDraft.version, locale) },
                          ]}
                        />
                      }
                      meta={
                        diffResult.kind === 'diff' ? (
                          <span className="plan-diff-stats flex-row mono font-medium tabular-nums">
                            <span className="plan-diff-stat-add">+{diffResult.addedLines}</span>
                            <span className="plan-diff-stat-del">-{diffResult.removedLines}</span>
                          </span>
                        ) : undefined
                      }
                    />
                  ) : null}
                  {viewMode === 'diff' && previousDraft && diffResult ? (
                    <PlanDiffSection diffResult={diffResult} locale={locale} />
                  ) : draft.markdown.trim() !== '' ? (
                    <MarkdownView className="plan-markdown selectable" text={draft.markdown} conversationId={conversationId} />
                  ) : (
                    <div className="text-muted">{t(PLAN_COPY.draftEmptyMarkdown)}</div>
                  )}
                </>
              )}
            </Card>
          ) : (
            <EmptyState compact icon="list-tree" title={t(PLAN_COPY.emptyTitle)} hint={t(PLAN_COPY.emptyHint)} />
          )}

          {approvedItems ? (
            <Card variant="subtle" className="plan-approved-card" title={t(PLAN_COPY.approvedSectionTitle)}>
              <KvGrid items={approvedItems} />
            </Card>
          ) : null}
        </>
      )}
    </Stack>
  )
}

export function PlanWorkbenchPanel(props?: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const conversationId = props?.conversation?.id ?? ctx.conversationId

  if (conversationId === undefined) {
    return (
      <div className="plan-workbench">
        <EmptyState compact icon="list-tree" title={t(PLAN_COPY.noConversation)} />
      </div>
    )
  }
  if (props?.conversation && !isPlanEligibleConversation(props.conversation)) {
    return (
      <div className="plan-workbench">
        <EmptyState compact icon="list-tree" title={t(PLAN_COPY.ineligibleConversation)} />
      </div>
    )
  }
  return <PlanWorkbenchPanelInner conversationId={conversationId} onDirtyChange={props?.onDirtyChange} />
}
