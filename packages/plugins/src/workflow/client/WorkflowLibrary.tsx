/**
 * Workflow Library fullscreen view (`screen` extension point) + right DetailDrawers:
 * - Definitions | Runs top-level `<SegmentedControl>` + `<SearchBox>` inside single `<ScreenToolbar>`;
 * - Definition `WorkflowLibraryDrawer` (`Run | Runs | Source` tabs, Standalone-first by default with
 *   Node / CWD / Profile pickers + `<WorkflowArgsForm>` driven by `meta.inputSchema`, Run never
 *   blocked by empty conversations in standalone mode);
 * - Execution `WorkflowRunDrawer` for live step observation, pending Ask approval jump,
 *   Abort/Resume/Replay, and "Open conversation with result".
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import type { ConversationSummary, ScreenProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  CopyButton,
  DetailDrawer,
  EmptyState,
  Field,
  HelmxIcon,
  IconButton,
  KvGrid,
  List,
  ListRow,
  LoadingState,
  Screen,
  ScreenSection,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  Select,
  Stack,
  StatusLight,
  TabCount,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  formatBytes,
  formatCompactTimestamp,
  formatDurationMs,
  formatTime,
  resolveLocalizedText,
  usePersistedState,
  type HelmxLocale,
} from '@helmx/ui'
import {
  DirectoryInput,
  useConversations,
  useHostNodes,
  useHostProfiles,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
  useScreenDrawer,
} from '@helmx/plugin-client'
import type { WorkflowPresetView, WorkflowRunStatus, WorkflowRunSummary } from '../../contracts-types.js'
import {
  buildInitialFormState,
  compileFormValuesToArgs,
  extractSchemaFormFields,
  hydrateFormValuesFromJson,
  serializeFormValuesToJson,
  type ArgsFormValue,
} from './args-form-model.js'
import { WorkflowArgsForm, type ArgsInputMode } from './WorkflowArgsForm.js'
import { WorkflowPresetDrawer, type PresetDraftSeed } from './WorkflowPresetDrawer.js'
import { WorkflowRunDrawer } from './WorkflowRunDrawer.js'
import {
  COPY,
  SPIN_CLASS,
  actionFailedNotice,
  formHydrateError,
  libAutorunBlockedNotice,
  libDeleteConfirmDesc,
  libDeletedNotice,
  libDetailInvalid,
  libImportEmptyFile,
  libImportInvalidResponse,
  libImportOverwriteDesc,
  libImportReadFailed,
  libImportSavedNotice,
  libImportTooLarge,
  libMetadataErrorText,
  libNoMatch,
  libPhasesSummary,
  libPickConversationFirst,
  libRunStarted,
  libRunStartedStandalone,
  libRunsConvBadge,
  libRunsNoMatch,
  libRunsResumeFailedStandaloneLabel,
  libRunsSubtitle,
  libSchemaFieldsBadge,
  libSubtitle,
  presetRunConfirmDesc,
  presetRunStartedNotice,
  statusLabel,
  workbenchResumeAllSkipped,
  workbenchResumeInvalidResult,
  workbenchResumeStarted,
} from './copy.js'
import {
  executionLightStatus,
  resolveRunDisplayName,
  resolveRunDisplayStatus,
  sortWorkflowRunsForDisplay,
  statusFromRun,
  type ExecutionStatus,
} from './execution-model.js'
import { useWorkflowLibrary, useWorkflowPresets, useWorkflowRunsQuery, useWorkflowRunsSignal } from './hooks.js'
import {
  asPlainRecord,
  buildWorkflowEditRequest,
  buildWorkflowRunTargetOptions,
  canQuickRunWorkflow,
  filterSavedWorkflows,
  filterWorkflowPresets,
  filterWorkflowRuns,
  firstLineOf,
  parseResumeFailedResult,
  parseWorkflowArgsInput,
  parseWorkflowDetail,
  parseWorkflowRunResult,
  parseWorkflowSaveResult,
  type SavedWorkflowDetailView,
  type SavedWorkflowView,
} from './parsers.js'

export interface WorkflowLibraryScreenProps extends ScreenProps {
  inlineDrawer?: boolean
}

type LibraryScreenTab = 'definitions' | 'runs'
type DefinitionDrawerTab = 'run' | 'runs' | 'source'
type RunTargetMode = 'standalone' | 'conversation'
type RunsModeFilter = 'all' | 'standalone' | 'conversation'
type RunsStatusFilter = 'all' | WorkflowRunStatus

const VALID_RUNS_MODE_FILTERS = new Set<RunsModeFilter>(['all', 'standalone', 'conversation'])
const VALID_RUNS_STATUS_FILTERS = new Set<RunsStatusFilter>([
  'all',
  'running',
  'completed',
  'failed',
  'aborted',
])

function parseRunsModeFilter(raw: unknown): RunsModeFilter | undefined {
  return typeof raw === 'string' && VALID_RUNS_MODE_FILTERS.has(raw as RunsModeFilter)
    ? (raw as RunsModeFilter)
    : undefined
}

function parseRunsStatusFilter(raw: unknown): RunsStatusFilter | undefined {
  return typeof raw === 'string' && VALID_RUNS_STATUS_FILTERS.has(raw as RunsStatusFilter)
    ? (raw as RunsStatusFilter)
    : undefined
}

const PROFILE_DEFAULT_OPTION = '__default__'
const NEW_PRESET_DRAWER_TOKEN = '__new__'
const MAX_IMPORT_SCRIPT_CHARS = 524_288
const MAX_IMPORT_SCRIPT_BYTES = MAX_IMPORT_SCRIPT_CHARS * 4

function presetStatusLight(preset: WorkflowPresetView): 'ok' | 'warn' | 'err' | 'working' | 'idle' {
  if (preset.health.status !== 'ok') return 'warn'
  if (preset.lastRun === undefined) return 'idle'
  if (preset.lastRun.status === 'running') return 'working'
  if (preset.lastRun.status === 'completed') return 'ok'
  if (preset.lastRun.status === 'failed') return 'err'
  return 'warn'
}

function presetLastRunLabel(preset: WorkflowPresetView, locale: HelmxLocale): string {
  const last = preset.lastRun
  if (last === undefined) return resolveLocalizedText(COPY.presetsNeverRun, locale)
  if (last.status === 'running') return statusLabel('working', locale)
  const duration = formatDurationMs(Math.max(0, (last.settledAt ?? last.updatedAt) - last.createdAt))
  return `${duration} · ${formatCompactTimestamp(last.createdAt)}`
}

function shortPathLabel(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/, '')
  if (normalized === '') return cwd
  const parts = normalized.split(/[\\/]/)
  return parts.length <= 2 ? normalized : `…/${parts.slice(-2).join('/')}`
}

function presetTargetSummary(preset: WorkflowPresetView, locale: HelmxLocale): string {
  const parts: string[] = [preset.workflowName]
  if (preset.nodeId !== undefined) parts.push(preset.nodeId)
  if (preset.cwd !== undefined) parts.push(shortPathLabel(preset.cwd))
  if (parts.length === 1 && preset.nodeId === undefined) {
    parts.push(resolveLocalizedText(COPY.presetsBadgeLocal, locale))
  }
  return parts.join(' · ')
}

function runRowTrailingText(run: WorkflowRunSummary): string {
  const parts: string[] = []
  if (run.nodeId !== undefined && run.nodeId !== 'local') parts.push(run.nodeId)
  if (run.status !== 'running') {
    parts.push(formatDurationMs(Math.max(0, run.updatedAt - run.createdAt)))
  }
  parts.push(formatCompactTimestamp(run.createdAt))
  return parts.join(' · ')
}

function WorkflowRunListRow(props: {
  run: WorkflowRunSummary
  effectiveStatus?: ExecutionStatus
  selected: boolean
  locale: HelmxLocale
  onSelect: (run: WorkflowRunSummary) => void
}): ReactNode {
  const { run, effectiveStatus, selected, locale, onSelect } = props
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const execStatus = effectiveStatus ?? statusFromRun(run)
  const title = resolveRunDisplayName(run)
  const modeBadge =
    run.conversationId !== undefined ? (
      <Badge tone="neutral">{libRunsConvBadge(run.conversationId, locale)}</Badge>
    ) : (
      <Badge tone="neutral">{t(COPY.libRunsStandaloneBadge)}</Badge>
    )
  const descParts: string[] = [run.id]
  if (run.savedName !== undefined && run.savedName !== title) descParts.push(run.savedName)
  if (run.skillSource !== undefined) {
    const skillLabel = `${run.skillSource.skillId}/${run.skillSource.path}`
    if (skillLabel !== title) descParts.push(skillLabel)
  }
  if (run.cwd !== undefined) descParts.push(run.cwd)
  if (run.error !== undefined && run.error.trim() !== '') descParts.push(firstLineOf(run.error, 80))

  return (
    <ListRow
      data-run-id={run.id}
      selected={selected}
      tone={run.status === 'failed' ? 'danger' : 'default'}
      title={title}
      meta={modeBadge}
      description={<span className="mono">{descParts.join(' · ')}</span>}
      trailing={<span className="wf-lib-row-facts tabular-nums">{runRowTrailingText(run)}</span>}
      status={
        <StatusLight
          status={executionLightStatus(execStatus)}
          aria-label={statusLabel(execStatus, locale)}
        />
      }
      onSelect={() => onSelect(run)}
    />
  )
}

interface WorkflowRunSeed {
  workflowName: string
  mode: RunTargetMode
  nodeId?: string
  cwd?: string
  profileId?: string
  conversationId?: number
  args?: Record<string, unknown>
  argsRedacted?: boolean
  nonce: number
}

function isWorkflowAlreadyExistsError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; status?: unknown; message?: unknown }
  if (rec.code === 'workflow_already_exists') return true
  if (rec.status === 409 && typeof rec.message === 'string' && rec.message.includes('already exists')) return true
  return false
}

function readErrorDetailName(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object') return undefined
  const details = (err as { details?: unknown }).details
  if (details === null || typeof details !== 'object') return undefined
  const name = (details as { name?: unknown }).name
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
}

function hydrateDrawerArgsFromSeed(
  inputSchema: Record<string, unknown> | undefined,
  seedArgs: Record<string, unknown> | undefined,
): {
  mode: ArgsInputMode
  jsonDraft: string
  values: Record<string, ArgsFormValue>
  touched: Record<string, boolean>
} {
  const extracted = extractSchemaFormFields(inputSchema)
  if (seedArgs !== undefined && Object.keys(seedArgs).length > 0) {
    const json = JSON.stringify(seedArgs, null, 2)
    if (extracted.supported) {
      const hydrated = hydrateFormValuesFromJson(extracted.fields, json)
      if (hydrated.ok) {
        return { mode: 'form', jsonDraft: json, values: hydrated.values, touched: hydrated.touched }
      }
    }
    const base = buildInitialFormState(extracted.fields)
    return { mode: 'json', jsonDraft: json, values: base.values, touched: base.touched }
  }
  const base = buildInitialFormState(extracted.fields)
  return { mode: extracted.supported ? 'form' : 'json', jsonDraft: '', values: base.values, touched: base.touched }
}

function WorkflowLibraryDrawer(props: {
  item: SavedWorkflowView
  initialRunSeed?: WorkflowRunSeed
  inline?: boolean
  onClose: () => void
  onDeleted: () => void
  onRunStarted: (run: WorkflowRunSummary | undefined) => void
  onOpenRun: (run: WorkflowRunSummary) => void
  onSaveAsPreset: (seed: PresetDraftSeed) => void
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const { item, initialRunSeed, onClose, onDeleted, onRunStarted, onOpenRun, onSaveAsPreset } = props

  const [drawerTab, setDrawerTab] = useState<DefinitionDrawerTab>('run')
  const [detail, setDetail] = useState<SavedWorkflowDetailView | undefined>(undefined)
  const [detailError, setDetailError] = useState<string | undefined>(undefined)
  const [detailLoading, setDetailLoading] = useState(true)

  const [runMode, setRunMode] = useState<RunTargetMode>('standalone')
  const [targetNodeId, setTargetNodeId] = useState('local')
  const [targetCwd, setTargetCwd] = useState('')
  const [targetProfileId, setTargetProfileId] = useState('')
  const [conversationId, setConversationId] = useState('')

  const activeSchema = detail?.inputSchema ?? item.inputSchema
  const extractedSchema = useMemo(() => extractSchemaFormFields(activeSchema), [activeSchema])

  const [argsMode, setArgsMode] = useState<ArgsInputMode>('form')
  const [argsJsonDraft, setArgsJsonDraft] = useState('')
  const [argsFormValues, setArgsFormValues] = useState<Record<string, ArgsFormValue>>(() =>
    buildInitialFormState(extractSchemaFormFields(item.inputSchema).fields).values,
  )
  const [argsTouched, setArgsTouched] = useState<Record<string, boolean>>(() =>
    buildInitialFormState(extractSchemaFormFields(item.inputSchema).fields).touched,
  )
  const [argsFieldErrors, setArgsFieldErrors] = useState<Record<string, string>>({})
  const [argsError, setArgsError] = useState<string | undefined>(undefined)
  const [confirmOpen, setConfirmOpen] = useState(false)

  const generation = useRef(0)
  const conversations = useConversations()
  const nodes = useHostNodes()
  const profiles = useHostProfiles()
  const signal = useWorkflowRunsSignal()

  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const localeRef = useRef(locale)
  localeRef.current = locale
  const itemSchemaRef = useRef(item.inputSchema)
  itemSchemaRef.current = item.inputSchema
  const initialRunSeedRef = useRef(initialRunSeed)
  initialRunSeedRef.current = initialRunSeed

  const runCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.run), err instanceof Error ? err.message : String(err), locale),
  })
  const deleteCtl = usePluginAction({
    formatError: (err) => actionFailedNotice(t(COPY.delete), err instanceof Error ? err.message : String(err), locale),
  })
  const clearDeleteErrorRef = useRef(deleteCtl.clearError)
  clearDeleteErrorRef.current = deleteCtl.clearError

  const loadDetail = useCallback(async (): Promise<void> => {
    const current = ++generation.current
    setDetailLoading(true)
    setDetailError(undefined)
    try {
      const raw = await ctxRef.current.callAction('get', { name: item.name })
      if (generation.current !== current) return
      const parsed = parseWorkflowDetail(raw)
      if (parsed === undefined) setDetailError(libDetailInvalid(localeRef.current))
      else setDetail(parsed)
    } catch (err) {
      if (generation.current !== current) return
      setDetailError(err instanceof Error ? err.message : String(err))
    } finally {
      if (generation.current === current) setDetailLoading(false)
    }
  }, [item.name])

  const applyRunSeedOrReset = useCallback((seed: WorkflowRunSeed | undefined, schema: Record<string, unknown> | undefined) => {
    const matchedSeed = seed !== undefined && seed.workflowName === item.name ? seed : undefined
    const init = hydrateDrawerArgsFromSeed(schema, matchedSeed?.args)
    setDrawerTab('run')
    setRunMode(matchedSeed?.mode ?? 'standalone')
    setTargetNodeId(matchedSeed?.nodeId ?? 'local')
    setTargetCwd(matchedSeed?.cwd ?? '')
    setTargetProfileId(matchedSeed?.profileId ?? '')
    setConversationId(matchedSeed?.conversationId !== undefined ? String(matchedSeed.conversationId) : '')
    setArgsMode(init.mode)
    setArgsJsonDraft(init.jsonDraft)
    setArgsFormValues(init.values)
    setArgsTouched(init.touched)
    setArgsFieldErrors({})
    setArgsError(undefined)
  }, [item.name])

  useEffect(() => {
    setDetail(undefined)
    setDetailError(undefined)
    setDetailLoading(true)
    setConfirmOpen(false)
    clearDeleteErrorRef.current()
    applyRunSeedOrReset(initialRunSeedRef.current, itemSchemaRef.current)
    void loadDetail()
  }, [item.name, loadDetail, applyRunSeedOrReset])

  useEffect(() => {
    if (initialRunSeed === undefined || initialRunSeed.workflowName !== item.name) return
    applyRunSeedOrReset(initialRunSeed, detail?.inputSchema ?? itemSchemaRef.current)
  }, [initialRunSeed?.nonce, item.name, applyRunSeedOrReset])

  // If `get` returned richer inputSchema defaults while user hasn't typed, hydrate form defaults cleanly.
  useEffect(() => {
    if (detail?.inputSchema === undefined) return
    const nextFields = extractSchemaFormFields(detail.inputSchema).fields
    if (nextFields.length === 0) return
    setArgsFormValues((prev) => {
      const defaults = buildInitialFormState(nextFields).values
      let changed = false
      const merged = { ...prev }
      for (const f of nextFields) {
        if (!Object.hasOwn(merged, f.key) && Object.hasOwn(defaults, f.key)) {
          merged[f.key] = defaults[f.key]!
          changed = true
        }
      }
      return changed ? merged : prev
    })
  }, [detail?.inputSchema])

  const defRunsQuery = useWorkflowRunsQuery({
    savedName: item.name,
    limit: 50,
    enabled: drawerTab === 'runs',
    refreshKey: signal?.rev ?? 0,
  })
  const conversationsById = useMemo(
    () => new Map<number, ConversationSummary>(conversations.map((c) => [c.id, c])),
    [conversations],
  )
  const sortedDefRuns = useMemo(
    () =>
      defRunsQuery.runs === undefined
        ? undefined
        : sortWorkflowRunsForDisplay(defRunsQuery.runs, conversationsById),
    [defRunsQuery.runs, conversationsById],
  )

  const conversationOptions = useMemo(() => buildWorkflowRunTargetOptions(conversations), [conversations])
  const nodeOptions = useMemo(() => {
    const opts = [{ value: 'local', label: t(COPY.libNodeLocalDefault) }]
    for (const node of nodes ?? []) {
      if (node.id === 'local') continue
      const suffix = node.hostname ? ` (${node.hostname})` : ''
      const offline = node.online ? '' : locale === 'zh-CN' ? ' [离线]' : ' [offline]'
      opts.push({ value: node.id, label: `${node.id}${suffix}${offline}` })
    }
    return opts
  }, [nodes, locale])

  const profileOptions = useMemo(
    () => [
      { value: PROFILE_DEFAULT_OPTION, label: t(COPY.libProfileDefaultOption) },
      ...(profiles ?? []).map((p) => ({
        value: p.id,
        label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
      })),
    ],
    [profiles, locale],
  )

  const editRequestText = useMemo(
    () => buildWorkflowEditRequest(item.name, { description: detail?.description }, locale),
    [item.name, detail?.description, locale],
  )
  const effectiveBrowseNodeId = useMemo(() => {
    if (runMode === 'standalone') return targetNodeId || 'local'
    const selectedConv = conversationId !== '' ? conversationsById.get(Number(conversationId)) : undefined
    return selectedConv?.nodeId || 'local'
  }, [runMode, targetNodeId, conversationId, conversationsById])

  const handleArgsModeChange = (next: ArgsInputMode): void => {
    setArgsError(undefined)
    setArgsFieldErrors({})
    if (next === 'json' && argsMode === 'form') {
      setArgsJsonDraft(serializeFormValuesToJson(extractedSchema.fields, argsFormValues, argsTouched))
      setArgsMode('json')
      return
    }
    if (next === 'form' && argsMode === 'json') {
      const hydrated = hydrateFormValuesFromJson(extractedSchema.fields, argsJsonDraft)
      if (!hydrated.ok) {
        setArgsError(formHydrateError(hydrated.reason, hydrated.detail, locale))
        return
      }
      setArgsFormValues(hydrated.values)
      setArgsTouched(hydrated.touched)
      setArgsMode('form')
      return
    }
    setArgsMode(next)
  }

  const handleFieldChange = (key: string, value: ArgsFormValue): void => {
    setArgsFormValues((prev) => ({ ...prev, [key]: value }))
    setArgsTouched((prev) => ({ ...prev, [key]: true }))
    setArgsFieldErrors((prev) => {
      if (!Object.hasOwn(prev, key)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setArgsError(undefined)
  }

  const handleRun = (): void => {
    if (runMode === 'conversation' && conversationId === '') {
      setArgsError(libPickConversationFirst(locale))
      return
    }

    let resolvedArgs: unknown
    if (extractedSchema.supported && argsMode === 'form') {
      const compiled = compileFormValuesToArgs(
        extractedSchema.fields,
        argsFormValues,
        argsTouched,
        locale,
      )
      if (!compiled.ok) {
        setArgsFieldErrors(compiled.fieldErrors)
        setArgsError(compiled.summary)
        return
      }
      if (Object.keys(compiled.args).length > 0) {
        resolvedArgs = compiled.args
      }
    } else {
      const parsed = parseWorkflowArgsInput(argsJsonDraft, locale)
      if (!parsed.ok) {
        setArgsError(parsed.error)
        return
      }
      resolvedArgs = parsed.args
    }

    setArgsError(undefined)
    setArgsFieldErrors({})

    const trimmedCwd = targetCwd.trim()
    const payload: Record<string, unknown> = {
      name: item.name,
      ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
    }
    if (runMode === 'conversation') {
      payload['conversationId'] = Number(conversationId)
    } else {
      if (targetNodeId !== '' && targetNodeId !== 'local') payload['nodeId'] = targetNodeId
      if (trimmedCwd !== '') payload['cwd'] = trimmedCwd
      if (targetProfileId !== '' && targetProfileId !== PROFILE_DEFAULT_OPTION) {
        payload['profileId'] = targetProfileId
      }
    }

    void runCtl.run('run', payload, {
      onSuccess: (raw) => {
        const started = parseWorkflowRunResult(raw)
        if (runMode === 'conversation') {
          ctx.notify(libRunStarted(item.name, conversationId, locale))
        } else {
          ctx.notify(libRunStartedStandalone(item.name, started?.id, locale))
        }
        onRunStarted(started)
      },
    })
  }

  const handleSaveDraftAsPreset = (): void => {
    let resolvedArgs: Record<string, unknown> | undefined
    if (extractedSchema.supported && argsMode === 'form') {
      const compiled = compileFormValuesToArgs(
        extractedSchema.fields,
        argsFormValues,
        argsTouched,
        locale,
      )
      if (!compiled.ok) {
        setArgsFieldErrors(compiled.fieldErrors)
        setArgsError(compiled.summary)
        return
      }
      if (Object.keys(compiled.args).length > 0) resolvedArgs = compiled.args
    } else {
      const parsed = parseWorkflowArgsInput(argsJsonDraft, locale)
      if (!parsed.ok) {
        setArgsError(parsed.error)
        return
      }
      if (parsed.args !== undefined) {
        const rec = asPlainRecord(parsed.args)
        if (rec === undefined) {
          setArgsError(t(COPY.presetsArgsObjectOnly))
          return
        }
        if (Object.keys(rec).length > 0) resolvedArgs = rec
      }
    }
    const trimmedCwd = targetCwd.trim()
    onSaveAsPreset({
      name: item.name,
      workflowName: item.name,
      ...(targetNodeId !== '' && targetNodeId !== 'local' ? { nodeId: targetNodeId } : {}),
      ...(trimmedCwd !== '' ? { cwd: trimmedCwd } : {}),
      ...(targetProfileId !== '' && targetProfileId !== PROFILE_DEFAULT_OPTION
        ? { profileId: targetProfileId }
        : {}),
      ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
    })
  }

  const handleDelete = (): void => {
    void deleteCtl.run(
      'delete',
      { name: item.name },
      {
        onSuccess: () => {
          ctx.notify(libDeletedNotice(item.name, locale))
          setConfirmOpen(false)
          onDeleted()
        },
      },
    )
  }

  const phases = detail?.phases ?? item.phases
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    { key: t(COPY.libKvDescription), value: detail?.description ?? item.description ?? '—' },
    ...((detail?.whenToUse ?? item.whenToUse) !== undefined
      ? [{ key: t(COPY.libKvWhenToUse), value: detail?.whenToUse ?? item.whenToUse }]
      : []),
    {
      key: t(COPY.libKvPhases),
      value: phases ? phases.map((p) => p.title).join(' → ') : t(COPY.libPhasesUndeclared),
    },
  ]

  return (
    <DetailDrawer
      open
      inline={props.inline}
      onClose={onClose}
      className="wf-lib-drawer"
      title={item.name}
      titleExtra={
        <>
          <Badge tone="neutral" className="tabular-nums">{formatBytes(item.size)}</Badge>
          <Badge tone="neutral" className="tabular-nums">{formatTime(item.updatedAt)}</Badge>
          {extractedSchema.fields.length > 0 ? (
            <Badge tone="neutral">{libSchemaFieldsBadge(extractedSchema.fields.length, locale)}</Badge>
          ) : null}
          {item.metadataError ? <Badge tone="warn">{t(COPY.libMetadataBadge)}</Badge> : null}
        </>
      }
      meta={item.path ?? item.name}
      closeLabel={t(COPY.close)}
      aux={
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          inline={props.inline}
          danger
          pending={deleteCtl.pending}
          title={t(COPY.libDeleteTitle)}
          description={libDeleteConfirmDesc(item.name, locale)}
          confirmText={deleteCtl.pending ? t(COPY.deleting) : t(COPY.libDeleteConfirmBtn)}
          cancelText={t(COPY.cancel)}
          onConfirm={handleDelete}
        />
      }
      footer={
        <>
          <Button
            variant="danger"
            size="sm"
            icon="trash-2"
            pending={deleteCtl.pending}
            onClick={() => setConfirmOpen(true)}
          >
            {t(COPY.delete)}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t(COPY.close)}
          </Button>
        </>
      }
    >
      {item.metadataError ? <Callout tone="warn">{libMetadataErrorText(item.metadataError, locale)}</Callout> : null}
      {deleteCtl.error ? <Callout tone="err">{deleteCtl.error}</Callout> : null}

      <Tabs
        variant="underline"
        size="sm"
        value={drawerTab}
        onValueChange={(next) =>
          setDrawerTab(next === 'runs' ? 'runs' : next === 'source' ? 'source' : 'run')
        }
      >
        <TabsList>
          <TabsTrigger value="run">{t(COPY.libDrawerTabRun)}</TabsTrigger>
          <TabsTrigger value="runs">
            <span>{t(COPY.libDrawerTabRuns)}</span>
            {defRunsQuery.runs !== undefined ? <TabCount>{defRunsQuery.runs.length}</TabCount> : null}
          </TabsTrigger>
          <TabsTrigger value="source">{t(COPY.libDrawerTabSource)}</TabsTrigger>
        </TabsList>

        <TabsContent value="run" className="wf-lib-tab-panel">
          {(detail?.description ?? item.description) ? (
            <div className="wf-muted-note">{detail?.description ?? item.description}</div>
          ) : null}

          <div className="wf-drawer-section">
            <div className="wf-section-head">
              <span className="trace-section-label">{t(COPY.libModeLabel)}</span>
              <SegmentedControl
                size="sm"
                aria-label={t(COPY.libModeLabel)}
                value={runMode}
                onValueChange={(next) => {
                  setRunMode(next === 'conversation' ? 'conversation' : 'standalone')
                  setArgsError(undefined)
                }}
                items={[
                  { value: 'standalone', label: t(COPY.libModeStandalone) },
                  { value: 'conversation', label: t(COPY.libModeConversation) },
                ]}
              />
            </div>

            {runMode === 'standalone' ? (
              <div className="wf-target-fields">
                <div className="wf-target-grid">
                  <Field label={t(COPY.libTargetNodeLabel)}>
                    <Select
                      size="sm"
                      inline={props.inline}
                      value={targetNodeId}
                      options={nodeOptions}
                      placeholder={nodes === undefined ? t(COPY.libNodeLoadingPlaceholder) : undefined}
                      onChange={(e) => setTargetNodeId(e.target.value)}
                    />
                  </Field>
                  <Field label={t(COPY.libTargetProfileLabel)}>
                    <Select
                      size="sm"
                      inline={props.inline}
                      value={targetProfileId}
                      options={profileOptions}
                      placeholder={t(COPY.libProfileDefaultOption)}
                      onChange={(e) => setTargetProfileId(e.target.value)}
                    />
                  </Field>
                </div>
                <Field label={t(COPY.libTargetCwdLabel)}>
                  <DirectoryInput
                    size="md"
                    inline={props.inline}
                    nodeId={targetNodeId || 'local'}
                    resetKey={item.name}
                    placeholder={t(COPY.libTargetCwdPlaceholder)}
                    value={targetCwd}
                    onChange={setTargetCwd}
                  />
                </Field>
              </div>
            ) : (
              <Field label={t(COPY.libRunSelectAria)}>
                <Select
                  size="sm"
                  inline={props.inline}
                  value={conversationId}
                  options={conversationOptions}
                  onChange={(e) => {
                    setConversationId(e.target.value)
                    setArgsError(undefined)
                  }}
                  placeholder={t(COPY.libRunSelectPlaceholder)}
                  aria-label={t(COPY.libRunSelectAria)}
                />
                {conversationOptions.length === 0 ? (
                  <div className="wf-muted-note">{t(COPY.libNoConversations)}</div>
                ) : null}
              </Field>
            )}
          </div>

          <div className="wf-drawer-section">
            <WorkflowArgsForm
              fields={extractedSchema.fields}
              mode={argsMode}
              onModeChange={handleArgsModeChange}
              jsonDraft={argsJsonDraft}
              onJsonDraftChange={(val) => {
                setArgsJsonDraft(val)
                setArgsError(undefined)
              }}
              formValues={argsFormValues}
              onFieldChange={handleFieldChange}
              fieldErrors={argsFieldErrors}
              error={argsError}
              inline={props.inline}
              browseNodeId={effectiveBrowseNodeId}
              onNotice={(message, tone) => ctx.notify(message, tone)}
            />
          </div>

          <div className="wf-lib-run-actions">
            {runMode === 'standalone' && item.metadataError === undefined ? (
              <Button
                variant="secondary"
                size="md"
                icon="bookmark-plus"
                disabled={runCtl.pending}
                onClick={handleSaveDraftAsPreset}
              >
                {t(COPY.libSaveAsPreset)}
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="md"
              icon="play"
              data-action="run"
              pending={runCtl.pending}
              disabled={runMode === 'conversation' && conversationOptions.length === 0}
              title={
                runMode === 'conversation' && conversationOptions.length === 0
                  ? t(COPY.libNoConversations)
                  : undefined
              }
              onClick={handleRun}
            >
              {t(COPY.run)}
            </Button>
          </div>
        </TabsContent>

        <TabsContent value="runs" className="wf-lib-tab-panel">
          {defRunsQuery.loading && defRunsQuery.runs === undefined ? (
            <LoadingState label={t(COPY.loading)} />
          ) : null}
          {defRunsQuery.error ? (
            <Callout tone="err">
              <div>{defRunsQuery.error}</div>
              <Button size="xs" onClick={() => void defRunsQuery.reload()}>
                {t(COPY.retry)}
              </Button>
            </Callout>
          ) : null}
          {sortedDefRuns !== undefined && sortedDefRuns.length === 0 && !defRunsQuery.error ? (
            <EmptyState compact title={t(COPY.libRunsNoDefRuns)} />
          ) : null}
          {sortedDefRuns !== undefined && sortedDefRuns.length > 0 ? (
            <List label={t(COPY.libDrawerTabRuns)}>
              {sortedDefRuns.map((run) => (
                <WorkflowRunListRow
                  key={run.id}
                  run={run}
                  effectiveStatus={resolveRunDisplayStatus(run, conversationsById)}
                  selected={false}
                  locale={locale}
                  onSelect={onOpenRun}
                />
              ))}
            </List>
          ) : null}
        </TabsContent>

        <TabsContent value="source" className="wf-lib-tab-panel">
          <KvGrid items={kvItems} />

          <div className="wf-drawer-section">
            <div className="wf-section-head">
              <span className="trace-section-label">{t(COPY.libSourceSection)}</span>
              <Button
                variant="ghost"
                size="xs"
                icon={<HelmxIcon name="rotate-cw" size={11} className={detailLoading ? SPIN_CLASS : undefined} />}
                disabled={detailLoading}
                onClick={() => void loadDetail()}
              >
                {t(COPY.refresh)}
              </Button>
            </div>
            {detailLoading && detail === undefined ? <LoadingState label={t(COPY.loading)} /> : null}
            {detailError ? (
              <Callout tone="err">
                <div>{detailError}</div>
                <Button size="xs" onClick={() => void loadDetail()}>
                  {t(COPY.retry)}
                </Button>
              </Callout>
            ) : null}
            {detail !== undefined ? (
              <>
                <pre className="code-block-pre wf-lib-source selectable">
                  <code>{detail.script}</code>
                </pre>
                <CopyButton text={detail.script} label={t(COPY.libCopySource)} />
              </>
            ) : null}
          </div>

          <div className="wf-drawer-section">
            <div className="trace-section-label">{t(COPY.libEditSection)}</div>
            <div className="wf-muted-note">{t(COPY.libEditHint)}</div>
            <pre className="code-block-pre wf-pre selectable">
              <code>{editRequestText}</code>
            </pre>
            <CopyButton text={editRequestText} label={t(COPY.libCopyEdit)} />
          </div>
        </TabsContent>
      </Tabs>
    </DetailDrawer>
  )
}

export function WorkflowLibraryScreen(props: WorkflowLibraryScreenProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const { items, error, loading, reload } = useWorkflowLibrary()
  const signal = useWorkflowRunsSignal()
  const presetsQuery = useWorkflowPresets(signal?.rev ?? 0)
  const conversations = useConversations()
  const conversationsById = useMemo(
    () => new Map<number, ConversationSummary>(conversations.map((c) => [c.id, c])),
    [conversations],
  )

  const activeTab: LibraryScreenTab = props.params['tab'] === 'runs' ? 'runs' : 'definitions'
  const queryParam = props.params['q'] ?? ''
  const [queryDraft, setQueryDraft] = useState(queryParam)
  useEffect(() => {
    setQueryDraft(queryParam)
  }, [queryParam])

  const filterScopeKey = props.isSplit ? 'split' : 'primary'
  const [runsModeFilter, setRunsModeFilter] = usePersistedState<RunsModeFilter>(
    'runs-mode-filter',
    'all',
    {
      tier: 'local',
      scopeKey: filterScopeKey,
      parse: parseRunsModeFilter,
    },
  )
  const [runsStatusFilter, setRunsStatusFilter] = usePersistedState<RunsStatusFilter>(
    'runs-status-filter',
    'all',
    {
      tier: 'local',
      scopeKey: filterScopeKey,
      parse: parseRunsStatusFilter,
    },
  )
  const [cachedRunsById, setCachedRunsById] = useState<Record<string, WorkflowRunSummary>>({})
  const [presetDraftSeed, setPresetDraftSeed] = useState<PresetDraftSeed | undefined>(undefined)
  const [runDraftSeed, setRunDraftSeed] = useState<WorkflowRunSeed | undefined>(undefined)
  const runSeedNonceRef = useRef(0)
  const [confirmRunPreset, setConfirmRunPreset] = useState<WorkflowPresetView | undefined>(undefined)
  const [pendingOverwriteImport, setPendingOverwriteImport] = useState<{ script: string; name: string } | undefined>(
    undefined,
  )

  const drawer = useScreenDrawer({
    param: 'wf',
    hasItem: (name) => items === undefined || items.some((i) => i.name === name),
    scope: props,
  })
  const runDrawer = useScreenDrawer({
    param: 'run',
    hasItem: () => true,
    scope: props,
  })
  const presetDrawer = useScreenDrawer({
    param: 'preset',
    hasItem: (id) =>
      id === NEW_PRESET_DRAWER_TOKEN ||
      presetsQuery.presets === undefined ||
      presetsQuery.presets.some((p) => p.id === id),
    scope: props,
  })

  // Strict single-active-drawer precedence: run > preset > definition (never mount two DetailDrawers).
  const selectedRunId = runDrawer.itemId
  const selectedPresetId = selectedRunId === undefined ? presetDrawer.itemId : undefined
  const isCreatingPreset = selectedPresetId === NEW_PRESET_DRAWER_TOKEN
  const selectedPreset =
    selectedPresetId !== undefined && !isCreatingPreset
      ? presetsQuery.presets?.find((p) => p.id === selectedPresetId)
      : undefined
  const selectedName =
    selectedRunId === undefined && selectedPresetId === undefined ? drawer.itemId : undefined
  const selectedItem = selectedName !== undefined ? items?.find((i) => i.name === selectedName) : undefined

  const runsQuery = useWorkflowRunsQuery({
    ...(runsModeFilter === 'standalone'
      ? { standalone: true }
      : runsModeFilter === 'conversation'
        ? { standalone: false }
        : {}),
    ...(runsStatusFilter !== 'all' ? { status: runsStatusFilter } : {}),
    limit: 100,
    enabled: activeTab === 'runs',
    refreshKey: signal?.rev ?? 0,
  })

  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [localImportError, setLocalImportError] = useState<string | undefined>(undefined)

  const batchResumeCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.resume), err instanceof Error ? err.message : String(err), locale),
  })
  const importCtl = usePluginAction({
    notifyError: false,
    formatError: (err) =>
      actionFailedNotice(t(COPY.libImportScript), err instanceof Error ? err.message : String(err), locale),
  })
  const quickRunCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.run), err instanceof Error ? err.message : String(err), locale),
  })
  const pinCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.save), err instanceof Error ? err.message : String(err), locale),
  })

  const importError = localImportError ?? importCtl.error
  const clearImportError = (): void => {
    setLocalImportError(undefined)
    importCtl.clearError()
  }

  const handleImportClick = (): void => {
    clearImportError()
    const inputEl = importInputRef.current
    if (inputEl === null) return
    inputEl.value = ''
    inputEl.click()
  }

  const submitImportScript = (script: string, overwrite: boolean, fallbackName: string): void => {
    void importCtl.run(
      'save',
      overwrite ? { script, overwrite: true } : { script },
      {
        onSuccess: (raw) => {
          setPendingOverwriteImport(undefined)
          const parsed = parseWorkflowSaveResult(raw)
          if (parsed === undefined) {
            const message = libImportInvalidResponse(locale)
            setLocalImportError(message)
            ctx.notify(message, 'error')
            void reload()
            return
          }
          ctx.notify(libImportSavedNotice(parsed.workflow.name, locale))
          void reload()
          void presetsQuery.reload()
          drawer.openItem(parsed.workflow.name, { tab: undefined, run: undefined, preset: undefined, autorun: undefined })
        },
        onError: (message, err) => {
          if (!overwrite && isWorkflowAlreadyExistsError(err)) {
            importCtl.clearError()
            const conflictName = readErrorDetailName(err) ?? fallbackName
            setPendingOverwriteImport({ script, name: conflictName })
            return
          }
          setPendingOverwriteImport(undefined)
          ctx.notify(message, 'error')
        },
      },
    )
  }

  const handleImportFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    clearImportError()
    if (file.size > MAX_IMPORT_SCRIPT_BYTES) {
      const message = libImportTooLarge(file.name, locale)
      setLocalImportError(message)
      ctx.notify(message, 'error')
      return
    }
    let script: string
    try {
      script = await file.text()
    } catch (readErr) {
      const message = libImportReadFailed(
        file.name,
        readErr instanceof Error ? readErr.message : String(readErr),
        locale,
      )
      setLocalImportError(message)
      ctx.notify(message, 'error')
      return
    }
    if (script.trim() === '') {
      const message = libImportEmptyFile(file.name, locale)
      setLocalImportError(message)
      ctx.notify(message, 'error')
      return
    }
    if (script.length > MAX_IMPORT_SCRIPT_CHARS) {
      const message = libImportTooLarge(file.name, locale)
      setLocalImportError(message)
      ctx.notify(message, 'error')
      return
    }
    submitImportScript(script, false, file.name.replace(/\.(?:m?js)$/i, ''))
  }

  const filteredPresets = useMemo(
    () => (presetsQuery.presets === undefined ? undefined : filterWorkflowPresets(presetsQuery.presets, queryDraft)),
    [presetsQuery.presets, queryDraft],
  )
  const filteredDefinitions = useMemo(
    () => (items === undefined ? undefined : filterSavedWorkflows(items, queryDraft)),
    [items, queryDraft],
  )
  const filteredRuns = useMemo(
    () =>
      runsQuery.runs === undefined
        ? undefined
        : sortWorkflowRunsForDisplay(filterWorkflowRuns(runsQuery.runs, queryDraft), conversationsById),
    [runsQuery.runs, queryDraft, conversationsById],
  )

  const resumableStandaloneCount = useMemo(
    () =>
      (runsQuery.runs ?? []).filter(
        (r) =>
          r.conversationId === undefined &&
          r.status === 'failed' &&
          r.resumable === true &&
          r.resumedByRunId === undefined,
      ).length,
    [runsQuery.runs],
  )

  const clearOtherDrawerParams = (
    keep: 'wf' | 'run' | 'preset',
    resetTab = false,
  ): Record<string, undefined> | undefined => {
    const extra: Record<string, undefined> = {}
    if (keep !== 'wf' && props.params['wf'] !== undefined) extra['wf'] = undefined
    if (keep !== 'run' && props.params['run'] !== undefined) extra['run'] = undefined
    if (keep !== 'preset' && props.params['preset'] !== undefined) extra['preset'] = undefined
    if (props.params['autorun'] !== undefined) extra['autorun'] = undefined
    if (resetTab && props.params['tab'] !== undefined) extra['tab'] = undefined
    return Object.keys(extra).length > 0 ? extra : undefined
  }

  const handleOpenRun = (run: WorkflowRunSummary): void => {
    setCachedRunsById((prev) => ({ ...prev, [run.id]: run }))
    runDrawer.openItem(run.id, clearOtherDrawerParams('run'))
  }

  const handleOpenWorkflow = (name: string): void => {
    setRunDraftSeed(undefined)
    drawer.openItem(name, clearOtherDrawerParams('wf', true))
  }

  const handleOpenPreset = (presetId: string): void => {
    setPresetDraftSeed(undefined)
    presetDrawer.openItem(presetId, clearOtherDrawerParams('preset', true))
  }

  const handleOpenNewPreset = (seed?: PresetDraftSeed): void => {
    setPresetDraftSeed(seed)
    presetDrawer.openItem(NEW_PRESET_DRAWER_TOKEN, clearOtherDrawerParams('preset', true))
  }

  const executePresetRun = (preset: WorkflowPresetView): void => {
    void quickRunCtl.run(
      'run',
      { preset: preset.id },
      {
        key: `preset:${preset.id}`,
        onSuccess: (raw) => {
          const started = parseWorkflowRunResult(raw)
          ctx.notify(presetRunStartedNotice(preset.name, started?.id, locale))
          void presetsQuery.reload()
          if (started !== undefined) handleOpenRun(started)
        },
      },
    )
  }

  const handlePresetQuickRunClick = (preset: WorkflowPresetView): void => {
    if (preset.confirmBeforeRun) {
      setConfirmRunPreset(preset)
      return
    }
    executePresetRun(preset)
  }

  const handleWorkflowQuickRun = (item: SavedWorkflowView): void => {
    void quickRunCtl.run(
      'run',
      { name: item.name },
      {
        key: `wf:${item.name}`,
        onSuccess: (raw) => {
          const started = parseWorkflowRunResult(raw)
          ctx.notify(libRunStartedStandalone(item.name, started?.id, locale))
          if (started !== undefined) handleOpenRun(started)
        },
      },
    )
  }

  const handleSaveRunAsPreset = (run: WorkflowRunSummary): void => {
    if (run.savedName === undefined) return
    if (run.argsRedacted === true) {
      ctx.notify(t(COPY.runArgsRedactedNotice), 'warning')
    }
    const rawArgs = !run.argsRedacted ? asPlainRecord(run.args) : undefined
    handleOpenNewPreset({
      name: run.presetName ?? run.savedName,
      workflowName: run.savedName,
      ...(run.nodeId !== undefined ? { nodeId: run.nodeId } : {}),
      ...(run.cwd !== undefined ? { cwd: run.cwd } : {}),
      ...(run.profileId !== undefined ? { profileId: run.profileId } : {}),
      ...(rawArgs !== undefined ? { args: rawArgs } : {}),
    })
  }

  const handleEditRerun = (run: WorkflowRunSummary): void => {
    if (run.savedName === undefined) return
    if (run.argsRedacted === true) {
      ctx.notify(t(COPY.runArgsRedactedNotice), 'warning')
    }
    const rawArgs = !run.argsRedacted ? asPlainRecord(run.args) : undefined
    setRunDraftSeed({
      workflowName: run.savedName,
      mode: run.conversationId !== undefined ? 'conversation' : 'standalone',
      ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
      ...(run.nodeId !== undefined ? { nodeId: run.nodeId } : {}),
      ...(run.cwd !== undefined ? { cwd: run.cwd } : {}),
      ...(run.profileId !== undefined ? { profileId: run.profileId } : {}),
      ...(rawArgs !== undefined ? { args: rawArgs } : {}),
      ...(run.argsRedacted === true ? { argsRedacted: true } : {}),
      nonce: ++runSeedNonceRef.current,
    })
    drawer.openItem(run.savedName, clearOtherDrawerParams('wf', true))
  }

  const handleTogglePresetPin = (preset: WorkflowPresetView): void => {
    void pinCtl.run(
      'preset_save',
      {
        id: preset.id,
        overwrite: true,
        name: preset.name,
        workflowName: preset.workflowName,
        pinned: !preset.pinned,
        ...(preset.description !== undefined ? { description: preset.description } : {}),
        ...(preset.nodeId !== undefined ? { nodeId: preset.nodeId } : {}),
        ...(preset.cwd !== undefined ? { cwd: preset.cwd } : {}),
        ...(preset.profileId !== undefined ? { profileId: preset.profileId } : {}),
        ...(preset.args !== undefined ? { args: preset.args } : {}),
        ...(preset.confirmBeforeRun === true ? { confirmBeforeRun: true } : {}),
      },
      {
        key: `pin:${preset.id}`,
        onSuccess: () => void presetsQuery.reload(),
      },
    )
  }

  // One-shot declarative `?autorun=1` trigger (e.g. from Omnibox secondaryAction Alt+Enter):
  // clears `autorun` immediately to avoid double-launch on refresh and preserves `confirmBeforeRun`.
  const autorunParam = props.params['autorun'] === '1'
  const consumedAutorunKeyRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!autorunParam) {
      consumedAutorunKeyRef.current = undefined
      return
    }
    if (selectedPresetId !== undefined && !isCreatingPreset) {
      if (presetsQuery.presets === undefined) return
      const key = `preset:${selectedPresetId}`
      if (consumedAutorunKeyRef.current === key) return
      consumedAutorunKeyRef.current = key
      props.setParams({ autorun: undefined })
      if (selectedPreset !== undefined && selectedPreset.health.status === 'ok') {
        handlePresetQuickRunClick(selectedPreset)
      }
      return
    }
    if (selectedName !== undefined) {
      if (items === undefined) return
      const key = `wf:${selectedName}`
      if (consumedAutorunKeyRef.current === key) return
      consumedAutorunKeyRef.current = key
      props.setParams({ autorun: undefined })
      if (selectedItem !== undefined) {
        if (canQuickRunWorkflow(selectedItem)) {
          handleWorkflowQuickRun(selectedItem)
        } else {
          ctx.notify(libAutorunBlockedNotice(selectedItem.name, locale), 'warning')
        }
      }
      return
    }
    props.setParams({ autorun: undefined })
  }, [
    autorunParam,
    selectedPresetId,
    isCreatingPreset,
    presetsQuery.presets,
    selectedPreset,
    selectedName,
    items,
    selectedItem,
    locale,
  ])

  const handleResumeFailedStandalone = (): void => {
    void batchResumeCtl.run(
      'resume_failed',
      { standalone: true },
      {
        onSuccess: (raw) => {
          const parsed = parseResumeFailedResult(raw)
          if (parsed === undefined) {
            ctx.notify(workbenchResumeInvalidResult(locale), 'error')
            return
          }
          if (parsed.resumedCount > 0) {
            ctx.notify(workbenchResumeStarted(parsed.resumedCount, parsed.skippedCount, locale))
          } else {
            ctx.notify(workbenchResumeAllSkipped(parsed.skippedCount, locale), 'warning')
          }
          void runsQuery.reload()
        },
      },
    )
  }

  const statusOptions = useMemo(
    () => [
      { value: 'all', label: t(COPY.libRunsStatusAll) },
      { value: 'running', label: statusLabel('working', locale) },
      { value: 'completed', label: statusLabel('done', locale) },
      { value: 'failed', label: statusLabel('error', locale) },
      { value: 'aborted', label: statusLabel('aborted', locale) },
    ],
    [locale],
  )

  const hasSavedDefinitions = (items?.length ?? 0) > 0
  const activeRunInitial =
    selectedRunId !== undefined
      ? (runsQuery.runs?.find((r) => r.id === selectedRunId) ?? cachedRunsById[selectedRunId])
      : undefined
  const activeCountText =
    activeTab === 'runs'
      ? libRunsSubtitle(
          runsQuery.runs?.length ?? 0,
          signal?.runningCount ?? (runsQuery.runs ?? []).filter((r) => r.status === 'running').length,
          locale,
        )
      : libSubtitle(items?.length ?? 0, locale)

  return (
    <Screen
      layout="contained"
      className="wf-lib-screen"
      title={t(COPY.libTitle)}
      actions={
        <>
          <input
            ref={importInputRef}
            type="file"
            accept=".js,.mjs,text/javascript,application/javascript"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            aria-label={t(COPY.libImportInputAria)}
            onChange={(event) => void handleImportFileChange(event)}
          />
          <Button
            variant="secondary"
            size="sm"
            icon="upload"
            pending={importCtl.pending}
            onClick={handleImportClick}
          >
            <span className="pane-action-label">
              {importCtl.pending ? t(COPY.libImporting) : t(COPY.libImportScript)}
            </span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            disabled={!hasSavedDefinitions}
            title={!hasSavedDefinitions ? t(COPY.presetsNeedWorkflowHint) : undefined}
            onClick={() => handleOpenNewPreset()}
          >
            <span className="pane-action-label">{t(COPY.presetsNewButton)}</span>
          </Button>
        </>
      }
      toolbar={
        <ScreenToolbar
          label={t(COPY.libTitle)}
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={queryDraft}
              onChange={(value) => {
                setQueryDraft(value)
                props.setParams({ q: value === '' ? undefined : value })
              }}
              placeholder={
                activeTab === 'runs'
                  ? t(COPY.libRunsSearchPlaceholder)
                  : t(COPY.libSearchPlaceholder)
              }
              ariaLabel={t(COPY.libSearchAria)}
            />
          }
        >
          <SegmentedControl
            size="sm"
            aria-label={t(COPY.libTitle)}
            value={activeTab}
            onValueChange={(next) =>
              props.setParams({ tab: next === 'runs' ? 'runs' : undefined })
            }
            items={[
              {
                value: 'definitions',
                label: t(COPY.libTabDefinitions),
                ...(items !== undefined ? { badge: <TabCount>{items.length}</TabCount> } : {}),
              },
              {
                value: 'runs',
                label: t(COPY.libTabRuns),
                ...((signal?.runningCount ?? 0) > 0
                  ? { badge: <TabCount>{signal!.runningCount}</TabCount> }
                  : runsQuery.runs !== undefined
                    ? { badge: <TabCount>{runsQuery.runs.length}</TabCount> }
                    : {}),
              },
            ]}
          />
          <span className="text-muted tabular-nums wf-lib-count">{activeCountText}</span>
        </ScreenToolbar>
      }
    >
      {importError ? (
        <Callout tone="err">
          <div>{importError}</div>
          <Button variant="ghost" size="xs" onClick={clearImportError}>
            {t(COPY.close)}
          </Button>
        </Callout>
      ) : null}

      {activeTab === 'definitions' ? (
        <>
          {presetsQuery.error ? (
            <Callout tone="err">
              <div>{presetsQuery.error}</div>
              <Button variant="secondary" size="xs" onClick={() => void presetsQuery.reload()}>
                {t(COPY.retry)}
              </Button>
            </Callout>
          ) : null}

          {presetsQuery.presets !== undefined &&
          presetsQuery.presets.length > 0 &&
          filteredPresets !== undefined &&
          filteredPresets.length > 0 ? (
            <ScreenSection
              collapsible
              persistKey="wf-presets-section"
              rule
              leading={<HelmxIcon name="zap" size={14} />}
              title={t(COPY.presetsSectionTitle)}
              count={filteredPresets.length}
              className="wf-presets-section"
            >
              <List label={t(COPY.presetsSectionTitle)}>
                {filteredPresets.map((preset) => {
                  const unhealthy = preset.health.status !== 'ok'
                  const runningThis = quickRunCtl.pendingKey === `preset:${preset.id}`
                  const light = presetStatusLight(preset)
                  const targetText = presetTargetSummary(preset, locale)
                  return (
                    <ListRow
                      key={preset.id}
                      data-preset-id={preset.id}
                      selected={selectedPresetId === preset.id}
                      tone={unhealthy ? 'warn' : preset.lastRun?.status === 'failed' ? 'danger' : 'default'}
                      leading={<HelmxIcon name="zap" size={14} className="text-muted" />}
                      title={preset.name}
                      meta={
                        <>
                          <span className="mono text-muted" title={preset.cwd ?? targetText}>
                            {targetText}
                          </span>
                          {preset.pinned ? (
                            <Badge tone="accent">{t(COPY.presetsBadgePinned)}</Badge>
                          ) : null}
                          {preset.confirmBeforeRun ? (
                            <Badge tone="neutral">{t(COPY.presetsBadgeConfirm)}</Badge>
                          ) : null}
                          {unhealthy ? (
                            <Badge tone="warn" title={preset.health.message}>
                              {t(COPY.presetsBadgeUnhealthy)}
                            </Badge>
                          ) : null}
                        </>
                      }
                      description={
                        unhealthy && preset.health.message ? (
                          <span className="wf-lib-row-warn">{firstLineOf(preset.health.message, 120)}</span>
                        ) : preset.description ? (
                          firstLineOf(preset.description, 120)
                        ) : undefined
                      }
                      trailing={
                        <Stack direction="horizontal" align="center" gap="sm">
                          {preset.lastRun !== undefined ? (
                            <span className="wf-lib-row-facts tabular-nums">
                              {presetLastRunLabel(preset, locale)}
                            </span>
                          ) : null}
                          <Button
                            variant="secondary"
                            size="xs"
                            icon="play"
                            className="wf-preset-run-btn"
                            pending={runningThis}
                            disabled={unhealthy || quickRunCtl.pending}
                            title={unhealthy ? preset.health.message : undefined}
                            onClick={(e) => {
                              e.stopPropagation()
                              handlePresetQuickRunClick(preset)
                            }}
                          >
                            {t(COPY.run)}
                          </Button>
                        </Stack>
                      }
                      status={
                        <StatusLight
                          status={light}
                          aria-label={
                            unhealthy
                              ? t(COPY.presetsBadgeUnhealthy)
                              : preset.lastRun !== undefined
                                ? statusLabel(
                                    preset.lastRun.status === 'running'
                                      ? 'working'
                                      : preset.lastRun.status === 'completed'
                                        ? 'done'
                                        : preset.lastRun.status === 'aborted'
                                          ? 'aborted'
                                          : 'error',
                                    locale,
                                  )
                                : t(COPY.presetsNeverRun)
                          }
                        />
                      }
                      actions={
                        <IconButton
                          variant="ghost"
                          size="xs"
                          icon={preset.pinned ? 'pin-off' : 'pin'}
                          pending={pinCtl.pendingKey === `pin:${preset.id}`}
                          disabled={pinCtl.pending}
                          label={preset.pinned ? t(COPY.presetsUnpinAction) : t(COPY.presetsPinAction)}
                          title={preset.pinned ? t(COPY.presetsUnpinAction) : t(COPY.presetsPinAction)}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleTogglePresetPin(preset)
                          }}
                        />
                      }
                      onSelect={() => handleOpenPreset(preset.id)}
                    />
                  )
                })}
              </List>
            </ScreenSection>
          ) : null}

          {loading && items === undefined ? <LoadingState label={t(COPY.loading)} /> : null}
          {error ? (
            <Callout tone="err">
              <div>{error}</div>
              <Button variant="secondary" size="xs" onClick={() => void reload()}>
                {t(COPY.retry)}
              </Button>
            </Callout>
          ) : null}
          {items !== undefined && items.length === 0 && !error ? (
            <EmptyState
              icon={<HelmxIcon name="workflow" size={20} />}
              title={t(COPY.libEmptyTitle)}
              hint={t(COPY.libEmptyHint)}
            />
          ) : null}
          {filteredDefinitions !== undefined &&
          filteredDefinitions.length === 0 &&
          (filteredPresets === undefined || filteredPresets.length === 0) &&
          queryDraft.trim() !== '' ? (
            <EmptyState compact title={libNoMatch(queryDraft.trim(), locale)} />
          ) : null}

          {filteredDefinitions !== undefined && filteredDefinitions.length > 0 ? (
            <List label={t(COPY.libTitle)}>
              {filteredDefinitions.map((item) => {
                const paramCount = extractSchemaFormFields(item.inputSchema).fields.length
                const quickRunnable = canQuickRunWorkflow(item)
                const quickRunning = quickRunCtl.pendingKey === `wf:${item.name}`
                return (
                  <ListRow
                    key={item.name}
                    data-workflow-name={item.name}
                    selected={selectedName === item.name}
                    tone={item.metadataError ? 'warn' : 'default'}
                    leading={
                      <HelmxIcon
                        name={item.runtime === 'node' ? 'terminal' : 'workflow'}
                        size={14}
                        className="text-muted"
                      />
                    }
                    title={
                      <span className="mono" title={item.path ?? item.name}>
                        {item.name}
                      </span>
                    }
                    meta={
                      item.metadataError ? (
                        <Badge tone="warn">{t(COPY.libMetadataBadge)}</Badge>
                      ) : (
                        <>
                          {item.runtime === 'node' ? (
                            <Badge tone="neutral">{t(COPY.runtimeNodeBadge)}</Badge>
                          ) : null}
                          {item.phases ? (
                            <Badge tone="neutral" title={item.phases.map((p) => p.title).join(' → ')}>
                              {libPhasesSummary(item.phases.length, item.phases.map((p) => p.title).join(' / '), locale)}
                            </Badge>
                          ) : null}
                          {paramCount > 0 ? (
                            <Badge tone="neutral">{libSchemaFieldsBadge(paramCount, locale)}</Badge>
                          ) : null}
                        </>
                      )
                    }
                    description={
                      item.metadataError ? (
                        <span className="wf-lib-row-warn">
                          {libMetadataErrorText(firstLineOf(item.metadataError, 120), locale)}
                        </span>
                      ) : item.description ? (
                        firstLineOf(item.description, 140)
                      ) : (
                        t(COPY.libNoDescription)
                      )
                    }
                    trailing={
                      <span className="wf-lib-row-facts tabular-nums">
                        {formatTime(item.updatedAt)} · {formatBytes(item.size)}
                      </span>
                    }
                    actions={
                      quickRunnable ? (
                        <IconButton
                          variant="ghost"
                          size="xs"
                          icon="play"
                          pending={quickRunning}
                          disabled={quickRunCtl.pending}
                          label={`${t(COPY.libQuickRunAria)} ${item.name}`}
                          title={t(COPY.libQuickRunAria)}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleWorkflowQuickRun(item)
                          }}
                        />
                      ) : undefined
                    }
                    onSelect={() => handleOpenWorkflow(item.name)}
                  />
                )
              })}
            </List>
          ) : null}
        </>
      ) : (
        <>
          <div className="wf-runs-filter-bar">
            <SegmentedControl
              size="sm"
              aria-label={t(COPY.runDrawerMode)}
              value={runsModeFilter}
              onValueChange={(next) =>
                setRunsModeFilter(
                  next === 'standalone' ? 'standalone' : next === 'conversation' ? 'conversation' : 'all',
                )
              }
              items={[
                { value: 'all', label: t(COPY.libRunsAllModes) },
                { value: 'standalone', label: t(COPY.libModeStandalone) },
                { value: 'conversation', label: t(COPY.libModeConversation) },
              ]}
            />
            <div className="wf-runs-status-select">
              <Select
                size="sm"
                inline={props.inlineDrawer}
                value={runsStatusFilter}
                options={statusOptions}
                aria-label={t(COPY.libRunsStatusAria)}
                onChange={(e) => setRunsStatusFilter(e.target.value as RunsStatusFilter)}
              />
            </div>
            <div className="flex-1" />
            {resumableStandaloneCount > 0 ? (
              <Button
                variant="secondary"
                size="sm"
                icon="rotate-cw"
                pending={batchResumeCtl.pending}
                onClick={handleResumeFailedStandalone}
              >
                {libRunsResumeFailedStandaloneLabel(resumableStandaloneCount, locale)}
              </Button>
            ) : null}
          </div>

          {runsQuery.loading && runsQuery.runs === undefined ? <LoadingState label={t(COPY.loading)} /> : null}
          {runsQuery.error ? (
            <Callout tone="err">
              <div>{runsQuery.error}</div>
              <Button variant="secondary" size="xs" onClick={() => void runsQuery.reload()}>
                {t(COPY.retry)}
              </Button>
            </Callout>
          ) : null}
          {runsQuery.runs !== undefined && runsQuery.runs.length === 0 && !runsQuery.error ? (
            <EmptyState
              icon={<HelmxIcon name="workflow" size={20} />}
              title={t(COPY.libRunsEmptyTitle)}
              hint={t(COPY.libRunsEmptyHint)}
            />
          ) : null}
          {filteredRuns !== undefined && filteredRuns.length === 0 && queryDraft.trim() !== '' ? (
            <EmptyState compact title={libRunsNoMatch(queryDraft.trim(), locale)} />
          ) : null}

          {filteredRuns !== undefined && filteredRuns.length > 0 ? (
            <List label={t(COPY.libTabRuns)}>
              {filteredRuns.map((run) => (
                <WorkflowRunListRow
                  key={run.id}
                  run={run}
                  effectiveStatus={resolveRunDisplayStatus(run, conversationsById)}
                  selected={selectedRunId === run.id}
                  locale={locale}
                  onSelect={handleOpenRun}
                />
              ))}
            </List>
          ) : null}
        </>
      )}

      {confirmRunPreset !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirmRunPreset(undefined)
          }}
          inline={props.inlineDrawer}
          pending={quickRunCtl.pendingKey === `preset:${confirmRunPreset.id}`}
          title={t(COPY.presetsRunConfirmTitle)}
          description={presetRunConfirmDesc(
            confirmRunPreset.name,
            confirmRunPreset.workflowName,
            confirmRunPreset.nodeId,
            confirmRunPreset.cwd,
            locale,
          )}
          confirmText={t(COPY.presetsRunConfirmBtn)}
          cancelText={t(COPY.cancel)}
          onConfirm={() => {
            const target = confirmRunPreset
            setConfirmRunPreset(undefined)
            executePresetRun(target)
          }}
        />
      ) : null}

      {pendingOverwriteImport !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingOverwriteImport(undefined)
          }}
          inline={props.inlineDrawer}
          pending={importCtl.pending}
          title={t(COPY.libImportOverwriteTitle)}
          description={libImportOverwriteDesc(pendingOverwriteImport.name, locale)}
          confirmText={importCtl.pending ? t(COPY.libImporting) : t(COPY.libImportOverwriteBtn)}
          cancelText={t(COPY.cancel)}
          onConfirm={() => {
            const target = pendingOverwriteImport
            submitImportScript(target.script, true, target.name)
          }}
        />
      ) : null}

      {selectedItem !== undefined ? (
        <WorkflowLibraryDrawer
          item={selectedItem}
          initialRunSeed={runDraftSeed}
          inline={props.inlineDrawer}
          onClose={() => {
            setRunDraftSeed(undefined)
            drawer.close()
          }}
          onDeleted={() => {
            void reload()
            void presetsQuery.reload()
            drawer.close()
          }}
          onRunStarted={(started) => {
            if (started !== undefined) {
              handleOpenRun(started)
            }
          }}
          onOpenRun={handleOpenRun}
          onSaveAsPreset={(seed) => handleOpenNewPreset(seed)}
        />
      ) : null}

      {(isCreatingPreset || selectedPreset !== undefined) ? (
        <WorkflowPresetDrawer
          preset={selectedPreset}
          initialDraft={isCreatingPreset ? presetDraftSeed : undefined}
          savedWorkflows={items ?? []}
          inline={props.inlineDrawer}
          onClose={() => {
            setPresetDraftSeed(undefined)
            presetDrawer.close()
          }}
          onSaved={(saved) => {
            setPresetDraftSeed(undefined)
            void presetsQuery.reload()
            presetDrawer.openItem(saved.id, clearOtherDrawerParams('preset'))
          }}
          onDeleted={() => {
            setPresetDraftSeed(undefined)
            void presetsQuery.reload()
            presetDrawer.close()
          }}
          onOpenRun={handleOpenRun}
        />
      ) : null}

      {selectedRunId !== undefined ? (
        <WorkflowRunDrawer
          runId={selectedRunId}
          initialRun={activeRunInitial}
          inline={props.inlineDrawer}
          onClose={() => runDrawer.close()}
          onSelectRun={(nextRunId) => runDrawer.openItem(nextRunId, clearOtherDrawerParams('run'))}
          onOpenWorkflow={handleOpenWorkflow}
          onOpenPreset={handleOpenPreset}
          onSaveAsPreset={handleSaveRunAsPreset}
          onEditRerun={handleEditRerun}
          onMutated={() => {
            if (activeTab === 'runs') void runsQuery.reload()
            void presetsQuery.reload()
          }}
        />
      ) : null}
    </Screen>
  )
}
