/**
 * Workflow Library fullscreen view (`screen` extension point) + Definition DetailDrawer.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, ConfirmDialog, CopyButton, DetailDrawer, EmptyState, HelmxIcon, KvGrid, List,
  ListRow, LoadingState, PaneToolbar, Screen, ScreenSection, ScreenToolbar, SearchBox, SegmentedControl,
  Select, StatusLight, TabCount, Tabs, TabsContent, TabsList, TabsTrigger, formatBytes, formatTime, usePersistedState,
} from '@helmx/ui'
import { usePluginContext, useScreenDrawer } from '@helmx/plugin-client'
import type { WorkflowPresetView, WorkflowRunStatus, WorkflowRunSummary } from '../../contracts-types.js'
import { WorkflowLaunchForm, type RunTargetMode } from './WorkflowArgsForm.js'
import { WorkflowPresetDrawer, type PresetDraftSeed } from './WorkflowPresetDrawer.js'
import { RetryableErrorCallout, WorkflowRunListSection } from './WorkflowRunDetail.js'
import { WorkflowRunDrawer } from './WorkflowRunDrawer.js'
import {
  COPY, SPIN_CLASS, dateRuleIssueMessage, libDeleteConfirmDesc, libDeletedNotice, libDetailInvalid, libImportEmptyFile,
  libImportInvalidResponse, libImportOverwriteDesc, libImportReadFailed, libImportSavedNotice, libImportTooLarge,
  libMetadataErrorText, libNoMatch, libPhasesSummary, libRunsNoMatch,
  libRunsResumeFailedStandaloneLabel, libRunsSubtitle, libSchemaFieldsBadge, libSubtitle, presetRunConfirmDesc, statusLabel,
} from './copy.js'
import {
  buildWorkflowDateRules, collectWorkflowDateFields, dateRuleDraftPointers,
  type WorkflowDateRuleDraft,
} from './date-rule-model.js'
import {
  buildTargetPayload, useAsyncRequest, useConversationsById, useLatestRef, useResumeFailedRuns, useT,
  useWorkflowAction, useWorkflowArgsState, useWorkflowLibrary, useWorkflowPresets, useWorkflowRunsQuery, useWorkflowRunsSignal,
} from './hooks.js'
import { executionLightStatus, extractSchemaFormFields, statusFromRun } from './models.js'
import {
  asPlainRecord, buildWorkflowEditRequest, canQuickRunWorkflow, filterSavedWorkflows,
  filterWorkflowPresets, filterWorkflowRuns, firstLineOf, parseWorkflowDetail, parseWorkflowRunResult,
  parseWorkflowSaveResult, type SavedWorkflowDetailView, type SavedWorkflowView,
} from './parsers.js'

export interface WorkflowLibraryScreenProps extends ScreenProps { inlineDrawer?: boolean }
type RunsModeFilter = 'all' | 'standalone' | 'conversation'
type RunsStatusFilter = 'all' | WorkflowRunStatus
const parseEnum = <T extends string>(valid: ReadonlySet<T>) => (raw: unknown): T | undefined => (typeof raw === 'string' && valid.has(raw as T) ? (raw as T) : undefined)
const parseRunsModeFilter = parseEnum(new Set<RunsModeFilter>(['all', 'standalone', 'conversation']))
const parseRunsStatusFilter = parseEnum(new Set<RunsStatusFilter>(['all', 'running', 'completed', 'failed', 'aborted']))

const NEW_PRESET_TOKEN = '__new__'
const MAX_IMPORT_CHARS = 524_288

function presetTargetSummary(p: WorkflowPresetView): string {
  const cwd = p.cwd ? (() => { const n = p.cwd.replace(/[\\/]+$/, ''), s = n.split(/[\\/]/); return !n ? p.cwd : s.length <= 2 ? n : `…/${s.slice(-2).join('/')}` })() : undefined
  return [p.workflowName, p.nodeId && p.nodeId !== 'local' ? p.nodeId : undefined, cwd].filter(Boolean).join(' · ')
}

interface WorkflowRunSeed {
  workflowName: string; mode: RunTargetMode; nodeId?: string; cwd?: string; profileId?: string
  conversationId?: number; args?: Record<string, unknown>; argsRedacted?: boolean; nonce: number
}

const isAlreadyExistsErr = (err: unknown): boolean => {
  const r = asPlainRecord(err)
  return r?.['code'] === 'workflow_already_exists' || (r?.['status'] === 409 && typeof r['message'] === 'string' && r['message'].includes('already exists'))
}
const readErrName = (err: unknown): string | undefined => {
  const n = asPlainRecord(asPlainRecord(err)?.['details'])?.['name']
  return typeof n === 'string' && n.trim() ? n.trim() : undefined
}
const createdConversationId = (raw: unknown): number | undefined => {
  const rec = asPlainRecord(raw), candidate = rec?.['id'] ?? asPlainRecord(rec?.['conversation'])?.['id']
  return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0 ? candidate : undefined
}
const seedDraft = (seed?: WorkflowRunSeed) => ({
  mode: seed?.mode ?? ('standalone' as RunTargetMode), nodeId: seed?.nodeId ?? 'local',
  cwd: seed?.cwd ?? '', profileId: seed?.profileId ?? '', conversationId: seed?.conversationId !== undefined ? String(seed.conversationId) : '',
})

function WorkflowLibraryDrawer({ item, initialRunSeed, inline, onClose, onDeleted, onRunStarted, onOpenRun, onSaveAsPreset }: {
  item: SavedWorkflowView; initialRunSeed?: WorkflowRunSeed; inline?: boolean; onClose: () => void
  onDeleted: () => void; onRunStarted: (run: WorkflowRunSummary | undefined) => void; onOpenRun: (run: WorkflowRunSummary) => void; onSaveAsPreset: (seed: PresetDraftSeed) => void
}): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const [drawerTab, setDrawerTab] = useState<'run' | 'runs' | 'source'>('run')
  const [draft, setDraft] = useState(() => seedDraft(initialRunSeed?.workflowName === item.name ? initialRunSeed : undefined))
  const patchDraft = (patch: Partial<typeof draft>) => setDraft((p) => ({ ...p, ...patch }))
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [bindPending, setBindPending] = useState(false)
  const [bindError, setBindError] = useState<string | undefined>(undefined)
  // 改参重跑与历史回填不带规则：日期已物化进 args，需要时在此重新选择。
  const [dateRules, setDateRules] = useState<WorkflowDateRuleDraft[]>([])

  const detailReq = useAsyncRequest<SavedWorkflowDetailView>(async () => {
    const parsed = parseWorkflowDetail(await ctx.callAction('get', { name: item.name }))
    if (!parsed) throw new Error(libDetailInvalid(locale))
    return parsed
  }, { key: item.name, resetKey: item.name, keepLoadingOnReload: true })
  const detail = detailReq.data
  const argsState = useWorkflowArgsState(detail?.inputSchema ?? item.inputSchema)
  const { conversationsById } = useConversationsById(), signal = useWorkflowRunsSignal()
  const currentConversation = ctx.conversationId !== undefined ? conversationsById.get(ctx.conversationId) : undefined
  const runCtl = useWorkflowAction(() => COPY.run, false), deleteCtl = useWorkflowAction(() => COPY.delete, false)
  const itemSchemaRef = useLatestRef(item.inputSchema), seedRef = useLatestRef(initialRunSeed), clearDelErrRef = useLatestRef(deleteCtl.clearError)

  const applySeed = useCallback((seed: WorkflowRunSeed | undefined, schema: Record<string, unknown> | undefined) => {
    const matched = seed?.workflowName === item.name ? seed : undefined
    setDrawerTab('run'); setDraft(seedDraft(matched)); argsState.reset(schema, matched?.args); setDateRules([])
  }, [item.name, argsState.reset])

  useEffect(() => { setConfirmOpen(false); clearDelErrRef.current(); applySeed(seedRef.current, itemSchemaRef.current) }, [item.name, applySeed, clearDelErrRef, seedRef, itemSchemaRef])
  useEffect(() => { if (initialRunSeed?.workflowName === item.name) applySeed(initialRunSeed, detail?.inputSchema ?? itemSchemaRef.current) }, [initialRunSeed?.nonce, item.name, applySeed])
  useEffect(() => { argsState.mergeDefaults(detail?.inputSchema) }, [detail?.inputSchema, argsState.mergeDefaults])

  const defRunsQuery = useWorkflowRunsQuery({ savedName: item.name, limit: 50, enabled: drawerTab === 'runs', refreshKey: signal?.rev ?? 0 })
  const editRequestText = useMemo(() => buildWorkflowEditRequest(item.name, { description: detail?.description }, locale), [item.name, detail?.description, locale])
  const effectiveBrowseNodeId = draft.nodeId || currentConversation?.nodeId || 'local'

  const governedDateFields = useMemo(() => dateRuleDraftPointers(dateRules), [dateRules])
  const dateFields = useMemo(() => collectWorkflowDateFields(argsState.fields), [argsState.fields])
  const buildDateRules = () => {
    const built = buildWorkflowDateRules(dateRules, dateFields)
    if (built.ok) return built.rules
    argsState.setError(dateRuleIssueMessage(built.reason, built.index + 1, locale))
    return undefined
  }

  const handleRun = () => {
    const rules = buildDateRules()
    if (rules === undefined) return
    const resolved = argsState.resolveArgs({ omitPaths: [...governedDateFields] })
    if (!resolved.ok) return
    const dateRulePayload = rules.length > 0 ? { dateRules: rules } : {}
    const payload: Record<string, unknown> = { name: item.name, ...buildTargetPayload({ nodeId: draft.nodeId, cwd: draft.cwd, profileId: draft.profileId, args: resolved.args }), ...dateRulePayload }
    void runCtl.run('run', payload, {
      onSuccess: (raw) => { onRunStarted(parseWorkflowRunResult(raw)) },
      onError: argsState.applyServerError,
    })
  }
  const handleBindNewConversation = async () => {
    if (bindPending) return
    setBindPending(true)
    setBindError(undefined)
    try {
      const hasRuntimeModel = currentConversation?.runtimeModelOverride === true
      const created = await ctx.callAction('create', {
        title: item.name,
        ...(currentConversation?.profileId ? { profileId: currentConversation.profileId } : {}),
        ...(currentConversation?.nodeId ? { nodeId: currentConversation.nodeId } : {}),
        ...(currentConversation?.cwd ? { cwd: currentConversation.cwd } : {}),
        ...(!hasRuntimeModel && currentConversation?.model ? { model: currentConversation.effectiveModelRef ?? currentConversation.model } : {}),
      }, { pluginId: 'core:conversations' })
      const conversationId = createdConversationId(created)
      if (conversationId === undefined) throw new Error('core:conversations.create returned invalid conversation payload')
      if (hasRuntimeModel && currentConversation?.model) {
        await ctx.callAction('runtime_model', {
          conversationId,
          model: currentConversation.model,
          ...(currentConversation.thinkingLevel ? { thinkingLevel: currentConversation.thinkingLevel } : {}),
          ...(currentConversation.runtimeModelResetOnRunEnd !== undefined ? { resetOnRunEnd: currentConversation.runtimeModelResetOnRunEnd } : {}),
        }, { pluginId: 'core:conversations' })
      } else if (currentConversation?.thinkingLevelOverride && currentConversation.thinkingLevel) {
        await ctx.callAction('update', { conversationId, thinkingLevel: currentConversation.thinkingLevel }, { pluginId: 'core:conversations' })
      }
      ctx.insertComposerText(conversationId, `/workflow:${item.name} `)
      ctx.openScreen(`conversation:${conversationId}`)
    } catch (error) {
      setBindError(error instanceof Error ? error.message : String(error))
    } finally {
      setBindPending(false)
    }
  }
  const handleSaveAsPreset = () => {
    const rules = buildDateRules()
    if (rules === undefined) return
    const resolved = argsState.resolveArgs({ objectOnly: true, omitPaths: [...governedDateFields] })
    if (!resolved.ok) return
    onSaveAsPreset({
      name: item.name, workflowName: item.name,
      ...(buildTargetPayload({ nodeId: draft.nodeId, cwd: draft.cwd, profileId: draft.profileId, args: resolved.args }) as Partial<PresetDraftSeed>),
      ...(rules.length > 0 ? { dateRules: rules } : {}),
    })
  }

  const phases = detail?.phases ?? item.phases, whenToUse = detail?.whenToUse ?? item.whenToUse
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    { key: t(COPY.libKvDescription), value: detail?.description ?? item.description ?? '—' },
    ...(whenToUse !== undefined ? [{ key: t(COPY.libKvWhenToUse), value: whenToUse }] : []),
    { key: t(COPY.libKvPhases), value: phases ? phases.map((p) => p.title).join(' → ') : t(COPY.libPhasesUndeclared) },
  ]
  return (
    <DetailDrawer
      open inline={inline} closeWatcher={false} onClose={onClose} onSubmit={drawerTab === 'run' && !runCtl.pending && !bindPending ? (draft.mode === 'conversation' ? handleBindNewConversation : handleRun) : undefined}
      className="wf-lib-drawer" title={item.name} meta={item.path ?? item.name} closeLabel={t(COPY.close)}
      titleExtra={
        <>
          <Badge tone="neutral" className="tabular-nums">{formatBytes(item.size)}</Badge>
          <Badge tone="neutral" className="tabular-nums">{formatTime(item.updatedAt)}</Badge>
          {argsState.fields.length > 0 ? <Badge tone="neutral">{libSchemaFieldsBadge(argsState.fields.length, locale)}</Badge> : null}
          {item.metadataError ? <Badge tone="warn">{t(COPY.libMetadataBadge)}</Badge> : null}
        </>
      }
      aux={
        <ConfirmDialog
          open={confirmOpen} onOpenChange={setConfirmOpen} inline={inline} danger pending={deleteCtl.pending}
          title={t(COPY.libDeleteTitle)} description={libDeleteConfirmDesc(item.name, locale)}
          confirmText={deleteCtl.pending ? t(COPY.deleting) : t(COPY.libDeleteConfirmBtn)} cancelText={t(COPY.cancel)}
          onConfirm={() => void deleteCtl.run('delete', { name: item.name }, { onSuccess: () => { ctx.notify(libDeletedNotice(item.name, locale)); setConfirmOpen(false); onDeleted() } })}
        />
      }
      footer={
        <>
          <Button variant="danger" size="sm" icon="trash-2" pending={deleteCtl.pending} onClick={() => setConfirmOpen(true)}>{t(COPY.delete)}</Button>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose}>{t(COPY.close)}</Button>
        </>
      }
    >
      {item.metadataError ? <Callout tone="warn">{libMetadataErrorText(item.metadataError, locale)}</Callout> : null}
      {deleteCtl.error ? <Callout tone="err">{deleteCtl.error}</Callout> : null}
      <Tabs variant="underline" size="sm" value={drawerTab} onValueChange={(next) => setDrawerTab(next === 'runs' ? 'runs' : next === 'source' ? 'source' : 'run')}>
        <TabsList>
          <TabsTrigger value="run">{t(COPY.run)}</TabsTrigger>
          <TabsTrigger value="runs"><span>{t(COPY.libTabRuns)}</span>{defRunsQuery.runs !== undefined ? <TabCount>{defRunsQuery.runs.length}</TabCount> : null}</TabsTrigger>
          <TabsTrigger value="source">{t(COPY.libDrawerTabSource)}</TabsTrigger>
        </TabsList>
        <TabsContent value="run" className="wf-lib-tab-panel flex-col gap-3">
          {(detail?.description ?? item.description) ? <div className="text-muted">{detail?.description ?? item.description}</div> : null}
          <WorkflowLaunchForm
            sectioned mode={draft.mode} onModeChange={(mode) => patchDraft({ mode })}
            conversationContent={
              <div className="flex-col gap-2">
                <div className="text-muted">{t(COPY.libBindConversationHint)}</div>
                {bindError ? <Callout tone="err">{bindError}</Callout> : null}
              </div>
            }
            showArgsInConversation={false}
            nodeId={draft.nodeId} onNodeIdChange={(nodeId) => patchDraft({ nodeId })}
            profileId={draft.profileId} onProfileIdChange={(profileId) => patchDraft({ profileId })}
            cwd={draft.cwd} onCwdChange={(cwd) => patchDraft({ cwd })}
            resetKey={item.name} selectSize="sm" inline={inline} argsState={argsState} browseNodeId={effectiveBrowseNodeId}
            dateRules={dateRules} onDateRulesChange={setDateRules}
          />
          <div className="wf-lib-run-actions">
            {draft.mode === 'standalone' && item.metadataError === undefined ? (
              <Button variant="secondary" size="md" icon="bookmark-plus" disabled={runCtl.pending} onClick={handleSaveAsPreset}>{t(COPY.libSaveAsPreset)}</Button>
            ) : null}
            {draft.mode === 'conversation' ? (
              <Button variant="primary" size="md" icon="message-square" data-action="bind-new-conversation" pending={bindPending} onClick={handleBindNewConversation}>{t(COPY.libBindConversationAction)}</Button>
            ) : (
              <Button variant="primary" size="md" icon="play" data-action="run" pending={runCtl.pending} onClick={handleRun}>{t(COPY.run)}</Button>
            )}
          </div>
        </TabsContent>
        <TabsContent value="runs" className="wf-lib-tab-panel flex-col gap-3">
          <WorkflowRunListSection runs={defRunsQuery.runs} loading={defRunsQuery.loading} error={defRunsQuery.error} onRetry={() => void defRunsQuery.reload()} conversationsById={conversationsById} listLabel={t(COPY.libTabRuns)} emptyState={<EmptyState compact title={t(COPY.libRunsNoDefRuns)} />} onSelectRun={onOpenRun} />
        </TabsContent>
        <TabsContent value="source" className="wf-lib-tab-panel flex-col gap-3">
          <KvGrid items={kvItems} />
          <div className="wf-drawer-section flex-col gap-2">
            <div className="wf-section-head flex-between">
              <span className="trace-section-label">{t(COPY.libSourceSection)}</span>
              <Button variant="ghost" size="xs" icon={<HelmxIcon name="rotate-cw" size={11} className={detailReq.loading ? SPIN_CLASS : undefined} />} disabled={detailReq.loading} onClick={() => detailReq.reload()}>{t(COPY.refresh)}</Button>
            </div>
            {detailReq.loading && !detail ? <LoadingState label={t(COPY.loading)} /> : null}
            {detailReq.error ? <RetryableErrorCallout error={detailReq.error} onRetry={() => detailReq.reload()} /> : null}
            {detail ? <><pre className="code-block-pre wf-lib-source selectable"><code>{detail.script}</code></pre><CopyButton text={detail.script} label={t(COPY.libCopySource)} /></> : null}
          </div>
          <div className="wf-drawer-section flex-col gap-2">
            <div className="trace-section-label">{t(COPY.libEditSection)}</div>
            <div className="text-muted">{t(COPY.libEditHint)}</div>
            <pre className="code-block-pre wf-pre selectable"><code>{editRequestText}</code></pre>
            <CopyButton text={editRequestText} label={t(COPY.libCopyEdit)} />
          </div>
        </TabsContent>
      </Tabs>
    </DetailDrawer>
  )
}

export function WorkflowLibraryScreen(props: WorkflowLibraryScreenProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT()
  const { items, error, loading, reload } = useWorkflowLibrary()
  const signal = useWorkflowRunsSignal(), presetsQuery = useWorkflowPresets(signal?.rev ?? 0)
  const { conversationsById } = useConversationsById()

  const activeTab = props.params['tab'] === 'runs' ? 'runs' : 'definitions'
  const queryParam = props.params['q'] ?? ''
  const [queryDraft, setQueryDraft] = useState(queryParam)
  useEffect(() => { setQueryDraft(queryParam) }, [queryParam])

  const filterScope = props.isSplit ? 'split' : 'primary'
  const [runsModeFilter, setRunsModeFilter] = usePersistedState<RunsModeFilter>('runs-mode-filter', 'all', { tier: 'local', scopeKey: filterScope, parse: parseRunsModeFilter })
  const [runsStatusFilter, setRunsStatusFilter] = usePersistedState<RunsStatusFilter>('runs-status-filter', 'all', { tier: 'local', scopeKey: filterScope, parse: parseRunsStatusFilter })

  const [cachedRunsById, setCachedRunsById] = useState<Record<string, WorkflowRunSummary>>({})
  const [presetDraftSeed, setPresetDraftSeed] = useState<PresetDraftSeed | undefined>(undefined)
  const [runDraftSeed, setRunDraftSeed] = useState<WorkflowRunSeed | undefined>(undefined)
  const runSeedNonce = useRef(0), importInputRef = useRef<HTMLInputElement | null>(null)
  const [confirmRunPreset, setConfirmRunPreset] = useState<WorkflowPresetView | undefined>(undefined)
  const [pendingOverwrite, setPendingOverwrite] = useState<{ script: string; name: string } | undefined>(undefined)
  const [localImportError, setLocalImportError] = useState<string | undefined>(undefined)
  const rawWfParam = props.params['wf']
  const rawConversationIdParam = props.params['conversationId']
  const commandConversationId = useMemo(() => {
    const value = rawConversationIdParam !== undefined ? Number(rawConversationIdParam) : undefined
    return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
  }, [rawConversationIdParam])
  const commandRunSeed = useMemo<WorkflowRunSeed | undefined>(() => {
    const workflowName = rawWfParam?.trim()
    if (!workflowName || commandConversationId === undefined) return undefined
    return { workflowName, mode: 'conversation', conversationId: commandConversationId, nonce: 0 }
  }, [commandConversationId, rawWfParam])

  const drawer = useScreenDrawer({ param: 'wf', hasItem: (name) => items === undefined || items.some((i) => i.name === name), scope: props })
  const runDrawer = useScreenDrawer({ param: 'run', hasItem: () => true, scope: props })
  const presetDrawer = useScreenDrawer({ param: 'preset', hasItem: (id) => id === NEW_PRESET_TOKEN || presetsQuery.presets === undefined || presetsQuery.presets.some((p) => p.id === id), scope: props })

  // Strict single-active-drawer precedence: run > preset > definition.
  const selectedRunId = runDrawer.itemId
  const selectedPresetId = selectedRunId === undefined ? presetDrawer.itemId : undefined
  const isCreatingPreset = selectedPresetId === NEW_PRESET_TOKEN
  const selectedPreset = selectedPresetId && !isCreatingPreset ? presetsQuery.presets?.find((p) => p.id === selectedPresetId) : undefined
  const selectedName = selectedRunId === undefined && selectedPresetId === undefined ? drawer.itemId : undefined
  const selectedItem = selectedName !== undefined ? items?.find((i) => i.name === selectedName) : undefined

  const runsQuery = useWorkflowRunsQuery({
    ...(runsModeFilter === 'standalone' ? { standalone: true } : runsModeFilter === 'conversation' ? { standalone: false } : {}),
    ...(runsStatusFilter !== 'all' ? { status: runsStatusFilter } : {}),
    limit: 100, enabled: activeTab === 'runs', refreshKey: signal?.rev ?? 0,
  })
  const batchResume = useResumeFailedRuns(), importCtl = useWorkflowAction(() => COPY.libImportScript, false), quickRunCtl = useWorkflowAction(() => COPY.run)

  const importError = localImportError ?? importCtl.error
  const clearImportErr = () => {
    setLocalImportError(undefined)
    importCtl.clearError()
  }
  const failImport = (msg: string) => {
    setLocalImportError(msg)
    ctx.notify(msg, 'error')
  }

  const submitImport = (script: string, overwrite: boolean, fallbackName: string) => {
    void importCtl.run('save', overwrite ? { script, overwrite: true } : { script }, {
      onSuccess: (raw) => {
        setPendingOverwrite(undefined)
        const parsed = parseWorkflowSaveResult(raw)
        if (!parsed) {
          failImport(libImportInvalidResponse(locale))
          void reload()
          return
        }
        ctx.notify(libImportSavedNotice(parsed.workflow.name, locale))
        void reload()
        void presetsQuery.reload()
        drawer.openItem(parsed.workflow.name, { tab: undefined, run: undefined, preset: undefined })
      },
      onError: (msg, err) => {
        if (!overwrite && isAlreadyExistsErr(err)) {
          importCtl.clearError()
          setPendingOverwrite({ script, name: readErrName(err) ?? fallbackName })
          return
        }
        setPendingOverwrite(undefined)
        ctx.notify(msg, 'error')
      },
    })
  }
  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; e.target.value = ''
    if (!file) return
    clearImportErr()
    if (file.size > MAX_IMPORT_CHARS * 4) return failImport(libImportTooLarge(file.name, locale))
    let script: string
    try { script = await file.text() } catch (err) { return failImport(libImportReadFailed(file.name, err instanceof Error ? err.message : String(err), locale)) }
    if (!script.trim()) return failImport(libImportEmptyFile(file.name, locale))
    if (script.length > MAX_IMPORT_CHARS) return failImport(libImportTooLarge(file.name, locale))
    submitImport(script, false, file.name.replace(/\.(?:m?js)$/i, ''))
  }

  const filteredPresets = useMemo(() => (presetsQuery.presets ? filterWorkflowPresets(presetsQuery.presets, queryDraft) : undefined), [presetsQuery.presets, queryDraft])
  const filteredDefs = useMemo(() => (items ? filterSavedWorkflows(items, queryDraft) : undefined), [items, queryDraft])
  const filteredRuns = useMemo(() => (runsQuery.runs ? filterWorkflowRuns(runsQuery.runs, queryDraft) : undefined), [runsQuery.runs, queryDraft])
  const resumableStandaloneCount = useMemo(() => (runsQuery.runs ?? []).filter((r) => r.conversationId === undefined && r.status === 'failed' && r.resumable === true && r.resumedByRunId === undefined).length, [runsQuery.runs])

  const clearOthers = (keep: 'wf' | 'run' | 'preset', resetTab = false): Record<string, undefined> | undefined => {
    const extra: Record<string, undefined> = {}
    for (const k of ['wf', 'run', 'preset'] as const) if (k !== keep && props.params[k] !== undefined) extra[k] = undefined
    if (resetTab && props.params['tab'] !== undefined) extra['tab'] = undefined
    return Object.keys(extra).length > 0 ? extra : undefined
  }
  const openRun = (run: WorkflowRunSummary) => {
    setCachedRunsById((p) => ({ ...p, [run.id]: run }))
    runDrawer.openItem(run.id, clearOthers('run'))
  }
  const openWf = (name: string) => {
    setRunDraftSeed(commandConversationId === undefined ? undefined : {
      workflowName: name, mode: 'conversation', conversationId: commandConversationId, nonce: ++runSeedNonce.current,
    })
    drawer.openItem(name, clearOthers('wf', true))
  }
  const openPreset = (id: string) => {
    setPresetDraftSeed(undefined)
    presetDrawer.openItem(id, clearOthers('preset', true))
  }
  const openNewPreset = (seed?: PresetDraftSeed) => {
    setPresetDraftSeed(seed)
    presetDrawer.openItem(NEW_PRESET_TOKEN, clearOthers('preset', true))
  }

  const runQuick = (key: string, input: Record<string, unknown>, onAfter?: () => void) =>
    void quickRunCtl.run('run', input, { key, onSuccess: (raw) => { const s = parseWorkflowRunResult(raw); if (s) setCachedRunsById((p) => ({ ...p, [s.id]: s })); onAfter?.() } })
  const execPreset = (p: WorkflowPresetView) => runQuick(`preset:${p.id}`, { preset: p.id }, () => void presetsQuery.reload())

  const extractRunSeed = (run: WorkflowRunSummary) => {
    if (run.argsRedacted) ctx.notify(t(COPY.runArgsRedactedNotice), 'warning')
    const rawArgs = !run.argsRedacted ? asPlainRecord(run.args) : undefined
    return { ...(run.nodeId ? { nodeId: run.nodeId } : {}), ...(run.cwd ? { cwd: run.cwd } : {}), ...(run.profileId ? { profileId: run.profileId } : {}), ...(rawArgs ? { args: rawArgs } : {}) }
  }

  const statusOptions = useMemo(() => [
    { value: 'all', label: t(COPY.libRunsStatusAll) }, { value: 'running', label: statusLabel('working', locale) },
    { value: 'completed', label: statusLabel('done', locale) }, { value: 'failed', label: statusLabel('error', locale) }, { value: 'aborted', label: statusLabel('aborted', locale) },
  ], [locale])
  const hasSavedDefs = (items?.length ?? 0) > 0
  const activeCountText = activeTab === 'runs'
    ? libRunsSubtitle(runsQuery.runs?.length ?? 0, signal?.runningCount ?? (runsQuery.runs ?? []).filter((r) => r.status === 'running').length, locale)
    : libSubtitle(items?.length ?? 0, locale)

  return (
    <Screen
      layout="contained" className="wf-lib-screen" title={t(COPY.libTitle)}
      actions={
        <>
          <input ref={importInputRef} type="file" accept=".js,.mjs,text/javascript,application/javascript" className="sr-only" tabIndex={-1} aria-hidden="true" aria-label={t(COPY.libImportInputAria)} onChange={(e) => void handleImportFile(e)} />
          <Button variant="secondary" size="sm" icon="upload" pending={importCtl.pending} onClick={() => { clearImportErr(); if (importInputRef.current) { importInputRef.current.value = ''; importInputRef.current.click() } }}>
            <span className="pane-action-label">{importCtl.pending ? t(COPY.libImporting) : t(COPY.libImportScript)}</span>
          </Button>
          <Button variant="primary" size="sm" icon="plus" disabled={!hasSavedDefs} title={!hasSavedDefs ? t(COPY.presetsNeedWorkflowHint) : undefined} onClick={() => openNewPreset()}>
            <span className="pane-action-label">{t(COPY.presetsNewButton)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(COPY.libTitle)}
          actions={
            <SearchBox
              variant="toolbar" size="sm" value={queryDraft} ariaLabel={t(COPY.libSearchAria)}
              placeholder={t(activeTab === 'runs' ? COPY.libRunsSearchPlaceholder : COPY.libSearchPlaceholder)}
              onChange={(v) => { setQueryDraft(v); props.setParams({ q: v === '' ? undefined : v }) }}
            />
          }
        >
          <SegmentedControl
            size="sm" aria-label={t(COPY.libTitle)} value={activeTab}
            onValueChange={(next) => props.setParams({ tab: next === 'runs' ? 'runs' : undefined })}
            items={[
              { value: 'definitions', label: t(COPY.libTabDefinitions), ...(items !== undefined ? { badge: <TabCount>{items.length}</TabCount> } : {}) },
              {
                value: 'runs', label: t(COPY.libTabRuns),
                ...((signal?.runningCount ?? 0) > 0 ? { badge: <TabCount>{signal!.runningCount}</TabCount> } : runsQuery.runs !== undefined ? { badge: <TabCount>{runsQuery.runs.length}</TabCount> } : {}),
              },
            ]}
          />
          <span className="text-muted tabular-nums wf-lib-count nowrap">{activeCountText}</span>
        </ScreenToolbar>
      }
    >
      {importError ? <Callout tone="err"><div>{importError}</div><Button variant="ghost" size="xs" onClick={clearImportErr}>{t(COPY.close)}</Button></Callout> : null}

      {activeTab === 'definitions' ? (
        <>
          {presetsQuery.error ? <RetryableErrorCallout error={presetsQuery.error} onRetry={() => void presetsQuery.reload()} /> : null}
          {presetsQuery.presets?.length && filteredPresets?.length ? (
            <ScreenSection collapsible persistKey="wf-presets-section" rule leading={<HelmxIcon name="zap" size={14} />} title={t(COPY.presetsSectionTitle)} count={filteredPresets.length} className="wf-presets-section">
              <List label={t(COPY.presetsSectionTitle)}>
                {filteredPresets.map((preset) => {
                  const unhealthy = preset.health.status !== 'ok', lastRun = preset.lastRun, lastStatus = lastRun ? statusFromRun(lastRun) : undefined
                  const light = unhealthy ? 'warn' : !lastRun ? 'idle' : lastRun.status === 'aborted' ? 'warn' : executionLightStatus(lastStatus!)
                  const targetText = presetTargetSummary(preset)
                  return (
                    <ListRow
                      key={preset.id} data-preset-id={preset.id} className="wf-quick-run-row" selected={selectedPresetId === preset.id}
                      tone={unhealthy ? 'warn' : lastRun?.status === 'failed' ? 'danger' : 'default'} title={preset.name}
                      description={
                        unhealthy && preset.health.message ? <span className="wf-lib-row-warn">{firstLineOf(preset.health.message, 120)}</span>
                          : lastRun?.status === 'failed' && lastRun.error ? <span className="wf-lib-row-err" title={lastRun.error}>{firstLineOf(lastRun.error, 120)}</span>
                          : lastRun?.resultPreview ? <span title={lastRun.resultPreview}>{firstLineOf(lastRun.resultPreview, 120)}</span>
                          : preset.description ? firstLineOf(preset.description, 120)
                          : <span className="mono" title={preset.cwd ?? targetText}>{targetText}</span>
                      }
                      status={<StatusLight status={light} aria-label={unhealthy ? t(COPY.presetsBadgeUnhealthy) : lastStatus ? statusLabel(lastStatus, locale) : t(COPY.presetsNeverRun)} />}
                      actions={
                        <Button variant="secondary" size="xs" icon="play" className="wf-quick-run-btn" pending={quickRunCtl.pendingKey === `preset:${preset.id}`} disabled={unhealthy || quickRunCtl.pending} title={unhealthy ? preset.health.message : undefined} onClick={(e) => { e.stopPropagation(); if (preset.confirmBeforeRun) setConfirmRunPreset(preset); else execPreset(preset) }}>
                          {t(COPY.run)}
                        </Button>
                      }
                      onSelect={() => openPreset(preset.id)}
                    />
                  )
                })}
              </List>
            </ScreenSection>
          ) : null}

          {loading && items === undefined ? <LoadingState label={t(COPY.loading)} /> : null}
          {error ? <RetryableErrorCallout error={error} onRetry={() => void reload()} /> : null}
          {items?.length === 0 && !error ? <EmptyState icon={<HelmxIcon name="workflow" size={20} />} title={t(COPY.libEmptyTitle)} hint={t(COPY.libEmptyHint)} /> : null}
          {filteredDefs?.length === 0 && !filteredPresets?.length && queryDraft.trim() ? <EmptyState compact title={libNoMatch(queryDraft.trim(), locale)} /> : null}

          {filteredDefs && filteredDefs.length > 0 ? (
            <List label={t(COPY.libTitle)}>
              {filteredDefs.map((item) => {
                const paramCount = extractSchemaFormFields(item.inputSchema).fields.length, quickRunnable = canQuickRunWorkflow(item)
                const metaBadges: ReactNode[] = item.metadataError
                  ? [<Badge key="meta-err" tone="warn">{t(COPY.libMetadataBadge)}</Badge>]
                  : [
                      ...(item.runtime === 'node' ? [<Badge key="runtime" tone="neutral">{t(COPY.runtimeNodeBadge)}</Badge>] : []),
                      ...(item.phases ? [<Badge key="phases" tone="neutral" title={item.phases.map((p) => p.title).join(' → ')}>{libPhasesSummary(item.phases.length, item.phases.map((p) => p.title).join(' / '), locale)}</Badge>] : []),
                      ...(paramCount > 0 ? [<Badge key="params" tone="neutral">{libSchemaFieldsBadge(paramCount, locale)}</Badge>] : []),
                    ]
                return (
                  <ListRow
                    key={item.name} data-workflow-name={item.name} className={quickRunnable ? 'wf-quick-run-row' : undefined}
                    selected={selectedName === item.name} tone={item.metadataError ? 'warn' : 'default'}
                    leading={<HelmxIcon name={item.runtime === 'node' ? 'terminal' : 'workflow'} size={14} className="text-muted" />}
                    title={<span className="mono" title={item.path ?? item.name}>{item.name}</span>}
                    meta={metaBadges.length > 0 ? metaBadges : undefined}
                    description={item.metadataError ? <span className="wf-lib-row-warn">{libMetadataErrorText(firstLineOf(item.metadataError, 120), locale)}</span> : item.description ? firstLineOf(item.description, 140) : t(COPY.libNoDescription)}
                    actions={quickRunnable ? (
                      <Button variant="secondary" size="xs" icon="play" className="wf-quick-run-btn" pending={quickRunCtl.pendingKey === `wf:${item.name}`} disabled={quickRunCtl.pending} aria-label={`${t(COPY.libQuickRunAria)} ${item.name}`} title={t(COPY.libQuickRunAria)} onClick={(e) => { e.stopPropagation(); runQuick(`wf:${item.name}`, { name: item.name }) }}>
                        {t(COPY.run)}
                      </Button>
                    ) : undefined}
                    onSelect={() => openWf(item.name)}
                  />
                )
              })}
            </List>
          ) : null}
        </>
      ) : (
        <>
          <PaneToolbar
            surface="transparent" border="none" className="wf-runs-filter-bar" label={t(COPY.runDrawerMode)}
            start={
              <>
                <SegmentedControl
                  size="sm" aria-label={t(COPY.runDrawerMode)} value={runsModeFilter}
                  onValueChange={(next) => setRunsModeFilter(next === 'standalone' ? 'standalone' : next === 'conversation' ? 'conversation' : 'all')}
                  items={[{ value: 'all', label: t(COPY.libRunsAllModes) }, { value: 'standalone', label: t(COPY.libModeStandalone) }, { value: 'conversation', label: t(COPY.libModeConversation) }]}
                />
                <div className="wf-runs-status-select">
                  <Select size="sm" inline={props.inlineDrawer} value={runsStatusFilter} options={statusOptions} aria-label={t(COPY.libRunsStatusAria)} onChange={(e) => setRunsStatusFilter(e.target.value as RunsStatusFilter)} />
                </div>
              </>
            }
            actions={resumableStandaloneCount > 0 ? (
              <Button variant="secondary" size="sm" icon="rotate-cw" pending={batchResume.pending} title={libRunsResumeFailedStandaloneLabel(resumableStandaloneCount, locale)} aria-label={libRunsResumeFailedStandaloneLabel(resumableStandaloneCount, locale)} onClick={() => batchResume.resumeFailed({ standalone: true }, { onDone: () => void runsQuery.reload() })}>
                <span className="pane-action-label">{libRunsResumeFailedStandaloneLabel(resumableStandaloneCount, locale)}</span>
              </Button>
            ) : undefined}
          />
          <WorkflowRunListSection
            runs={filteredRuns} rawRunsCount={runsQuery.runs?.length} loading={runsQuery.loading} error={runsQuery.error}
            onRetry={() => void runsQuery.reload()} conversationsById={conversationsById} listLabel={t(COPY.libTabRuns)}
            emptyState={<EmptyState icon={<HelmxIcon name="workflow" size={20} />} title={t(COPY.libRunsEmptyTitle)} hint={t(COPY.libRunsEmptyHint)} />}
            noMatchState={queryDraft.trim() ? <EmptyState compact title={libRunsNoMatch(queryDraft.trim(), locale)} /> : undefined}
            selectedRunId={selectedRunId} onSelectRun={openRun}
          />
        </>
      )}

      {confirmRunPreset ? (
        <ConfirmDialog
          open onOpenChange={(o) => { if (!o) setConfirmRunPreset(undefined) }} inline={props.inlineDrawer}
          pending={quickRunCtl.pendingKey === `preset:${confirmRunPreset.id}`} title={t(COPY.presetsRunConfirmTitle)}
          description={presetRunConfirmDesc(confirmRunPreset.name, confirmRunPreset.workflowName, confirmRunPreset.nodeId, confirmRunPreset.cwd, locale)}
          confirmText={t(COPY.presetsRunConfirmBtn)} cancelText={t(COPY.cancel)}
          onConfirm={() => { const target = confirmRunPreset; setConfirmRunPreset(undefined); execPreset(target) }}
        />
      ) : null}
      {pendingOverwrite ? (
        <ConfirmDialog
          open onOpenChange={(o) => { if (!o) setPendingOverwrite(undefined) }} inline={props.inlineDrawer} pending={importCtl.pending}
          title={t(COPY.libImportOverwriteTitle)} description={libImportOverwriteDesc(pendingOverwrite.name, locale)}
          confirmText={importCtl.pending ? t(COPY.libImporting) : t(COPY.libImportOverwriteBtn)} cancelText={t(COPY.cancel)}
          onConfirm={() => submitImport(pendingOverwrite.script, true, pendingOverwrite.name)}
        />
      ) : null}
      {selectedItem ? (
        <WorkflowLibraryDrawer
          item={selectedItem} initialRunSeed={runDraftSeed ?? commandRunSeed} inline={props.inlineDrawer}
          onClose={() => { setRunDraftSeed(undefined); drawer.close() }}
          onDeleted={() => { void reload(); void presetsQuery.reload(); drawer.close() }}
          onRunStarted={(s) => { if (s) setCachedRunsById((p) => ({ ...p, [s.id]: s })); setRunDraftSeed(undefined); drawer.close() }}
          onOpenRun={openRun} onSaveAsPreset={openNewPreset}
        />
      ) : null}
      {isCreatingPreset || selectedPreset ? (
        <WorkflowPresetDrawer
          preset={selectedPreset} initialDraft={isCreatingPreset ? presetDraftSeed : undefined} savedWorkflows={items ?? []} inline={props.inlineDrawer}
          onClose={() => { setPresetDraftSeed(undefined); presetDrawer.close() }}
          onSaved={(saved) => { setPresetDraftSeed(undefined); void presetsQuery.reload(); presetDrawer.openItem(saved.id, clearOthers('preset')) }}
          onDeleted={() => { setPresetDraftSeed(undefined); void presetsQuery.reload(); presetDrawer.close() }}
          onOpenRun={openRun}
        />
      ) : null}
      {selectedRunId !== undefined ? (
        <WorkflowRunDrawer
          runId={selectedRunId} initialRun={runsQuery.runs?.find((r) => r.id === selectedRunId) ?? cachedRunsById[selectedRunId]} inline={props.inlineDrawer}
          onClose={() => runDrawer.close()} onSelectRun={(id) => runDrawer.openItem(id, clearOthers('run'))}
          onOpenWorkflow={openWf} onOpenPreset={openPreset}
          onSaveAsPreset={(run) => { if (run.savedName) openNewPreset({ name: run.presetName ?? run.savedName, workflowName: run.savedName, ...extractRunSeed(run) }) }}
          onEditRerun={(run) => {
            if (!run.savedName) return
            setRunDraftSeed({
              workflowName: run.savedName, mode: run.conversationId !== undefined ? 'conversation' : 'standalone',
              ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
              ...extractRunSeed(run), ...(run.argsRedacted ? { argsRedacted: true } : {}), nonce: ++runSeedNonce.current,
            })
            drawer.openItem(run.savedName, clearOthers('wf', true))
          }}
          onMutated={() => { if (activeTab === 'runs') void runsQuery.reload(); void presetsQuery.reload() }}
        />
      ) : null}
    </Screen>
  )
}
