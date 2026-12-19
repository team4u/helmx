/**
 * Create / edit drawer for a single port-forward rule (`PortForwardRuleDrawer`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Card, DetailDrawer, Field, Input, KvGrid, MonoId, Select, Stack, StatusLight, Switch,
  isImeComposingEvent, type BadgeTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  buildNodeSelectOptions, isLoopbackHostInput,
  type PortForwardDraftForm, type PortForwardRule, type SynthesizedPortForwardRow,
} from './models.ts'
import { PF_COPY as C, pfStatusLabel } from './copy.ts'

export interface PortForwardRuleDrawerProps {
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

export function PortForwardRuleDrawer({
  open, inline, creating, editingRule, editingRow, draft, onDraftChange, formError, actionError,
  allowPublicBind, nodes, canSave, busy, saving, onRequestDelete, onClose, onSubmit,
}: PortForwardRuleDrawerProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const nodeOptions = buildNodeSelectOptions(nodes, draft.nodeId, locale)
  const bindText = (key: Exclude<keyof PortForwardDraftForm, 'enabled'>) => (e: ChangeEvent<HTMLInputElement>) =>
    onDraftChange({ [key]: e.target.value })

  const handleFormKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposingEvent(event)) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter' && canSave) {
      event.preventDefault()
      onSubmit()
    }
  }

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      closeWatcher={false}
      initialFocus={creating || editingRule ? 'first-field' : 'container'}
      title={creating ? t(C.drawerCreateTitle) : editingRule ? editingRule.name || t(C.drawerEditTitle) : t(C.drawerNotFoundTitle)}
      titleExtra={!creating && editingRow ? <Badge tone={STATUS_BADGE_TONE[editingRow.statusKind]}>{pfStatusLabel(editingRow.statusKind, locale)}</Badge> : undefined}
      meta={!creating && editingRule ? <MonoId value={editingRule.id} /> : undefined}
      footer={
        creating || editingRule ? (
          <>
            {editingRule && (
              <Button variant="danger" size="sm" icon="trash-2" disabled={busy} onClick={onRequestDelete}>{t(C.delete)}</Button>
            )}
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t(C.cancel)}</Button>
            <Button variant="primary" size="sm" icon="check" pending={saving} disabled={!canSave} onClick={onSubmit}>
              {t(creating ? C.create : C.save)}
            </Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" onClick={onClose}>{t(C.cancel)}</Button>
        )
      }
    >
      {!creating && !editingRule ? (
        <Callout tone="warn">{t(C.drawerNotFoundBody)}</Callout>
      ) : (
        <div onKeyDown={handleFormKeyDown}>
          <Stack gap="md">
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

            <Field label={t(C.fieldName)}>
              <Input value={draft.name} placeholder={t(C.fieldNamePlaceholder)} onChange={bindText('name')} />
            </Field>

            <Field label={t(C.fieldNode)} hint={t(C.fieldNodeHint)} required>
              <Select
                value={draft.nodeId}
                disabled={nodes === undefined}
                inline={inline}
                placeholder={nodes === undefined ? t(C.nodesLoading) : t(C.nodeSelectPlaceholder)}
                options={nodeOptions}
                onChange={(e) => onDraftChange({ nodeId: e.target.value })}
              />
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

            <div className="pf-form-pair">
              <Field label={t(C.fieldTargetHost)} hint={t(C.fieldTargetHostHint)}>
                <Input mono value={draft.targetHost} placeholder="127.0.0.1" onChange={bindText('targetHost')} />
              </Field>
              <Field label={t(C.fieldTargetPort)} required>
                <Input mono inputMode="numeric" value={draft.targetPort} placeholder="3000" onChange={bindText('targetPort')} />
              </Field>
            </div>

            <Field htmlFor={false}>
              <Switch checked={draft.enabled} label={t(C.fieldEnabled)} onChange={(checked) => onDraftChange({ enabled: checked })} />
            </Field>
          </Stack>
        </div>
      )}
    </DetailDrawer>
  )
}
