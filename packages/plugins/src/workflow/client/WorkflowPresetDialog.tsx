/**
 * Dialog for creating, editing, inspecting, and launching a saved workflow launch preset.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, useState, type ReactNode } from 'react'
import {
  Badge, Callout, Card, ConfirmDialog, EditorActions, ModalDialog, EmptyState, Field, Input, MonoId, Select,
  Stack, Switch, TabCount, Tabs, TabsContent, TabsList, TabsTrigger,
} from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import type { WorkflowDateRule, WorkflowNotifyPolicy, WorkflowPresetView, WorkflowRunSummary } from '../../contracts-types.js'
import { WorkflowLaunchForm } from './WorkflowArgsForm.js'
import { WorkflowRunListSection } from './WorkflowRunDetail.js'
import { COPY, presetDeleteConfirmDesc, presetDeletedNotice, presetSavedNotice } from './copy.js'
import {
  collectWorkflowDateFields, pruneDateRuleDrafts, toDateRuleDrafts,
  type WorkflowDateRuleDraft,
} from './date-rule-model.js'
import { extractSchemaFormFields } from './models.js'
import { PROFILE_DEFAULT_OPTION, resolveLaunchPayload, useT, useWorkflowAction, useWorkflowArgsState } from './hooks.js'
import { useWorkflowHistoryQuery } from './pagination.js'
import { parseWorkflowPresetSaveResult, type SavedWorkflowView } from './parsers.js'

export interface PresetDraftSeed {
  name?: string; description?: string; workflowName?: string; nodeId?: string; cwd?: string; profileId?: string
  args?: Record<string, unknown>; argsRedacted?: boolean; dateRules?: WorkflowDateRule[]; confirmBeforeRun?: boolean; pinned?: boolean; notify?: WorkflowNotifyPolicy
}
export interface WorkflowPresetDialogProps {
  preset?: WorkflowPresetView; missing?: boolean; initialDraft?: PresetDraftSeed; savedWorkflows: ReadonlyArray<SavedWorkflowView>; inline?: boolean
  onClose: () => void; onSaved: (preset: WorkflowPresetView) => void; onDeleted: () => void; onOpenRun: (run: WorkflowRunSummary) => void
}

const buildPresetDraft = (preset: WorkflowPresetView | undefined, seed: PresetDraftSeed | undefined, workflows: ReadonlyArray<SavedWorkflowView>) => ({
  name: preset?.name ?? seed?.name ?? '',
  description: preset?.description ?? seed?.description ?? '',
  workflowName: preset?.workflowName ?? seed?.workflowName ?? workflows.find((w) => w.metadataError === undefined)?.name ?? '',
  nodeId: preset?.nodeId ?? seed?.nodeId ?? 'local',
  cwd: preset?.cwd ?? seed?.cwd ?? '',
  profileId: preset?.profileId ?? seed?.profileId ?? PROFILE_DEFAULT_OPTION,
  confirmBeforeRun: preset?.confirmBeforeRun ?? seed?.confirmBeforeRun ?? false,
  pinned: preset?.pinned ?? seed?.pinned ?? false,
  notify: preset ? preset.notify : seed?.notify,
  dateRules: toDateRuleDrafts(preset?.dateRules ?? seed?.dateRules),
})

function SwitchField({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }): ReactNode {
  return (
    <Field htmlFor={false} hint={hint}>
      <Switch checked={checked} label={label} onChange={onChange} />
    </Field>
  )
}

export function WorkflowPresetDialog(props: WorkflowPresetDialogProps): ReactNode {
  const { locale } = useT()
  const [feedback, setFeedback] = useState<{ id: string; message: string }>()
  return <PresetForm key={props.preset ? `edit:${props.preset.id}` : 'new'} {...props}
    feedback={feedback?.id === props.preset?.id ? feedback?.message : undefined}
    report={(saved, created) => setFeedback({ id: saved.id, message: presetSavedNotice(saved.name, created, locale) })} />
}

function PresetForm({ preset, missing, initialDraft, savedWorkflows, inline, onClose, onSaved, onDeleted, onOpenRun, feedback, report }: WorkflowPresetDialogProps & {
  feedback?: string; report: (saved: WorkflowPresetView, created: boolean) => void
}): ReactNode {
  const ctx = usePluginContext(), { locale, t } = useT(), isCreate = preset === undefined
  const [drawerTab, setDrawerTab] = useState<'config' | 'runs'>('config')
  const [draft, setDraft] = useState(() => buildPresetDraft(preset, initialDraft, savedWorkflows))
  const [discard, setDiscard] = useState<'close' | WorkflowRunSummary>()
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const patchDraft = (patch: Partial<typeof draft>) => setDraft((p) => ({ ...p, ...patch }))

  const selectedWorkflow = useMemo(() => savedWorkflows.find((w) => w.name === draft.workflowName), [savedWorkflows, draft.workflowName])
  const argsState = useWorkflowArgsState(selectedWorkflow?.inputSchema, preset?.args ?? initialDraft?.args)

  const resetIdentity = preset?.id ?? `new:${initialDraft?.workflowName ?? ''}:${initialDraft?.name ?? ''}`
  const [baseline, setBaseline] = useState({ draft, preset, values: argsState.formValues, json: argsState.jsonDraft })
  const stale = missing || preset?.updatedAt !== baseline.preset?.updatedAt
  const argsChanged = argsState.mode === 'json' ? argsState.jsonDraft !== baseline.json
    : JSON.stringify(argsState.formValues) !== JSON.stringify(baseline.values)
  const inputsChanged = draft.workflowName !== baseline.draft.workflowName || (argsState.edited && argsChanged)
    || JSON.stringify(draft.dateRules) !== JSON.stringify(baseline.draft.dateRules)
  const dirty = inputsChanged || JSON.stringify(draft) !== JSON.stringify(baseline.draft)
  const requestClose = () => dirty ? setDiscard('close') : onClose()

  const saveCtl = useWorkflowAction(() => COPY.save, false), deleteCtl = useWorkflowAction(() => COPY.delete, false)
  const presetRunsQuery = useWorkflowHistoryQuery({ presetId: preset?.id, enabled: !isCreate && drawerTab === 'runs' })

  const workflowOptions = useMemo(() => {
    const opts = savedWorkflows.map((wf) => ({ value: wf.name, label: wf.metadataError ? `${wf.name} [${t(COPY.libMetadataBadge)}]` : wf.name }))
    if (draft.workflowName && !opts.some((o) => o.value === draft.workflowName)) {
      opts.unshift({ value: draft.workflowName, label: locale === 'zh-CN' ? `${draft.workflowName} [已删除]` : `${draft.workflowName} [missing]` })
    }
    return opts
  }, [savedWorkflows, draft.workflowName, locale])

  const busy = saveCtl.pending || deleteCtl.pending
  const canSave = !busy && !stale && drawerTab === 'config' && (isCreate || dirty)
  const handleSave = () => {
    if (!canSave) return
    const trimmedName = draft.name.trim()
    if (!trimmedName) return argsState.setError(t(COPY.presetsNameRequired))
    if (!draft.workflowName.trim()) return argsState.setError(t(COPY.presetsWorkflowRequired))
    // Settings-only edits must not reorder arguments or pin defaults in the approved preset.
    const payload = resolveLaunchPayload(draft, { ...argsState, edited: inputsChanged }, draft.dateRules, locale, true, inputsChanged ? undefined : baseline.preset)
    if (!payload) return
    const desc = draft.description.trim()
    void saveCtl.run('preset_save', {
      name: trimmedName, workflowName: draft.workflowName.trim(), confirmBeforeRun: draft.confirmBeforeRun, pinned: draft.pinned,
      ...(preset ? { id: preset.id, overwrite: true } : {}), ...(desc ? { description: desc } : {}),
      ...payload,
    }, {
      onSuccess: (raw) => {
        const parsed = parseWorkflowPresetSaveResult(raw)
        if (!parsed) return argsState.setError(t(COPY.presetsSaveInvalid))
        setBaseline({ draft, preset: parsed.preset, values: argsState.formValues, json: argsState.jsonDraft })
        report(parsed.preset, parsed.created)
        onSaved(parsed.preset)
      },
      onError: argsState.applyServerError,
    })
  }

  const unhealthy = preset !== undefined && preset.health.status !== 'ok'
  const renderConfigForm = () => (
    <Stack gap="md" inert={busy}>
      {unhealthy && preset.health.message ? <Callout tone="warn">{preset.health.message}</Callout> : null}
      <Card variant="subtle">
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
                argsState.reset(nextSchema, e.target.value === baseline.draft.workflowName ? baseline.preset?.args ?? initialDraft?.args : undefined)
              }}
            />
          </Field>
        </Stack>
      </Card>
      <Card variant="subtle">
        <Stack gap="md">
          <WorkflowLaunchForm
            nodeId={draft.nodeId} onNodeIdChange={(nodeId) => patchDraft({ nodeId })}
            profileId={draft.profileId} onProfileIdChange={(profileId) => patchDraft({ profileId })}
            cwd={draft.cwd} onCwdChange={(cwd) => patchDraft({ cwd })}
            notify={draft.notify} allowDefaultNotify onNotifyChange={(notify) => patchDraft({ notify })}
            showUnknownNode resetKey={resetIdentity} selectSize="md" inline={inline} argsState={argsState}
            dateRules={draft.dateRules} onDateRulesChange={(dateRules: WorkflowDateRuleDraft[]) => patchDraft({ dateRules })}
          />
        </Stack>
      </Card>
      <Card variant="subtle">
        <Stack gap="md">
          <SwitchField label={t(COPY.presetsFieldConfirm)} hint={t(COPY.presetsFieldConfirmHint)} checked={draft.confirmBeforeRun} onChange={(confirmBeforeRun) => patchDraft({ confirmBeforeRun })} />
          <SwitchField label={t(COPY.presetsFieldPinned)} hint={t(COPY.presetsFieldPinnedHint)} checked={draft.pinned} onChange={(pinned) => patchDraft({ pinned })} />
        </Stack>
      </Card>
    </Stack>
  )

  return (
    <>
      <ModalDialog size="lg"
        open inline={inline} closeWatcher={false} initialFocus="first-field" onClose={requestClose} dirty={dirty} closeDisabled={busy} className="wf-lib-dialog"
        onSubmit={canSave ? handleSave : undefined}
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
          <EditorActions
            remove={isCreate || stale ? undefined : { label: t(COPY.delete), onClick: () => setDeleteConfirmOpen(true), pending: deleteCtl.pending }}
            busy={busy} saveDisabled={!canSave} onCancel={requestClose} cancelLabel={t(COPY.cancel)}
            onSave={handleSave} saveLabel={t(saveCtl.pending ? COPY.saving : COPY.save)} saving={saveCtl.pending}
          />
        }
      >
        {initialDraft?.argsRedacted && <Callout tone="warn"><span role="status">{t(COPY.runArgsRedactedNotice)}</span></Callout>}
        {stale && <Callout tone="warn"><span role="alert">{t(COPY.presetConflict)}</span></Callout>}
        {feedback && !dirty && !stale && <Callout tone="ok"><span role="status">{feedback}</span></Callout>}
        {deleteCtl.error ? <Callout tone="err">{deleteCtl.error}</Callout> : null}
        {isCreate ? renderConfigForm() : (
          <Tabs variant="underline" size="sm" value={drawerTab} onValueChange={(next) => setDrawerTab(next === 'runs' ? 'runs' : 'config')}>
            <TabsList>
              <TabsTrigger value="config">{t(COPY.presetsTabConfig)}</TabsTrigger>
              <TabsTrigger value="runs"><span>{t(COPY.libTabRuns)}</span>{presetRunsQuery.total !== undefined ? <TabCount>{presetRunsQuery.total}</TabCount> : null}</TabsTrigger>
            </TabsList>
            <TabsContent value="config" className="wf-lib-tab-panel flex-col gap-3">{renderConfigForm()}</TabsContent>
            <TabsContent value="runs" className="wf-lib-tab-panel flex-col gap-3">
              <WorkflowRunListSection page={presetRunsQuery} listLabel={t(COPY.libTabRuns)} emptyState={<EmptyState compact title={t(COPY.presetsNoRuns)} />} showSavedName={false} onSelectRun={run => { if (!busy) { if (dirty) setDiscard(run); else onOpenRun(run) } }} />
            </TabsContent>
          </Tabs>
        )}
      </ModalDialog>
      <ConfirmDialog open={!!discard} onOpenChange={open => { if (!open) setDiscard(undefined) }} inline={inline} danger
        title={t(COPY.discardTitle)} confirmText={t(COPY.discard)} onConfirm={() => discard && discard !== 'close' ? onOpenRun(discard) : onClose()} />
      {!isCreate && !stale ? (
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
