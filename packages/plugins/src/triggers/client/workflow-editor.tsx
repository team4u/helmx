import { useRef, useState, type ReactNode } from 'react'
import { Button, Callout, Card, Checkbox, ConfirmDialog, EditorActions, EmptyState, Field, HelperText, Input, LoadingState, ModalDialog, SegmentedControl, Select, Stack } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TRIGGERS_COPY as C } from './copy.ts'
import { TRIGGER_NOTIFY_COPY, type TriggerNotify } from './models.ts'
import type { TriggersManagerModel, WorkflowTriggerEditor } from './useTriggersManagerModel.ts'
import { parsePayloadWorkflows, useWorkflowQuery, workflowPresetLabel, type TriggerPreset } from './workflow-data.ts'

type PresetsQuery = ReturnType<typeof useWorkflowQuery<TriggerPreset[]>>
const TRIGGER_ID = /^[A-Za-z0-9_-]{1,64}$/
const NOTIFY_OPTIONS = Object.keys(TRIGGER_NOTIFY_COPY) as TriggerNotify[]

export function WorkflowTriggerEditorDialog({ editor, inline, actions, presets, revision, onClose, onSaved }: {
  editor: WorkflowTriggerEditor
  inline?: boolean
  actions: TriggersManagerModel['actions']
  presets: PresetsQuery
  revision?: number
  onClose: () => void
  onSaved: (creating: boolean) => void
}): ReactNode {
  const t = usePluginTranslator()
  // Compare changes to the version the user opened. A live refresh must never turn a settings edit into a rebind.
  const [original] = useState(editor)
  const job = original.kind === 'cron' ? original.job : undefined
  const webhook = original.kind === 'webhook' ? original.webhook : undefined
  const current = editor.kind === 'cron' ? editor.job : editor.webhook
  const existing = job ?? webhook
  const creating = existing === undefined
  const stale = current?.rev !== existing?.rev || current?.workflowPresetId !== existing?.workflowPresetId
  const isCron = editor.kind === 'cron'
  const boundPresetId = existing?.workflowPresetId
  const [id, setId] = useState(existing?.id ?? '')
  const [description, setDescription] = useState(existing?.description ?? '')
  const [schedule, setSchedule] = useState(job?.schedule ?? '')
  const [timezone, setTimezone] = useState(job?.timezone ?? 'UTC')
  const [catchUp, setCatchUp] = useState(job?.catchUp ?? false)
  const [presetId, setPresetId] = useState(boundPresetId ?? '')
  const [reauthorize, setReauthorize] = useState(false)
  const [notify, setNotify] = useState<TriggerNotify>(existing?.notify ?? 'inherit')
  const [passPayload, setPassPayload] = useState(webhook?.passPayload ?? false)
  const secret = useRef<HTMLInputElement>(null)
  const [hasSecret, setHasSecret] = useState(false)

  const payloadChanged = !isCron && passPayload !== (webhook?.passPayload ?? false)
  const presetChanged = presetId !== boundPresetId
  const authorize = creating || presetChanged || reauthorize || payloadChanged
  const preset = presets.data?.find(item => item.id === presetId)
  const notificationHint = TRIGGER_NOTIFY_COPY[notify === 'inherit' && preset ? preset.notify ?? 'auto' : notify].hint
  const eligiblePreset = preset !== undefined && !preset.confirms && !preset.unavailable && preset.cwd !== undefined
  const needsPayloadCheck = !isCron && passPayload && authorize
  const payload = useWorkflowQuery('list', needsPayloadCheck && eligiblePreset ? {} : undefined, revision, parsePayloadWorkflows)
  const acceptsWebhook = payload.data?.some(workflow => workflow.name === preset?.workflowName && workflow.acceptsWebhook) === true
  const presetOptions = (presets.data ?? []).map(item => ({
    value: item.id, label: workflowPresetLabel(item), disabled: item.confirms || item.unavailable || item.cwd === undefined,
    meta: item.confirms ? t(C.presetRequiresConfirmation)
      : item.unavailable ? t(C.presetUnavailable) : item.cwd === undefined ? t(C.presetNeedsDirectory) : undefined,
  }))
  const catalogReady = !presets.loading && !presets.error && presets.data !== undefined
  const presetMissing = catalogReady && boundPresetId !== undefined && !presets.data?.some(item => item.id === boundPresetId)
  if (boundPresetId && !presetOptions.some(item => item.value === boundPresetId)) {
    presetOptions.unshift({ value: boundPresetId, label: boundPresetId, disabled: true, meta: undefined })
  }

  // Omit the preset ID on settings-only edits so a save cannot silently authorize a new version.
  const patch = {
    ...(authorize ? { workflowPresetId: presetId } : {}),
    ...(presetChanged || notify !== (existing?.notify ?? 'inherit') ? { notify } : {}),
    ...(creating || description !== (existing?.description ?? '') ? { description } : {}),
    ...(isCron ? {
      ...(creating || schedule.trim() !== job?.schedule ? { schedule: schedule.trim() } : {}),
      ...(creating || timezone.trim() !== job?.timezone ? { timezone: timezone.trim() } : {}),
      ...(creating || catchUp !== job?.catchUp ? { catchUp } : {}),
    } : payloadChanged || (presetChanged && passPayload) ? { passPayload } : {}),
  }
  const needsSecret = creating && !isCron
  const ready = !stale && !actions.pending && TRIGGER_ID.test(id.trim()) && Object.keys(patch).length > 0
    && (!isCron || (schedule.trim() !== '' && timezone.trim() !== '')) && (!needsSecret || hasSecret)
    && (!authorize || (catalogReady && eligiblePreset)) && (!needsPayloadCheck || (!payload.loading && !payload.error && acceptsWebhook))
  const action = `${editor.kind}_${creating ? 'create' : 'update'}`
  const submit = () => {
    if (!ready) return
    const value = secret.current?.value
    if (needsSecret && !value) return
    void actions.run(action, { id: id.trim(), ...(existing && { expectedRev: existing.rev }), ...patch, ...(needsSecret ? { secret: value } : {}) }, {
      onSuccess: () => onSaved(creating),
    })
  }
  const [discard, setDiscard] = useState(false)
  const dirty = creating ? !!(id || description || schedule || timezone !== 'UTC' || catchUp || presetId || notify !== 'inherit' || passPayload || hasSecret)
    : Object.keys(patch).length > 0
  const requestClose = () => dirty ? setDiscard(true) : onClose()
  const title = creating ? t(isCron ? C.newCron : C.newWebhook) : existing.id

  return <>
    <ModalDialog
      open size="md" inline={inline} closeWatcher={false} dirty={dirty} closeDisabled={actions.pending} onClose={requestClose}
      title={title} aria-label={title} description={creating ? undefined : t(C.edit)}
      closeLabel={t(C.close)} initialFocus="first-field" onSubmit={submit}
      footer={
        <EditorActions
          onCancel={requestClose} cancelLabel={t(C.cancel)}
          onSave={submit} saveLabel={t(creating ? C.create : authorize ? C.authorizeAndSave : C.save)}
          saveDisabled={!ready} busy={actions.pending} saving={actions.pendingKey === action}
        />
      }
    >
      <Stack gap="md">
        {stale && <Callout tone="warn"><span role="alert">{t(C.editConflict)}</span></Callout>}
        {actions.error && <Callout tone="err"><span role="alert">{actions.error}</span></Callout>}
        <Card variant="subtle">
          <Stack gap="md">
            {creating && (
              <Field label={t(C.idField)} hint={t(C.idHint)} required>
                <Input mono value={id} onChange={e => setId(e.target.value)} maxLength={64} autoComplete="off" spellCheck={false} disabled={actions.pending} />
              </Field>
            )}
            <Field label={t(C.workflowPreset)} hint={t(C.presetConfirmationHint)} required>
              <Select searchable inline={inline} value={presetId} onChange={e => { setPresetId(e.target.value); setReauthorize(false) }} options={presetOptions}
                placeholder={t(C.choosePreset)} disabled={!presets.data || actions.pending} />
            </Field>
            {preset?.cwd && <HelperText><span className="mono">{preset.nodeId} · {preset.cwd}</span></HelperText>}
            {presets.loading && !presets.data && <LoadingState label={t(C.presetsLoading)} />}
            {presets.error && (
              <Callout tone="err">
                <span role="alert">{presets.error}</span>
                <Button size="xs" variant="inline" onClick={presets.retry}>{t(C.retry)}</Button>
              </Callout>
            )}
            {catalogReady && presets.data?.length === 0 && <EmptyState compact title={t(C.presetsEmpty)} />}
            {presetMissing && <Callout tone="warn">{t(C.presetMissing)}</Callout>}
            {!creating && presetId === boundPresetId && (
              <Checkbox label={t(C.reauthorize)} checked={reauthorize} onChange={setReauthorize} disabled={actions.pending || !eligiblePreset || !catalogReady} />
            )}
            <HelperText>{t(authorize ? C.authorizationHint : C.settingsOnlyHint)}</HelperText>
            <Field label={t(C.notifyField)} htmlFor={false} hint={t(notificationHint)}>
              <SegmentedControl<TriggerNotify> aria-label={t(C.notifyField)} value={notify} onValueChange={setNotify} disabled={actions.pending}
                items={NOTIFY_OPTIONS.map(value => ({ value, label: t(TRIGGER_NOTIFY_COPY[value].label) }))} />
            </Field>
            <Field label={t(C.kvDescription)}>
              <Input value={description} onChange={e => setDescription(e.target.value)} maxLength={500} disabled={actions.pending} />
            </Field>
          </Stack>
        </Card>
        <Card variant="subtle">
          {isCron ? (
            <Stack gap="md">
              <Field label={t(C.kvCronExpression)} required>
                <Input mono value={schedule} onChange={e => setSchedule(e.target.value)} placeholder="0 9 * * *" spellCheck={false} disabled={actions.pending} />
              </Field>
              <Field label={t(C.kvTimezone)} required>
                <Input mono value={timezone} onChange={e => setTimezone(e.target.value)} spellCheck={false} disabled={actions.pending} />
              </Field>
              <Checkbox label={t(C.kvCatchUp)} checked={catchUp} onChange={setCatchUp} disabled={actions.pending} />
            </Stack>
          ) : (
            <Stack gap="md">
              {needsSecret && (
                <Field label={t(C.secretField)} required>
                  <Input ref={secret} type="password" autoComplete="new-password" autoCapitalize="none" spellCheck={false} maxLength={512}
                    onChange={e => setHasSecret(e.currentTarget.value.length > 0)} disabled={actions.pending} />
                </Field>
              )}
              <Field htmlFor={false} hint={t(C.passPayloadHint)} error={needsPayloadCheck && !payload.loading && payload.data && !acceptsWebhook ? t(C.payloadNotDeclared) : undefined}>
                <Checkbox label={t(C.passPayload)} checked={passPayload} onChange={setPassPayload} disabled={actions.pending} />
              </Field>
              {payload.error && (
                <Callout tone="err">
                  <span role="alert">{payload.error}</span>
                  <Button size="xs" variant="inline" onClick={payload.retry}>{t(C.retry)}</Button>
                </Callout>
              )}
            </Stack>
          )}
        </Card>
      </Stack>
    </ModalDialog>
    <ConfirmDialog open={discard} inline={inline} danger onOpenChange={setDiscard} onConfirm={onClose}
      title={t(C.discardTitle)} confirmText={t(C.discard)} />
  </>
}
