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
  LoadingState,
  MonoId,
  Select,
  Stack,
  Switch,
  TabCount,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { WorkflowPresetView, WorkflowRunSummary } from '../../contracts-types.js'
import { WorkflowArgsForm, WorkflowTargetFields } from './WorkflowArgsForm.js'
import { WorkflowRunListRow } from './WorkflowRunDetail.js'
import {
  COPY,
  actionFailedNotice,
  presetDeleteConfirmDesc,
  presetDeletedNotice,
  presetSavedNotice,
} from './copy.js'
import {
  PROFILE_DEFAULT_OPTION,
  useWorkflowArgsState,
  useWorkflowRunsQuery,
  useWorkflowRunsSignal,
  useWorkflowTargetOptions,
} from './hooks.js'
import { resolveRunDisplayStatus, sortWorkflowRunsForDisplay } from './models.js'
import { parseWorkflowPresetSaveResult, type SavedWorkflowView } from './parsers.js'

export interface PresetDraftSeed {
  name?: string
  description?: string
  workflowName?: string
  nodeId?: string
  cwd?: string
  profileId?: string
  args?: Record<string, unknown>
  confirmBeforeRun?: boolean
  pinned?: boolean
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
  onOpenRun: (run: WorkflowRunSummary) => void
}

type PresetDrawerTab = 'config' | 'runs'

function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  )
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
  const [pinned, setPinned] = useState(preset?.pinned ?? initialDraft?.pinned ?? false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)

  const selectedWorkflow = useMemo(
    () => savedWorkflows.find((w) => w.name === workflowName),
    [savedWorkflows, workflowName],
  )
  const argsState = useWorkflowArgsState(selectedWorkflow?.inputSchema, preset?.args ?? initialDraft?.args)
  const { nodeOptions, profileOptions, nodesLoading } = useWorkflowTargetOptions(targetNodeId)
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
    setDrawerTab('config')
    setName(preset?.name ?? initialDraft?.name ?? '')
    setDescription(preset?.description ?? initialDraft?.description ?? '')
    setWorkflowName(nextWorkflowName)
    setTargetNodeId(preset?.nodeId ?? initialDraft?.nodeId ?? 'local')
    setTargetCwd(preset?.cwd ?? initialDraft?.cwd ?? '')
    setTargetProfileId(preset?.profileId ?? initialDraft?.profileId ?? PROFILE_DEFAULT_OPTION)
    setConfirmBeforeRun(preset?.confirmBeforeRun ?? initialDraft?.confirmBeforeRun ?? false)
    setPinned(preset?.pinned ?? initialDraft?.pinned ?? false)
    argsState.reset(wf?.inputSchema, preset?.args ?? initialDraft?.args)
    setDeleteConfirmOpen(false)
  }, [resetIdentity])

  const saveCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.save), err instanceof Error ? err.message : String(err), locale),
  })
  const deleteCtl = usePluginAction({
    notifyError: true,
    formatError: (err) => actionFailedNotice(t(COPY.delete), err instanceof Error ? err.message : String(err), locale),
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

  const handleWorkflowChange = (nextWorkflowName: string): void => {
    setWorkflowName(nextWorkflowName)
    const wf = savedWorkflows.find((w) => w.name === nextWorkflowName)
    argsState.reset(wf?.inputSchema, undefined)
  }

  const handleSave = useCallback((): void => {
    const trimmedName = name.trim()
    if (trimmedName === '') {
      argsState.setError(t(COPY.presetsNameRequired))
      return
    }
    if (workflowName.trim() === '') {
      argsState.setError(t(COPY.presetsWorkflowRequired))
      return
    }
    const resolved = argsState.resolveArgs({ objectOnly: true })
    if (!resolved.ok) return

    const trimmedDesc = description.trim()
    const trimmedCwd = targetCwd.trim()
    const payload: Record<string, unknown> = {
      name: trimmedName,
      workflowName: workflowName.trim(),
      confirmBeforeRun,
      pinned,
      ...(preset !== undefined ? { id: preset.id, overwrite: true } : {}),
      ...(trimmedDesc !== '' ? { description: trimmedDesc } : {}),
      ...(targetNodeId !== '' && targetNodeId !== 'local' ? { nodeId: targetNodeId } : {}),
      ...(trimmedCwd !== '' ? { cwd: trimmedCwd } : {}),
      ...(targetProfileId !== '' && targetProfileId !== PROFILE_DEFAULT_OPTION ? { profileId: targetProfileId } : {}),
      ...(resolved.args !== undefined ? { args: resolved.args } : {}),
    }

    void saveCtl.run('preset_save', payload, {
      onSuccess: (raw) => {
        const parsed = parseWorkflowPresetSaveResult(raw)
        if (parsed === undefined) {
          argsState.setError(t(COPY.presetsSaveInvalid))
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
    pinned,
    argsState,
    preset,
    saveCtl,
    ctx,
    locale,
    onSaved,
  ])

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
    if (isImeComposing(event)) return
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === 'Enter' &&
      drawerTab === 'config'
    ) {
      event.preventDefault()
      handleSave()
    }
  }

  const unhealthy = preset !== undefined && preset.health.status !== 'ok'

  const renderConfigForm = (): ReactNode => (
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
              argsState.setError(undefined)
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

        <WorkflowTargetFields
          nodeId={targetNodeId}
          onNodeIdChange={setTargetNodeId}
          nodeOptions={nodeOptions}
          nodesLoading={nodesLoading}
          profileId={targetProfileId}
          onProfileIdChange={setTargetProfileId}
          profileOptions={profileOptions}
          cwd={targetCwd}
          onCwdChange={setTargetCwd}
          resetKey={resetIdentity}
          selectSize="md"
          inline={inline}
        />

        <WorkflowArgsForm
          fields={argsState.fields}
          mode={argsState.mode}
          onModeChange={argsState.onModeChange}
          jsonDraft={argsState.jsonDraft}
          onJsonDraftChange={argsState.onJsonDraftChange}
          formValues={argsState.formValues}
          onFieldChange={argsState.onFieldChange}
          fieldErrors={argsState.fieldErrors}
          error={argsState.error}
          inline={inline}
          browseNodeId={targetNodeId || 'local'}
          onNotice={(message, tone) => ctx.notify(message, tone)}
        />

        <Field htmlFor={false} hint={t(COPY.presetsFieldConfirmHint)}>
          <div className="wf-preset-confirm-row flex-between">
            <span>{t(COPY.presetsFieldConfirm)}</span>
            <Switch
              checked={confirmBeforeRun}
              aria-label={t(COPY.presetsFieldConfirm)}
              onChange={setConfirmBeforeRun}
            />
          </div>
        </Field>

        <Field htmlFor={false} hint={t(COPY.presetsFieldPinnedHint)}>
          <div className="wf-preset-confirm-row">
            <span>{t(COPY.presetsFieldPinned)}</span>
            <Switch
              checked={pinned}
              aria-label={t(COPY.presetsFieldPinned)}
              onChange={setPinned}
            />
          </div>
        </Field>
      </Stack>

      {saveCtl.error ? <Callout tone="err">{saveCtl.error}</Callout> : null}
      {deleteCtl.error ? <Callout tone="err">{deleteCtl.error}</Callout> : null}
    </div>
  )

  return (
    <DetailDrawer
      open
      inline={inline}
      initialFocus="first-field"
      onClose={onClose}
      className="wf-lib-drawer"
      title={isCreate ? t(COPY.presetsNewTitle) : preset.name}
      titleExtra={
        !isCreate ? (
          <>
            {preset.pinned ? <Badge tone="accent">{t(COPY.presetsBadgePinned)}</Badge> : null}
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
              disabled={saveCtl.pending}
              onClick={() => setDeleteConfirmOpen(true)}
            >
              {t(COPY.delete)}
            </Button>
          ) : null}
          <div className="flex-1" />
          <Button variant="ghost" size="sm" disabled={saveCtl.pending || deleteCtl.pending} onClick={onClose}>
            {t(COPY.cancel)}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="check"
            pending={saveCtl.pending}
            disabled={deleteCtl.pending}
            onClick={handleSave}
          >
            {saveCtl.pending ? t(COPY.saving) : t(COPY.save)}
          </Button>
        </>
      }
    >
      {isCreate ? (
        renderConfigForm()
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

          <TabsContent value="config" className="wf-lib-tab-panel flex-col gap-3">
            {renderConfigForm()}
          </TabsContent>

          <TabsContent value="runs" className="wf-lib-tab-panel flex-col gap-3">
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
                {sortedPresetRuns.map((run) => (
                  <WorkflowRunListRow
                    key={run.id}
                    run={run}
                    effectiveStatus={resolveRunDisplayStatus(run, conversationsById)}
                    locale={locale}
                    showSavedName={false}
                    onSelect={onOpenRun}
                  />
                ))}
              </List>
            ) : null}
          </TabsContent>
        </Tabs>
      )}
    </DetailDrawer>
  )
}
