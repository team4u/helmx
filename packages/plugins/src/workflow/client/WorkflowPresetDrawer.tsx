/**
 * Right DetailDrawer for creating, editing, inspecting, and launching a saved
 * workflow launch preset (`?preset=<id>` or `?preset=__new__`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  Field,
  Input,
  MonoId,
  Select,
  Stack,
  Switch,
  TabCount,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  isImeComposingEvent,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  usePluginAction,
  usePluginContext,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { WorkflowPresetView, WorkflowRunSummary } from '../../contracts-types.js'
import { WorkflowArgsForm, WorkflowTargetFields } from './WorkflowArgsForm.js'
import { WorkflowRunListSection } from './WorkflowRunDetail.js'
import {
  COPY,
  actionFailedNotice,
  presetDeleteConfirmDesc,
  presetDeletedNotice,
  presetSavedNotice,
} from './copy.js'
import {
  PROFILE_DEFAULT_OPTION,
  useConversationsById,
  useWorkflowArgsState,
  useWorkflowRunsQuery,
  useWorkflowRunsSignal,
} from './hooks.js'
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

function buildPresetDraft(
  preset: WorkflowPresetView | undefined,
  initialDraft: PresetDraftSeed | undefined,
  savedWorkflows: ReadonlyArray<SavedWorkflowView>,
) {
  return {
    name: preset?.name ?? initialDraft?.name ?? '',
    description: preset?.description ?? initialDraft?.description ?? '',
    workflowName:
      preset?.workflowName ??
      initialDraft?.workflowName ??
      savedWorkflows.find((w) => w.metadataError === undefined)?.name ??
      '',
    targetNodeId: preset?.nodeId ?? initialDraft?.nodeId ?? 'local',
    targetCwd: preset?.cwd ?? initialDraft?.cwd ?? '',
    targetProfileId: preset?.profileId ?? initialDraft?.profileId ?? PROFILE_DEFAULT_OPTION,
    confirmBeforeRun: preset?.confirmBeforeRun ?? initialDraft?.confirmBeforeRun ?? false,
    pinned: preset?.pinned ?? initialDraft?.pinned ?? false,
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
    onOpenRun,
  } = props
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const isCreate = preset === undefined
  const [drawerTab, setDrawerTab] = useState<PresetDrawerTab>('config')
  const [draft, setDraft] = useState(() => buildPresetDraft(preset, initialDraft, savedWorkflows))
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const { name, description, workflowName, targetNodeId, targetCwd, targetProfileId, confirmBeforeRun, pinned } = draft
  const patchDraft = (patch: Partial<typeof draft>): void => setDraft((prev) => ({ ...prev, ...patch }))

  const selectedWorkflow = useMemo(
    () => savedWorkflows.find((w) => w.name === workflowName),
    [savedWorkflows, workflowName],
  )
  const argsState = useWorkflowArgsState(selectedWorkflow?.inputSchema, preset?.args ?? initialDraft?.args)
  const { conversationsById } = useConversationsById()
  const signal = useWorkflowRunsSignal()

  // Reset local state whenever switching between presets or opening a new create draft.
  const resetIdentity = preset?.id ?? `new:${initialDraft?.workflowName ?? ''}:${initialDraft?.name ?? ''}`
  useEffect(() => {
    const next = buildPresetDraft(preset, initialDraft, savedWorkflows)
    const wf = savedWorkflows.find((w) => w.name === next.workflowName)
    setDrawerTab('config')
    setDraft(next)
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
    patchDraft({ workflowName: nextWorkflowName })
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
    if (isImeComposingEvent(event)) return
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
              patchDraft({ name: e.target.value })
              argsState.setError(undefined)
            }}
          />
        </Field>

        <Field label={t(COPY.presetsFieldDesc)}>
          <Input
            size="md"
            value={description}
            placeholder={t(COPY.presetsFieldDescPlaceholder)}
            onChange={(e) => patchDraft({ description: e.target.value })}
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
          onNodeIdChange={(v) => patchDraft({ targetNodeId: v })}
          profileId={targetProfileId}
          onProfileIdChange={(v) => patchDraft({ targetProfileId: v })}
          cwd={targetCwd}
          onCwdChange={(v) => patchDraft({ targetCwd: v })}
          showUnknownNode
          resetKey={resetIdentity}
          selectSize="md"
          inline={inline}
        />

        <WorkflowArgsForm state={argsState} inline={inline} browseNodeId={targetNodeId || 'local'} />

        <Field htmlFor={false} hint={t(COPY.presetsFieldConfirmHint)}>
          <div className="wf-preset-confirm-row flex-between">
            <span>{t(COPY.presetsFieldConfirm)}</span>
            <Switch
              checked={confirmBeforeRun}
              aria-label={t(COPY.presetsFieldConfirm)}
              onChange={(v) => patchDraft({ confirmBeforeRun: v })}
            />
          </div>
        </Field>

        <Field htmlFor={false} hint={t(COPY.presetsFieldPinnedHint)}>
          <div className="wf-preset-confirm-row">
            <span>{t(COPY.presetsFieldPinned)}</span>
            <Switch
              checked={pinned}
              aria-label={t(COPY.presetsFieldPinned)}
              onChange={(v) => patchDraft({ pinned: v })}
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
            <WorkflowRunListSection
              runs={presetRunsQuery.runs}
              loading={presetRunsQuery.loading}
              error={presetRunsQuery.error}
              onRetry={() => void presetRunsQuery.reload()}
              conversationsById={conversationsById}
              listLabel={t(COPY.presetsTabRuns)}
              emptyState={<EmptyState compact title={t(COPY.presetsNoRuns)} />}
              showSavedName={false}
              onSelectRun={onOpenRun}
            />
          </TabsContent>
        </Tabs>
      )}
    </DetailDrawer>
  )
}
