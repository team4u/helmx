/**
 * Create / edit drawer for a single port-forward rule (`PortForwardRuleDialog`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type ChangeEvent, type ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Card, ConfirmDialog, EditorActions, ModalDialog, Field, Input, KvGrid, MonoId, Select, Stack, StatusLight, Switch,
  type BadgeTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  buildNodeSelectOptions, isLoopbackHostInput,
  type PortForwardDraftForm, type PortForwardRule, type SynthesizedPortForwardRow,
} from './models.ts'
import { PF_COPY as C, pfStatusLabel } from './copy.ts'

export interface PortForwardRuleDialogProps {
  open: boolean
  inline?: boolean
  creating: boolean
  editingRule: PortForwardRule | undefined
  editingRow: SynthesizedPortForwardRow | undefined
  draft: PortForwardDraftForm
  onDraftChange: (patch: Partial<PortForwardDraftForm>) => void
  formError: string | null
  actionError: string | undefined
  allowPublicBind: boolean
  nodes: HostNodesSlice | undefined
  dirty?: boolean
  stale?: boolean
  canSave: boolean
  busy: boolean
  saving: boolean
  onRequestDelete: () => void
  onClose: () => void
  onSubmit: () => void
}

const STATUS_BADGE_TONE: Record<SynthesizedPortForwardRow['statusKind'], BadgeTone> = {
  error: 'err', waiting_node: 'warn', active_traffic: 'ok', listening: 'ok', stopped: 'neutral',
}

export function PortForwardRuleDialog({
  open, inline, creating, editingRule, editingRow, draft, onDraftChange, formError, actionError,
  allowPublicBind, nodes, dirty, stale, canSave, busy, saving, onRequestDelete, onClose, onSubmit,
}: PortForwardRuleDialogProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [discard, setDiscard] = useState(false)
  const requestClose = () => dirty ? setDiscard(true) : onClose()
  const nodeOptions = buildNodeSelectOptions(nodes, draft.nodeId, locale)
  const bindText = (key: Exclude<keyof PortForwardDraftForm, 'enabled'>) => (e: ChangeEvent<HTMLInputElement>) =>
    onDraftChange({ [key]: e.target.value })

  return <>
    <ModalDialog size="lg"
      open={open} dirty={dirty} closeDisabled={busy}
      onClose={requestClose}
      inline={inline}
      closeWatcher={false}
      onSubmit={canSave && (creating || editingRule) ? onSubmit : undefined}
      initialFocus={creating || editingRule ? 'first-field' : 'container'}
      title={creating ? t(C.drawerCreateTitle) : editingRule ? editingRule.name || t(C.drawerEditTitle) : t(C.drawerNotFoundTitle)}
      titleExtra={!creating && editingRow ? <Badge tone={STATUS_BADGE_TONE[editingRow.statusKind]}>{pfStatusLabel(editingRow.statusKind, locale)}</Badge> : undefined}
      meta={!creating && editingRule ? <MonoId value={editingRule.id} /> : undefined}
      footer={
        creating || editingRule ? (
          <EditorActions
            remove={editingRule && !stale ? { label: t(C.delete), onClick: onRequestDelete } : undefined}
            onCancel={requestClose} cancelLabel={t(C.cancel)}
            onSave={onSubmit} saveLabel={t(creating ? C.create : C.save)} saveDisabled={!canSave} busy={busy} saving={saving}
          />
        ) : (
          <Button variant="ghost" size="sm" onClick={onClose}>{t(C.cancel)}</Button>
        )
      }
    >
      {!creating && !editingRule ? (
        <Callout tone="warn">{t(C.drawerNotFoundBody)}</Callout>
      ) : (
        <Stack gap="md" inert={busy}>
          {stale && <Callout tone="warn"><span role="alert">{t(C.editConflict)}</span></Callout>}
          {(formError !== null || actionError !== undefined) && (
            <Callout tone="err"><span>{formError ?? actionError}</span></Callout>
          )}

          {!creating && editingRow && (
            <Card variant="subtle">
              <KvGrid
                items={[
                  {
                    key: t(C.kvStatus),
                    value: (
                      <span className="flex-row">
                        <StatusLight tone={editingRow.displayTone} label={pfStatusLabel(editingRow.statusKind, locale)} />
                        <span>{pfStatusLabel(editingRow.statusKind, locale)}</span>
                      </span>
                    ),
                  },
                  { key: t(C.kvConnections), value: `${editingRow.activeConnections} / ${editingRow.totalConnections}` },
                  ...(editingRow.lastError ? [{ key: t(C.kvLastError), value: <span className="pf-error-text">{editingRow.lastError}</span> }] : []),
                ]}
              />
            </Card>
          )}

          <Card variant="subtle">
            <Stack gap="md">
              <Field label={t(C.fieldName)}>
                <Input value={draft.name} placeholder={t(C.fieldNamePlaceholder)} onChange={bindText('name')} />
              </Field>

              <Field htmlFor={false}>
                <Switch checked={draft.enabled} label={t(C.fieldEnabled)} onChange={(checked) => onDraftChange({ enabled: checked })} />
              </Field>

              <div className="pf-form-pair">
                <Field label={t(C.fieldListenHost)} hint={t(C.fieldListenHostHint)}>
                  <Input mono value={draft.listenHost} placeholder="127.0.0.1" onChange={bindText('listenHost')} />
                </Field>
                <Field label={t(C.fieldListenPort)} required>
                  <Input mono inputMode="numeric" value={draft.listenPort} placeholder="8080" onChange={bindText('listenPort')} />
                </Field>
              </div>

              {!isLoopbackHostInput(draft.listenHost) && (
                <Callout tone="warn" title={t(C.publicBindWarnTitle)}>
                  <Stack gap="xs">
                    <span>{t(C.publicBindWarnBody)}</span>
                    {!allowPublicBind && <span>{t(C.publicBindBlockedHint)}</span>}
                  </Stack>
                </Callout>
              )}
            </Stack>
          </Card>
          <Card variant="subtle">
            <Stack gap="md">
              <Field label={t(C.fieldNode)} hint={t(C.fieldNodeHint)} required>
                <Select
                  value={draft.nodeId}
                  disabled={nodes === undefined || busy}
                  inline={inline}
                  placeholder={nodes === undefined ? t(C.nodesLoading) : t(C.nodeSelectPlaceholder)}
                  options={nodeOptions}
                  onChange={(e) => onDraftChange({ nodeId: e.target.value })}
                />
              </Field>
              <div className="pf-form-pair">
                <Field label={t(C.fieldTargetHost)} hint={t(C.fieldTargetHostHint)}>
                  <Input mono value={draft.targetHost} placeholder="127.0.0.1" onChange={bindText('targetHost')} />
                </Field>
                <Field label={t(C.fieldTargetPort)} required>
                  <Input mono inputMode="numeric" value={draft.targetPort} placeholder="3000" onChange={bindText('targetPort')} />
                </Field>
              </div>
            </Stack>
          </Card>
        </Stack>
      )}
    </ModalDialog>
    <ConfirmDialog open={discard} inline={inline} danger onOpenChange={setDiscard} onConfirm={onClose}
      title={t(C.discardTitle)} confirmText={t(C.discard)} />
  </>
}
