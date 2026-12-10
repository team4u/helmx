/**
 * Create / edit drawer for a single port-forward rule (`PortForwardRuleDrawer`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { KeyboardEvent, ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  Card,
  DetailDrawer,
  Field,
  Input,
  KvGrid,
  MonoId,
  Select,
  Stack,
  StatusLight,
  Switch,
  type BadgeTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  buildNodeSelectOptions,
  isLoopbackHostInput,
  type PortForwardDraftForm,
  type PortForwardRule,
  type SynthesizedPortForwardRow,
} from './models.ts'
import {
  PF_CANCEL,
  PF_CREATE,
  PF_DELETE,
  PF_DRAWER_CREATE_TITLE,
  PF_DRAWER_EDIT_TITLE,
  PF_DRAWER_NOT_FOUND_BODY,
  PF_DRAWER_NOT_FOUND_TITLE,
  PF_FIELD_ENABLED,
  PF_FIELD_LISTEN_HOST,
  PF_FIELD_LISTEN_HOST_HINT,
  PF_FIELD_LISTEN_PORT,
  PF_FIELD_NAME,
  PF_FIELD_NAME_PLACEHOLDER,
  PF_FIELD_NODE,
  PF_FIELD_NODE_HINT,
  PF_FIELD_TARGET_HOST,
  PF_FIELD_TARGET_HOST_HINT,
  PF_FIELD_TARGET_PORT,
  PF_KV_CONNECTIONS,
  PF_KV_LAST_ERROR,
  PF_KV_STATUS,
  PF_NODES_LOADING,
  PF_NODE_SELECT_PLACEHOLDER,
  PF_PUBLIC_BIND_BLOCKED_HINT,
  PF_PUBLIC_BIND_WARN_BODY,
  PF_PUBLIC_BIND_WARN_TITLE,
  PF_SAVE,
  pfStatusLabel,
} from './copy.ts'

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
  error: 'err',
  waiting_node: 'warn',
  active_traffic: 'ok',
  listening: 'ok',
  stopped: 'neutral',
}

function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  )
}

export function PortForwardRuleDrawer({
  open,
  inline,
  creating,
  editingRule,
  editingRow,
  draft,
  onDraftChange,
  formError,
  actionError,
  allowPublicBind,
  nodes,
  canSave,
  busy,
  saving,
  onRequestDelete,
  onClose,
  onSubmit,
}: PortForwardRuleDrawerProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const nodeOptions = buildNodeSelectOptions(nodes, draft.nodeId, locale)

  const handleFormKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event)) return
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
      initialFocus={creating || editingRule ? 'first-field' : 'container'}
      title={creating ? t(PF_DRAWER_CREATE_TITLE) : editingRule ? editingRule.name || t(PF_DRAWER_EDIT_TITLE) : t(PF_DRAWER_NOT_FOUND_TITLE)}
      titleExtra={
        !creating && editingRow ? (
          <Badge tone={STATUS_BADGE_TONE[editingRow.statusKind]}>{pfStatusLabel(editingRow.statusKind, locale)}</Badge>
        ) : undefined
      }
      meta={!creating && editingRule ? <MonoId value={editingRule.id} /> : undefined}
      footer={
        creating || editingRule ? (
          <>
            {editingRule && (
              <Button variant="danger" size="sm" icon="trash-2" disabled={busy} onClick={onRequestDelete}>
                {t(PF_DELETE)}
              </Button>
            )}
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t(PF_CANCEL)}</Button>
            <Button variant="primary" size="sm" icon="check" pending={saving} disabled={!canSave} onClick={onSubmit}>
              {t(creating ? PF_CREATE : PF_SAVE)}
            </Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" onClick={onClose}>{t(PF_CANCEL)}</Button>
        )
      }
    >
      {!creating && !editingRule ? (
        <Callout tone="warn">{t(PF_DRAWER_NOT_FOUND_BODY)}</Callout>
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
                      key: t(PF_KV_STATUS),
                      value: (
                        <span className="flex-row">
                          <StatusLight tone={editingRow.displayTone} label={pfStatusLabel(editingRow.statusKind, locale)} />
                          <span>{pfStatusLabel(editingRow.statusKind, locale)}</span>
                        </span>
                      ),
                    },
                    { key: t(PF_KV_CONNECTIONS), value: `${editingRow.activeConnections} / ${editingRow.totalConnections}` },
                    ...(editingRow.lastError
                      ? [{ key: t(PF_KV_LAST_ERROR), value: <span className="pf-error-text">{editingRow.lastError}</span> }]
                      : []),
                  ]}
                />
              </Card>
            )}

            <Field label={t(PF_FIELD_NAME)}>
              <Input
                value={draft.name}
                placeholder={t(PF_FIELD_NAME_PLACEHOLDER)}
                onChange={(e) => onDraftChange({ name: e.target.value })}
              />
            </Field>

            <Field label={t(PF_FIELD_NODE)} hint={t(PF_FIELD_NODE_HINT)} required>
              <Select
                value={draft.nodeId}
                disabled={nodes === undefined}
                inline={inline}
                placeholder={nodes === undefined ? t(PF_NODES_LOADING) : t(PF_NODE_SELECT_PLACEHOLDER)}
                options={nodeOptions}
                onChange={(e) => onDraftChange({ nodeId: e.target.value })}
              />
            </Field>

            <div className="pf-form-pair">
              <Field label={t(PF_FIELD_LISTEN_HOST)} hint={t(PF_FIELD_LISTEN_HOST_HINT)}>
                <Input mono value={draft.listenHost} placeholder="127.0.0.1" onChange={(e) => onDraftChange({ listenHost: e.target.value })} />
              </Field>
              <Field label={t(PF_FIELD_LISTEN_PORT)} required>
                <Input mono inputMode="numeric" value={draft.listenPort} placeholder="8080" onChange={(e) => onDraftChange({ listenPort: e.target.value })} />
              </Field>
            </div>

            {!isLoopbackHostInput(draft.listenHost) && (
              <Callout tone="warn" title={t(PF_PUBLIC_BIND_WARN_TITLE)}>
                <Stack gap="xs">
                  <span>{t(PF_PUBLIC_BIND_WARN_BODY)}</span>
                  {!allowPublicBind && <span>{t(PF_PUBLIC_BIND_BLOCKED_HINT)}</span>}
                </Stack>
              </Callout>
            )}

            <div className="pf-form-pair">
              <Field label={t(PF_FIELD_TARGET_HOST)} hint={t(PF_FIELD_TARGET_HOST_HINT)}>
                <Input mono value={draft.targetHost} placeholder="127.0.0.1" onChange={(e) => onDraftChange({ targetHost: e.target.value })} />
              </Field>
              <Field label={t(PF_FIELD_TARGET_PORT)} required>
                <Input mono inputMode="numeric" value={draft.targetPort} placeholder="3000" onChange={(e) => onDraftChange({ targetPort: e.target.value })} />
              </Field>
            </div>

            <Field htmlFor={false}>
              <Switch checked={draft.enabled} label={t(PF_FIELD_ENABLED)} onChange={(checked) => onDraftChange({ enabled: checked })} />
            </Field>
          </Stack>
        </div>
      )}
    </DetailDrawer>
  )
}
