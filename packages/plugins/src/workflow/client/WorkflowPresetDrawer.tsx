/**
 * Right DetailDrawer for creating, editing, inspecting, and launching a saved
 * workflow launch preset (`?preset=<id>` or `?preset=__new__`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  Field,
  Input,
  List,
  ListRow,
  LoadingState,
  MonoId,
  Select,
  Stack,
  StatusLight,
  Switch,
  TabCount,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  formatCompactTimestamp,
  formatDurationMs,
  resolveLocalizedText,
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
} from '@helmx/plugin-client'
import type { WorkflowPresetView, WorkflowRunSummary } from '../../contracts-types.js'
import {
  buildInitialFormState,
  compileFormValuesToArgs,
  extractSchemaFormFields,
  hydrateFormValuesFromJson,
  serializeFormValuesToJson,
  type ArgsFormValue,
} from './args-form-model.js'
import { WorkflowArgsForm, type ArgsInputMode } from './WorkflowArgsForm.js'
import {
  COPY,
  actionFailedNotice,
  formHydrateError,
  libRunsConvBadge,
  presetDeleteConfirmDesc,
  presetDeletedNotice,
  presetRunConfirmDesc,
  presetRunStartedNotice,
  presetSavedNotice,
  statusLabel,
} from './copy.js'
import {
  executionLightStatus,
  resolveRunDisplayName,
  resolveRunDisplayStatus,
  sortWorkflowRunsForDisplay,
  statusFromRun,
} from './execution-model.js'
import { useWorkflowRunsQuery, useWorkflowRunsSignal } from './hooks.js'
import {
  asPlainRecord,
  firstLineOf,
  parseWorkflowArgsInput,
  parseWorkflowPresetSaveResult,
  parseWorkflowRunResult,
  type SavedWorkflowView,
} from './parsers.js'

export interface PresetDraftSeed {
  name?: string
  description?: string
  workflowName?: string
  nodeId?: string
  cwd?: string
  profileId?: string
  args?: Record<string, unknown>
  confirmBeforeRun?: boolean
}

export interface WorkflowPresetDrawerProps {
  /** Existing preset when editing; undefined when creating a new preset. */
  preset?: WorkflowPresetView
  /** Optional initial values when creating a preset from a definition or historical run. */
  initialDraft?: PresetDraftSeed
  savedWorkflows: ReadonlyArray<SavedWorkflowView>
  inline?: boolean
  onClose: () => void
  onSaved: (preset: WorkflowPresetView) => void
  onDeleted: () => void
  onRunStarted: (run: WorkflowRunSummary | undefined) => void
  onOpenRun: (run: WorkflowRunSummary) => void
}

type PresetDrawerTab = 'config' | 'runs'

const PROFILE_DEFAULT_OPTION = '__default__'

function presetRunRowTrailing(run: WorkflowRunSummary): string {
  const parts: string[] = []
  if (run.nodeId !== undefined && run.nodeId !== 'local') parts.push(run.nodeId)
  if (run.status !== 'running') {
    parts.push(formatDurationMs(Math.max(0, (run.settledAt ?? run.updatedAt) - run.createdAt)))
  }
  parts.push(formatCompactTimestamp(run.createdAt))
  return parts.join(' · ')
}

function hydrateInitialArgsState(
  workflow: SavedWorkflowView | undefined,
  initialArgs: Record<string, unknown> | undefined,
): {
  mode: ArgsInputMode
  jsonDraft: string
  formValues: Record<string, ArgsFormValue>
  touched: Record<string, boolean>
} {
  const extracted = extractSchemaFormFields(workflow?.inputSchema)
  if (initialArgs !== undefined && Object.keys(initialArgs).length > 0) {
    const json = JSON.stringify(initialArgs, null, 2)
    if (extracted.supported) {
      const hydrated = hydrateFormValuesFromJson(extracted.fields, json)
      if (hydrated.ok) {
        return {
          mode: 'form',
          jsonDraft: json,
          formValues: hydrated.values,
          touched: hydrated.touched,
        }
      }
    }
    const base = buildInitialFormState(extracted.fields)
    return {
      mode: 'json',
      jsonDraft: json,
      formValues: base.values,
      touched: base.touched,
    }
  }
  const base = buildInitialFormState(extracted.fields)
  return {
    mode: extracted.supported ? 'form' : 'json',
    jsonDraft: '',
    formValues: base.values,
    touched: base.touched,
  }
}

export function WorkflowPresetDrawer(props: WorkflowPresetDrawerProps): ReactNode {
  const {
    preset,
    initialDraft,
    savedWorkflows,
    inline,
    onClose,
    onSaved,
    onDeleted,
    onRunStarted,
    onOpenRun,
  } = props
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const isCreate = preset === undefined
  const defaultWorkflowName =
    preset?.workflowName ??
    initialDraft?.workflowName ??
    savedWorkflows.find((w) => w.metadataError === undefined)?.name ??
    ''

  const [drawerTab, setDrawerTab] = useState<PresetDrawerTab>('config')
  const [name, setName] = useState(preset?.name ?? initialDraft?.name ?? '')
  const [description, setDescription] = useState(preset?.description ?? initialDraft?.description ?? '')
  const [workflowName, setWorkflowName] = useState(defaultWorkflowName)
  const [targetNodeId, setTargetNodeId] = useState(preset?.nodeId ?? initialDraft?.nodeId ?? 'local')
  const [targetCwd, setTargetCwd] = useState(preset?.cwd ?? initialDraft?.cwd ?? '')
  const [targetProfileId, setTargetProfileId] = useState(
    preset?.profileId ?? initialDraft?.profileId ?? PROFILE_DEFAULT_OPTION,
  )
  const [confirmBeforeRun, setConfirmBeforeRun] = useState(
    preset?.confirmBeforeRun ?? initialDraft?.confirmBeforeRun ?? false,
  )

  const selectedWorkflow = useMemo(
    () => savedWorkflows.find((w) => w.name === workflowName),
    [savedWorkflows, workflowName],
  )
  const extractedSchema = useMemo(
    () => extractSchemaFormFields(selectedWorkflow?.inputSchema),
    [selectedWorkflow?.inputSchema],
  )

  const [argsMode, setArgsMode] = useState<ArgsInputMode>(() =>
    hydrateInitialArgsState(
      savedWorkflows.find((w) => w.name === defaultWorkflowName),
      preset?.args ?? initialDraft?.args,
    ).mode,
  )
  const [argsJsonDraft, setArgsJsonDraft] = useState(() =>
    hydrateInitialArgsState(
      savedWorkflows.find((w) => w.name === defaultWorkflowName),
      preset?.args ?? initialDraft?.args,
    ).jsonDraft,
  )
  const [argsFormValues, setArgsFormValues] = useState<Record<string, ArgsFormValue>>(() =>
    hydrateInitialArgsState(
      savedWorkflows.find((w) => w.name === defaultWorkflowName),
      preset?.args ?? initialDraft?.args,
    ).formValues,
  )
  const [argsTouched, setArgsTouched] = useState<Record<string, boolean>>(() =>
    hydrateInitialArgsState(
      savedWorkflows.find((w) => w.name === defaultWorkflowName),
      preset?.args ?? initialDraft?.args,
    ).touched,
  )
  const [argsFieldErrors, setArgsFieldErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | undefined>(undefined)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [runConfirmOpen, setRunConfirmOpen] = useState(false)

  const nodes = useHostNodes()
  const profiles = useHostProfiles()
  const conversations = useConversations()
  const signal = useWorkflowRunsSignal()

  // Reset local state whenever switching between presets or opening a new create draft.
  const resetIdentity = preset?.id ?? `new:${initialDraft?.workflowName ?? ''}:${initialDraft?.name ?? ''}`
  useEffect(() => {
    const nextWorkflowName =
      preset?.workflowName ??
      initialDraft?.workflowName ??
      savedWorkflows.find((w) => w.metadataError === undefined)?.name ??
      ''
    const wf = savedWorkflows.find((w) => w.name === nextWorkflowName)
    const initArgs = hydrateInitialArgsState(wf, preset?.args ?? initialDraft?.args)
    setDrawerTab('config')
    setName(preset?.name ?? initialDraft?.name ?? '')
    setDescription(preset?.description ?? initialDraft?.description ?? '')
    setWorkflowName(nextWorkflowName)
    setTargetNodeId(preset?.nodeId ?? initialDraft?.nodeId ?? 'local')
    setTargetCwd(preset?.cwd ?? initialDraft?.cwd ?? '')
    setTargetProfileId(preset?.profileId ?? initialDraft?.profileId ?? PROFILE_DEFAULT_OPTION)
    setConfirmBeforeRun(preset?.confirmBeforeRun ?? initialDraft?.confirmBeforeRun ?? false)
    setArgsMode(initArgs.mode)
    setArgsJsonDraft(initArgs.jsonDraft)
    setArgsFormValues(initArgs.formValues)
    setArgsTouched(initArgs.touched)
    setArgsFieldErrors({})
    setFormError(undefined)
    setDeleteConfirmOpen(false)
    setRunConfirmOpen(false)
  }, [resetIdentity])

  const saveCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.save), err instanceof Error ? err.message : String(err), locale),
  })
  const deleteCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.delete), err instanceof Error ? err.message : String(err), locale),
  })
  const runCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.run), err instanceof Error ? err.message : String(err), locale),
  })

  const presetRunsQuery = useWorkflowRunsQuery({
    presetId: preset?.id,
    limit: 50,
    enabled: !isCreate && drawerTab === 'runs',
    refreshKey: signal?.rev ?? 0,
  })
  const conversationsById = useMemo(
    () => new Map<number, ConversationSummary>(conversations.map((c) => [c.id, c])),
    [conversations],
  )
  const sortedPresetRuns = useMemo(
    () =>
      presetRunsQuery.runs === undefined
        ? undefined
        : sortWorkflowRunsForDisplay(presetRunsQuery.runs, conversationsById),
    [presetRunsQuery.runs, conversationsById],
  )

  const workflowOptions = useMemo(() => {
    const opts = savedWorkflows.map((wf) => ({
      value: wf.name,
      label: wf.metadataError ? `${wf.name} [${t(COPY.libMetadataBadge)}]` : wf.name,
    }))
    if (workflowName !== '' && !opts.some((o) => o.value === workflowName)) {
      opts.unshift({
        value: workflowName,
        label: locale === 'zh-CN' ? `${workflowName} [已删除]` : `${workflowName} [missing]`,
      })
    }
    return opts
  }, [savedWorkflows, workflowName, locale])

  const nodeOptions = useMemo(() => {
    const opts = [{ value: 'local', label: t(COPY.libNodeLocalDefault) }]
    for (const node of nodes ?? []) {
      if (node.id === 'local') continue
      const suffix = node.hostname ? ` (${node.hostname})` : ''
      const offline = node.online ? '' : locale === 'zh-CN' ? ' [离线]' : ' [offline]'
      opts.push({ value: node.id, label: `${node.id}${suffix}${offline}` })
    }
    if (targetNodeId !== '' && targetNodeId !== 'local' && !opts.some((o) => o.value === targetNodeId)) {
      opts.push({
        value: targetNodeId,
        label: locale === 'zh-CN' ? `${targetNodeId} [未知]` : `${targetNodeId} [unknown]`,
      })
    }
    return opts
  }, [nodes, targetNodeId, locale])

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

  const handleWorkflowChange = (nextWorkflowName: string): void => {
    setWorkflowName(nextWorkflowName)
    const wf = savedWorkflows.find((w) => w.name === nextWorkflowName)
    const initArgs = hydrateInitialArgsState(wf, undefined)
    setArgsMode(initArgs.mode)
    setArgsJsonDraft(initArgs.jsonDraft)
    setArgsFormValues(initArgs.formValues)
    setArgsTouched(initArgs.touched)
    setArgsFieldErrors({})
    setFormError(undefined)
  }

  const handleArgsModeChange = (next: ArgsInputMode): void => {
    setFormError(undefined)
    setArgsFieldErrors({})
    if (next === 'json' && argsMode === 'form') {
      setArgsJsonDraft(serializeFormValuesToJson(extractedSchema.fields, argsFormValues, argsTouched))
      setArgsMode('json')
      return
    }
    if (next === 'form' && argsMode === 'json') {
      const hydrated = hydrateFormValuesFromJson(extractedSchema.fields, argsJsonDraft)
      if (!hydrated.ok) {
        setFormError(formHydrateError(hydrated.reason, hydrated.detail, locale))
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
    setFormError(undefined)
  }

  const handleSave = useCallback((): void => {
    const trimmedName = name.trim()
    if (trimmedName === '') {
      setFormError(t(COPY.presetsNameRequired))
      return
    }
    if (workflowName.trim() === '') {
      setFormError(t(COPY.presetsWorkflowRequired))
      return
    }

    let resolvedArgs: Record<string, unknown> | undefined
    if (extractedSchema.supported && argsMode === 'form') {
      const compiled = compileFormValuesToArgs(extractedSchema.fields, argsFormValues, argsTouched, locale)
      if (!compiled.ok) {
        setArgsFieldErrors(compiled.fieldErrors)
        setFormError(compiled.summary)
        return
      }
      if (Object.keys(compiled.args).length > 0) resolvedArgs = compiled.args
    } else {
      const parsed = parseWorkflowArgsInput(argsJsonDraft, locale)
      if (!parsed.ok) {
        setFormError(parsed.error)
        return
      }
      if (parsed.args !== undefined) {
        const rec = asPlainRecord(parsed.args)
        if (rec === undefined) {
          setFormError(t(COPY.presetsArgsObjectOnly))
          return
        }
        if (Object.keys(rec).length > 0) resolvedArgs = rec
      }
    }

    setFormError(undefined)
    setArgsFieldErrors({})

    const trimmedDesc = description.trim()
    const trimmedCwd = targetCwd.trim()
    const payload: Record<string, unknown> = {
      name: trimmedName,
      workflowName: workflowName.trim(),
      confirmBeforeRun,
      ...(preset !== undefined ? { id: preset.id, overwrite: true } : {}),
      ...(trimmedDesc !== '' ? { description: trimmedDesc } : {}),
      ...(targetNodeId !== '' && targetNodeId !== 'local' ? { nodeId: targetNodeId } : {}),
      ...(trimmedCwd !== '' ? { cwd: trimmedCwd } : {}),
      ...(targetProfileId !== '' && targetProfileId !== PROFILE_DEFAULT_OPTION ? { profileId: targetProfileId } : {}),
      ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
    }

    void saveCtl.run('preset_save', payload, {
      onSuccess: (raw) => {
        const parsed = parseWorkflowPresetSaveResult(raw)
        if (parsed === undefined) {
          setFormError(t(COPY.presetsSaveInvalid))
          return
        }
        ctx.notify(presetSavedNotice(parsed.preset.name, parsed.created, locale))
        onSaved(parsed.preset)
      },
    })
  }, [
    name,
    workflowName,
    description,
    targetNodeId,
    targetCwd,
    targetProfileId,
    confirmBeforeRun,
    extractedSchema,
    argsMode,
    argsFormValues,
    argsTouched,
    argsJsonDraft,
    preset,
    saveCtl,
    ctx,
    locale,
    onSaved,
  ])

  const executeRunPreset = (): void => {
    if (preset === undefined) return
    void runCtl.run(
      'run',
      { preset: preset.id },
      {
        onSuccess: (raw) => {
          const started = parseWorkflowRunResult(raw)
          ctx.notify(presetRunStartedNotice(preset.name, started?.id, locale))
          onRunStarted(started)
        },
      },
    )
  }

  const handleRunClick = (): void => {
    if (preset === undefined) return
    if (preset.confirmBeforeRun) {
      setRunConfirmOpen(true)
      return
    }
    executeRunPreset()
  }

  const handleDelete = (): void => {
    if (preset === undefined) return
    void deleteCtl.run(
      'preset_delete',
      { id: preset.id },
      {
        onSuccess: () => {
          ctx.notify(presetDeletedNotice(preset.name, locale))
          setDeleteConfirmOpen(false)
          onDeleted()
        },
      },
    )
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && drawerTab === 'config') {
      event.preventDefault()
      handleSave()
    }
  }

  const unhealthy = preset !== undefined && preset.health.status !== 'ok'

  const renderConfigForm = (currentLocale: HelmxLocale): ReactNode => (
    <div onKeyDown={handleKeyDown}>
      {unhealthy && preset.health.message ? (
        <Callout tone="warn">{preset.health.message}</Callout>
      ) : null}

      <Stack gap="md">
        <Field label={t(COPY.presetsFieldName)} required>
          <Input
            size="md"
            value={name}
            placeholder={t(COPY.presetsFieldNamePlaceholder)}
            onChange={(e) => {
              setName(e.target.value)
              setFormError(undefined)
            }}
          />
        </Field>

        <Field label={t(COPY.presetsFieldDesc)}>
          <Input
            size="md"
            value={description}
            placeholder={t(COPY.presetsFieldDescPlaceholder)}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>

        <Field label={t(COPY.presetsFieldWorkflow)} required>
          <Select
            size="md"
            inline={inline}
            searchable={workflowOptions.length >= 5}
            value={workflowName}
            options={workflowOptions}
            placeholder={t(COPY.presetsFieldWorkflowPlaceholder)}
            onChange={(e) => handleWorkflowChange(e.target.value)}
          />
        </Field>

        <div className="wf-target-fields">
          <div className="wf-target-grid">
            <Field label={t(COPY.libTargetNodeLabel)}>
              <Select
                size="md"
                inline={inline}
                value={targetNodeId}
                options={nodeOptions}
                placeholder={nodes === undefined ? t(COPY.libNodeLoadingPlaceholder) : undefined}
                onChange={(e) => setTargetNodeId(e.target.value)}
              />
            </Field>
            <Field label={t(COPY.libTargetProfileLabel)}>
              <Select
                size="md"
                inline={inline}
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
              inline={inline}
              nodeId={targetNodeId || 'local'}
              resetKey={resetIdentity}
              placeholder={t(COPY.libTargetCwdPlaceholder)}
              value={targetCwd}
              onChange={setTargetCwd}
            />
          </Field>
        </div>

        <WorkflowArgsForm
          fields={extractedSchema.fields}
          mode={argsMode}
          onModeChange={handleArgsModeChange}
          jsonDraft={argsJsonDraft}
          onJsonDraftChange={(val) => {
            setArgsJsonDraft(val)
            setFormError(undefined)
          }}
          formValues={argsFormValues}
          onFieldChange={handleFieldChange}
          fieldErrors={argsFieldErrors}
          error={formError}
          inline={inline}
          browseNodeId={targetNodeId || 'local'}
          onNotice={(message, tone) => ctx.notify(message, tone)}
        />

        <Field htmlFor={false} hint={t(COPY.presetsFieldConfirmHint)}>
          <div className="wf-preset-confirm-row">
            <span>{t(COPY.presetsFieldConfirm)}</span>
            <Switch
              checked={confirmBeforeRun}
              aria-label={t(COPY.presetsFieldConfirm)}
              onChange={setConfirmBeforeRun}
            />
          </div>
        </Field>
      </Stack>

      {saveCtl.error ? <Callout tone="err">{saveCtl.error}</Callout> : null}
      {deleteCtl.error ? <Callout tone="err">{deleteCtl.error}</Callout> : null}
      {currentLocale ? null : null}
    </div>
  )

  return (
    <DetailDrawer
      open
      inline={inline}
      initialFocus={isCreate ? 'first-field' : undefined}
      onClose={onClose}
      className="wf-lib-drawer"
      title={isCreate ? t(COPY.presetsNewTitle) : preset.name}
      titleExtra={
        !isCreate ? (
          <>
            {unhealthy ? (
              <Badge tone="warn">{t(COPY.presetsBadgeUnhealthy)}</Badge>
            ) : preset.confirmBeforeRun ? (
              <Badge tone="neutral">{t(COPY.presetsBadgeConfirm)}</Badge>
            ) : null}
          </>
        ) : undefined
      }
      meta={!isCreate ? <MonoId value={preset.id} /> : undefined}
      closeLabel={t(COPY.close)}
      aux={
        !isCreate ? (
          <>
            <ConfirmDialog
              open={deleteConfirmOpen}
              onOpenChange={setDeleteConfirmOpen}
              inline={inline}
              danger
              pending={deleteCtl.pending}
              title={t(COPY.presetsDeleteTitle)}
              description={presetDeleteConfirmDesc(preset.name, locale)}
              confirmText={deleteCtl.pending ? t(COPY.deleting) : t(COPY.presetsDeleteConfirmBtn)}
              cancelText={t(COPY.cancel)}
              onConfirm={handleDelete}
            />
            <ConfirmDialog
              open={runConfirmOpen}
              onOpenChange={setRunConfirmOpen}
              inline={inline}
              pending={runCtl.pending}
              title={t(COPY.presetsRunConfirmTitle)}
              description={presetRunConfirmDesc(
                preset.name,
                preset.workflowName,
                preset.nodeId,
                preset.cwd,
                locale,
              )}
              confirmText={t(COPY.presetsRunConfirmBtn)}
              cancelText={t(COPY.cancel)}
              onConfirm={() => {
                setRunConfirmOpen(false)
                executeRunPreset()
              }}
            />
          </>
        ) : undefined
      }
      footer={
        <>
          {!isCreate ? (
            <Button
              variant="danger"
              size="sm"
              icon="trash-2"
              pending={deleteCtl.pending}
              disabled={saveCtl.pending || runCtl.pending}
              onClick={() => setDeleteConfirmOpen(true)}
            >
              {t(COPY.delete)}
            </Button>
          ) : null}
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t(isCreate ? COPY.cancel : COPY.close)}
          </Button>
          {!isCreate ? (
            <Button
              variant="secondary"
              size="sm"
              icon="play"
              pending={runCtl.pending}
              disabled={unhealthy || saveCtl.pending || deleteCtl.pending}
              title={unhealthy ? preset.health.message : undefined}
              onClick={handleRunClick}
            >
              {t(COPY.presetsRunNow)}
            </Button>
          ) : null}
          {isCreate || drawerTab === 'config' ? (
            <Button
              variant="primary"
              size="sm"
              icon="check"
              pending={saveCtl.pending}
              disabled={deleteCtl.pending || runCtl.pending}
              onClick={handleSave}
            >
              {saveCtl.pending ? t(COPY.saving) : t(COPY.save)}
            </Button>
          ) : null}
        </>
      }
    >
      {isCreate ? (
        renderConfigForm(locale)
      ) : (
        <Tabs
          variant="underline"
          size="sm"
          value={drawerTab}
          onValueChange={(next) => setDrawerTab(next === 'runs' ? 'runs' : 'config')}
        >
          <TabsList>
            <TabsTrigger value="config">{t(COPY.presetsTabConfig)}</TabsTrigger>
            <TabsTrigger value="runs">
              <span>{t(COPY.presetsTabRuns)}</span>
              {presetRunsQuery.runs !== undefined ? <TabCount>{presetRunsQuery.runs.length}</TabCount> : null}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="config" className="wf-lib-tab-panel">
            {renderConfigForm(locale)}
          </TabsContent>

          <TabsContent value="runs" className="wf-lib-tab-panel">
            {presetRunsQuery.loading && presetRunsQuery.runs === undefined ? (
              <LoadingState label={t(COPY.loading)} />
            ) : null}
            {presetRunsQuery.error ? (
              <Callout tone="err">
                <div>{presetRunsQuery.error}</div>
                <Button size="xs" onClick={() => void presetRunsQuery.reload()}>
                  {t(COPY.retry)}
                </Button>
              </Callout>
            ) : null}
            {sortedPresetRuns !== undefined && sortedPresetRuns.length === 0 && !presetRunsQuery.error ? (
              <EmptyState compact title={t(COPY.presetsNoRuns)} />
            ) : null}
            {sortedPresetRuns !== undefined && sortedPresetRuns.length > 0 ? (
              <List label={t(COPY.presetsTabRuns)}>
                {sortedPresetRuns.map((run) => {
                  const execStatus = resolveRunDisplayStatus(run, conversationsById) ?? statusFromRun(run)
                  const descParts: string[] = [run.id]
                  if (run.cwd !== undefined) descParts.push(run.cwd)
                  if (run.error !== undefined && run.error.trim() !== '') descParts.push(firstLineOf(run.error, 80))
                  return (
                    <ListRow
                      key={run.id}
                      data-run-id={run.id}
                      tone={run.status === 'failed' ? 'danger' : 'default'}
                      title={resolveRunDisplayName(run)}
                      meta={
                        run.conversationId !== undefined ? (
                          <Badge tone="neutral">{libRunsConvBadge(run.conversationId, locale)}</Badge>
                        ) : (
                          <Badge tone="neutral">{t(COPY.libRunsStandaloneBadge)}</Badge>
                        )
                      }
                      description={<span className="mono">{descParts.join(' · ')}</span>}
                      trailing={<span className="wf-lib-row-facts tabular-nums">{presetRunRowTrailing(run)}</span>}
                      status={
                        <StatusLight
                          status={executionLightStatus(execStatus)}
                          aria-label={statusLabel(execStatus, locale)}
                        />
                      }
                      onSelect={() => onOpenRun(run)}
                    />
                  )
                })}
              </List>
            ) : null}
          </TabsContent>
        </Tabs>
      )}
    </DetailDrawer>
  )
}
