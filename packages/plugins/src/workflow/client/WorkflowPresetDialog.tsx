/**
 * Dialog for creating, editing, inspecting, and launching a saved workflow launch preset.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge, Button, Callout, ConfirmDialog, ModalDialog, EmptyState, Field, Input, MonoId, Select,
  Stack, Switch, TabCount, Tabs, TabsContent, TabsList, TabsTrigger,
} from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import type { WorkflowDateRule, WorkflowPresetView, WorkflowRunSummary } from '../../contracts-types.js'
import { WorkflowLaunchForm } from './WorkflowArgsForm.js'
import { WorkflowRunListSection } from './WorkflowRunDetail.js'
import { COPY, dateRuleIssueMessage, presetDeleteConfirmDesc, presetDeletedNotice, presetSavedNotice } from './copy.js'
import {
  buildWorkflowDateRules, collectWorkflowDateFields, dateRuleDraftPointers, pruneDateRuleDrafts, toDateRuleDrafts,
  type WorkflowDateRuleDraft,
} from './date-rule-model.js'
import { extractSchemaFormFields } from './models.js'
import { PROFILE_DEFAULT_OPTION, buildTargetPayload, useConversationsById, useT, useWorkflowAction, useWorkflowArgsState, useWorkflowRunsQuery, useWorkflowRunsSignal } from './hooks.js'
import { parseWorkflowPresetSaveResult, type SavedWorkflowView } from './parsers.js'

export interface PresetDraftSeed {
  name?: string; description?: string; workflowName?: string; nodeId?: string; cwd?: string; profileId?: string
  args?: Record<string, unknown>; argsRedacted?: boolean; dateRules?: WorkflowDateRule[]; confirmBeforeRun?: boolean; pinned?: boolean
}
export interface WorkflowPresetDialogProps {
  preset?: WorkflowPresetView; initialDraft?: PresetDraftSeed; savedWorkflows: ReadonlyArray<SavedWorkflowView>; inline?: boolean
  onClose: () => void; onSaved: (preset: WorkflowPresetView) => void; onDeleted: () => void; onOpenRun: (run: WorkflowRunSummary) => void
}

const buildPresetDraft = (preset: WorkflowPresetView | undefined, seed: PresetDraftSeed | undefined, workflows: ReadonlyArray<SavedWorkflowView>) => ({
  name: preset?.name ?? seed?.name ?? '',
  description: preset?.description ?? seed?.description ?? '',
  workflowName: preset?.workflowName ?? seed?.workflowName ?? workflows.find((w) => w.metadataError === undefined)?.name ?? '',
  targetNodeId: preset?.nodeId ?? seed?.nodeId ?? 'local',
  targetCwd: preset?.cwd ?? seed?.cwd ?? '',
  targetProfileId: preset?.profileId ?? seed?.profileId ?? PROFILE_DEFAULT_OPTION,
  confirmBeforeRun: preset?.confirmBeforeRun ?? seed?.confirmBeforeRun ?? false,
  pinned: preset?.pinned ?? seed?.pinned ?? false,
  dateRules: toDateRuleDrafts(preset?.dateRules ?? seed?.dateRules),
})

function SwitchField({ label, hint, checked, onChange, rowClass }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void; rowClass?: string }): ReactNode {
  return (
    <Field htmlFor={false} hint={hint}>
      <div className={rowClass ?? 'wf-preset-confirm-row flex-between'}>
        <span>{label}</span>
        <Switch checked={checked} aria-label={label} onChange={onChange} />
      </div>
    </Field>
  )
}

export function WorkflowPresetDialog({ preset, initialDraft, savedWorkflows, inline, onClose, onSaved, onDeleted, onOpenRun }: WorkflowPresetDialogProps): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), isCreate = preset === undefined
  const [drawerTab, setDrawerTab] = useState<'config' | 'runs'>('config')
  const [draft, setDraft] = useState(() => buildPresetDraft(preset, initialDraft, savedWorkflows))
  const [saveFeedback, setSaveFeedback] = useState<{ id: string; message: string }>()
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const patchDraft = (patch: Partial<typeof draft>) => setDraft((p) => ({ ...p, ...patch }))

  const selectedWorkflow = useMemo(() => savedWorkflows.find((w) => w.name === draft.workflowName), [savedWorkflows, draft.workflowName])
  const argsState = useWorkflowArgsState(selectedWorkflow?.inputSchema, preset?.args ?? initialDraft?.args)
  const { conversationsById } = useConversationsById(), signal = useWorkflowRunsSignal()

  const resetIdentity = preset?.id ?? `new:${initialDraft?.workflowName ?? ''}:${initialDraft?.name ?? ''}`
  useEffect(() => {
    const next = buildPresetDraft(preset, initialDraft, savedWorkflows)
    setDrawerTab('config'); setDraft(next); setDeleteConfirmOpen(false)
    argsState.reset(savedWorkflows.find((w) => w.name === next.workflowName)?.inputSchema, preset?.args ?? initialDraft?.args)
  }, [resetIdentity])

  const saveCtl = useWorkflowAction(() => COPY.save, false), deleteCtl = useWorkflowAction(() => COPY.delete, false)
  const presetRunsQuery = useWorkflowRunsQuery({ presetId: preset?.id, limit: 50, enabled: !isCreate && drawerTab === 'runs', refreshKey: signal?.rev ?? 0 })

  const workflowOptions = useMemo(() => {
    const opts = savedWorkflows.map((wf) => ({ value: wf.name, label: wf.metadataError ? `${wf.name} [${t(COPY.libMetadataBadge)}]` : wf.name }))
    if (draft.workflowName && !opts.some((o) => o.value === draft.workflowName)) {
      opts.unshift({ value: draft.workflowName, label: locale === 'zh-CN' ? `${draft.workflowName} [已删除]` : `${draft.workflowName} [missing]` })
    }
    return opts
  }, [savedWorkflows, draft.workflowName, locale])

  const governedDateFields = useMemo(() => dateRuleDraftPointers(draft.dateRules), [draft.dateRules])
  const dateFields = useMemo(() => collectWorkflowDateFields(argsState.fields), [argsState.fields])

  const handleSave = useCallback(() => {
    setSaveFeedback(undefined)
    const trimmedName = draft.name.trim()
    if (!trimmedName) return argsState.setError(t(COPY.presetsNameRequired))
    if (!draft.workflowName.trim()) return argsState.setError(t(COPY.presetsWorkflowRequired))
    const built = buildWorkflowDateRules(draft.dateRules, dateFields)
    if (!built.ok) return argsState.setError(dateRuleIssueMessage(built.reason, built.index + 1, locale))
    const resolved = argsState.resolveArgs({ objectOnly: true, omitPaths: [...governedDateFields] })
    if (!resolved.ok) return
    const desc = draft.description.trim()
    void saveCtl.run('preset_save', {
      name: trimmedName, workflowName: draft.workflowName.trim(), confirmBeforeRun: draft.confirmBeforeRun, pinned: draft.pinned,
      ...(preset ? { id: preset.id, overwrite: true } : {}), ...(desc ? { description: desc } : {}),
      ...buildTargetPayload({ nodeId: draft.targetNodeId, cwd: draft.targetCwd, profileId: draft.targetProfileId, args: resolved.args }),
      ...(built.rules.length > 0 ? { dateRules: built.rules } : {}),
    }, {
      onSuccess: (raw) => {
        const parsed = parseWorkflowPresetSaveResult(raw)
        if (!parsed) return argsState.setError(t(COPY.presetsSaveInvalid))
        setSaveFeedback({ id: parsed.preset.id, message: presetSavedNotice(parsed.preset.name, parsed.created, locale) })
        onSaved(parsed.preset)
      },
      onError: argsState.applyServerError,
    })
  }, [draft, argsState, preset, saveCtl, locale, onSaved, governedDateFields, dateFields])

  const unhealthy = preset !== undefined && preset.health.status !== 'ok'
  const renderConfigForm = () => (
    <div>
      {unhealthy && preset.health.message ? <Callout tone="warn">{preset.health.message}</Callout> : null}
      <Stack gap="md">
        <Field label={t(COPY.presetsFieldName)} required>
          <Input size="md" value={draft.name} placeholder={t(COPY.presetsFieldNamePlaceholder)} onChange={(e) => { patchDraft({ name: e.target.value }); argsState.setError(undefined) }} />
        </Field>
        <Field label={t(COPY.presetsFieldDesc)}>
          <Input size="md" value={draft.description} placeholder={t(COPY.presetsFieldDescPlaceholder)} onChange={(e) => patchDraft({ description: e.target.value })} />
        </Field>
        <Field label={t(COPY.presetsFieldWorkflow)} required>
          <Select
            size="md" inline={inline} searchable={workflowOptions.length >= 5} value={draft.workflowName} options={workflowOptions}
            placeholder={t(COPY.presetsFieldWorkflowPlaceholder)}
            onChange={(e) => {
              const nextSchema = savedWorkflows.find((w) => w.name === e.target.value)?.inputSchema
              patchDraft({ workflowName: e.target.value, dateRules: pruneDateRuleDrafts(draft.dateRules, collectWorkflowDateFields(extractSchemaFormFields(nextSchema).fields)) })
              argsState.reset(nextSchema, undefined)
            }}
          />
        </Field>
        <WorkflowLaunchForm
          nodeId={draft.targetNodeId} onNodeIdChange={(targetNodeId) => patchDraft({ targetNodeId })}
          profileId={draft.targetProfileId} onProfileIdChange={(targetProfileId) => patchDraft({ targetProfileId })}
          cwd={draft.targetCwd} onCwdChange={(targetCwd) => patchDraft({ targetCwd })}
          showUnknownNode resetKey={resetIdentity} selectSize="md" inline={inline} argsState={argsState}
          dateRules={draft.dateRules} onDateRulesChange={(dateRules: WorkflowDateRuleDraft[]) => patchDraft({ dateRules })}
        />
        <SwitchField label={t(COPY.presetsFieldConfirm)} hint={t(COPY.presetsFieldConfirmHint)} checked={draft.confirmBeforeRun} onChange={(confirmBeforeRun) => patchDraft({ confirmBeforeRun })} />
        <SwitchField label={t(COPY.presetsFieldPinned)} hint={t(COPY.presetsFieldPinnedHint)} checked={draft.pinned} onChange={(pinned) => patchDraft({ pinned })} rowClass="wf-preset-confirm-row" />
      </Stack>
    </div>
  )

  return (
    <>
      <ModalDialog size="lg" fullscreenOnMobile
        open inline={inline} closeWatcher={false} initialFocus="first-field" onClose={onClose} className="wf-lib-dialog"
        onSubmit={drawerTab === 'config' && !saveCtl.pending && !deleteCtl.pending ? handleSave : undefined}
        title={isCreate ? t(COPY.presetsNewTitle) : preset.name}
        titleExtra={!isCreate ? (
          <>
            {preset.pinned ? <Badge tone="accent">{t(COPY.presetsBadgePinned)}</Badge> : null}
            {unhealthy ? <Badge tone="warn">{t(COPY.presetsBadgeUnhealthy)}</Badge> : preset.confirmBeforeRun ? <Badge tone="neutral">{t(COPY.presetsBadgeConfirm)}</Badge> : null}
          </>
        ) : undefined}
        meta={!isCreate ? <MonoId value={preset.id} /> : undefined}
        closeLabel={t(COPY.close)}
        footer={
          <>
            {!isCreate ? <Button variant="danger" size="sm" icon="trash-2" pending={deleteCtl.pending} disabled={saveCtl.pending} onClick={() => setDeleteConfirmOpen(true)}>{t(COPY.delete)}</Button> : null}
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={saveCtl.pending || deleteCtl.pending} onClick={onClose}>{t(COPY.cancel)}</Button>
            <Button variant="primary" size="sm" icon="check" pending={saveCtl.pending} disabled={deleteCtl.pending} onClick={handleSave}>{saveCtl.pending ? t(COPY.saving) : t(COPY.save)}</Button>
          </>
        }
      >
        {initialDraft?.argsRedacted && <Callout tone="warn"><span role="status">{t(COPY.runArgsRedactedNotice)}</span></Callout>}
        {saveFeedback && (isCreate || saveFeedback.id === preset?.id) && <Callout tone="ok"><span role="status">{saveFeedback.message}</span></Callout>}
        {deleteCtl.error ? <Callout tone="err">{deleteCtl.error}</Callout> : null}
        {isCreate ? renderConfigForm() : (
          <Tabs variant="underline" size="sm" value={drawerTab} onValueChange={(next) => setDrawerTab(next === 'runs' ? 'runs' : 'config')}>
            <TabsList>
              <TabsTrigger value="config">{t(COPY.presetsTabConfig)}</TabsTrigger>
              <TabsTrigger value="runs"><span>{t(COPY.libTabRuns)}</span>{presetRunsQuery.runs !== undefined ? <TabCount>{presetRunsQuery.runs.length}</TabCount> : null}</TabsTrigger>
            </TabsList>
            <TabsContent value="config" className="wf-lib-tab-panel flex-col gap-3">{renderConfigForm()}</TabsContent>
            <TabsContent value="runs" className="wf-lib-tab-panel flex-col gap-3">
              <WorkflowRunListSection runs={presetRunsQuery.runs} loading={presetRunsQuery.loading} error={presetRunsQuery.error} onRetry={() => void presetRunsQuery.reload()} conversationsById={conversationsById} listLabel={t(COPY.libTabRuns)} emptyState={<EmptyState compact title={t(COPY.presetsNoRuns)} />} showSavedName={false} onSelectRun={onOpenRun} />
            </TabsContent>
          </Tabs>
        )}
      </ModalDialog>
      {!isCreate ? (
        <ConfirmDialog
          open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen} inline={inline} danger pending={deleteCtl.pending}
          title={t(COPY.presetsDeleteTitle)} description={presetDeleteConfirmDesc(preset.name, locale)}
          confirmText={deleteCtl.pending ? t(COPY.deleting) : t(COPY.presetsDeleteConfirmBtn)} cancelText={t(COPY.cancel)}
          onConfirm={() => void deleteCtl.run('preset_delete', { id: preset.id }, { onSuccess: () => { ctx.notify(presetDeletedNotice(preset.name, locale), 'success'); setDeleteConfirmOpen(false); onDeleted() } })}
        />
      ) : undefined}
    </>
  )
}
