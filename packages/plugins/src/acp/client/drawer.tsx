/**
 * Create / edit right-side `DetailDrawer` for a single ACP agent (`AcpAgentDrawer`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type KeyboardEvent, type ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  DetailDrawer,
  Field,
  HelperText,
  IconButton,
  Input,
  MonoId,
  SegmentedControl,
  Select,
  Stack,
  Switch,
} from '@helmx/ui'
import { DirectoryInput, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  ACP_AGENT_PRESETS,
  buildNodeOptions,
  findAcpAgentPreset,
  isLockedInlineModelOption,
  type AcpAgentConfig,
  type AcpAgentDraft,
  type AcpAgentPresetId,
  type AcpApprovalMode,
  type AcpModelOption,
  type AcpProbeResultDto,
} from './models.ts'
import {
  ACP_ADD_ENV,
  ACP_ADD_MODEL_BTN,
  ACP_ADD_SECRET,
  ACP_APPROVAL_ASK,
  ACP_APPROVAL_AUTO,
  ACP_CANCEL,
  ACP_CREATE,
  ACP_DELETE,
  ACP_DRAWER_CREATE_TITLE,
  ACP_DRAWER_NOT_FOUND,
  ACP_FIELD_APPROVAL_HINT,
  ACP_FIELD_APPROVAL_MODE,
  ACP_FIELD_ARGS,
  ACP_FIELD_COMMAND,
  ACP_FIELD_CWD,
  ACP_FIELD_CWD_HINT,
  ACP_FIELD_CWD_PLACEHOLDER,
  ACP_FIELD_CWD_REMOTE_EMPTY_HINT,
  ACP_FIELD_DEFAULT_MODEL,
  ACP_FIELD_DEFAULT_THINKING,
  ACP_FIELD_ENABLED,
  ACP_FIELD_ID,
  ACP_FIELD_ID_HINT,
  ACP_FIELD_IDLE_TIMEOUT,
  ACP_FIELD_MAX_SESSIONS,
  ACP_FIELD_NAME,
  ACP_FIELD_NODE,
  ACP_MANUAL_MODEL_PLACEHOLDER,
  ACP_NO_MODELS_HINT,
  ACP_PRESETS_LABEL,
  ACP_PRESET_INSTALL_LABEL,
  ACP_PROBE_BTN,
  ACP_SAVE,
  ACP_SECTION_ENV,
  ACP_SECTION_MODELS,
  ACP_SECTION_SECRETS,
  ACP_SECRETS_HINT,
  ACP_STORED_SECRETS_LABEL,
  ACP_THINKING_INHERIT,
} from './copy.ts'

export interface AcpAgentDrawerProps {
  open: boolean
  inline?: boolean
  creating: boolean
  editingAgent: AcpAgentConfig | undefined
  activePresetId?: AcpAgentPresetId
  onApplyPreset?: (presetId: AcpAgentPresetId) => void
  draft: AcpAgentDraft
  onPatchDraft: (patch: Partial<AcpAgentDraft>) => void
  nodes: HostNodesSlice | undefined
  formError: string | null
  actionError: string | undefined
  probeResult: AcpProbeResultDto | null
  probing: boolean
  saving: boolean
  busy: boolean
  onProbe: () => void
  onSubmit: () => void
  onRequestDelete: () => void
  onClose: () => void
}

const THINKING_INHERIT_SENTINEL = '__inherit__'

function formatModelOptionLabel(model: Pick<AcpModelOption, 'id' | 'displayName'>): string {
  const display = model.displayName?.trim()
  if (!display || display === model.id) return model.id
  return `${display} (${model.id})`
}

function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  )
}

export function AcpAgentDrawer({
  open,
  inline,
  creating,
  editingAgent,
  activePresetId,
  onApplyPreset,
  draft,
  onPatchDraft,
  nodes,
  formError,
  actionError,
  probeResult,
  probing,
  saving,
  busy,
  onProbe,
  onSubmit,
  onRequestDelete,
  onClose,
}: AcpAgentDrawerProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [manualModelId, setManualModelId] = useState('')

  const nodeOptions = buildNodeOptions(nodes, draft.defaultNodeId, locale)

  const selectedModels = draft.candidateModels.filter((m) => draft.selectedModelIds.includes(m.id))
  const defaultModelOptions = selectedModels.map((m) => ({
    value: m.id,
    label: formatModelOptionLabel(m),
  }))
  const activeDefaultModel =
    selectedModels.find((m) => m.id === draft.defaultModelId) ?? selectedModels[0]
  const thinkingValues =
    activeDefaultModel && !isLockedInlineModelOption(activeDefaultModel)
      ? (activeDefaultModel.supportedThinkingValues ?? [])
      : []
  const thinkingOptions = [
    { value: THINKING_INHERIT_SENTINEL, label: t(ACP_THINKING_INHERIT) },
    ...thinkingValues.map((val) => ({ value: val, label: val })),
  ]

  const activeStoredSecrets = (editingAgent?.secretEnvKeys ?? []).filter(
    (k) => !draft.secretDeleteKeys.includes(k),
  )

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event)) return
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === 'Enter' &&
      !busy
    ) {
      event.preventDefault()
      onSubmit()
    }
  }

  const toggleModelSelection = (modelId: string, checked: boolean): void => {
    const nextIds = checked
      ? [...new Set([...draft.selectedModelIds, modelId])]
      : draft.selectedModelIds.filter((id) => id !== modelId)
    const nextDefault = nextIds.includes(draft.defaultModelId)
      ? draft.defaultModelId
      : (nextIds[0] ?? '')
    const defaultChanged = nextDefault !== draft.defaultModelId
    onPatchDraft({
      selectedModelIds: nextIds,
      defaultModelId: nextDefault,
      ...(defaultChanged ? { defaultThinkingLevel: '' } : {}),
    })
  }

  const addManualModel = (): void => {
    const trimmed = manualModelId.trim()
    if (trimmed === '') return
    const exists = draft.candidateModels.some((m) => m.id === trimmed)
    const nextCandidates = exists
      ? draft.candidateModels
      : [...draft.candidateModels, { id: trimmed }]
    const nextSelected = [...new Set([...draft.selectedModelIds, trimmed])]
    const nextDefault = draft.defaultModelId || trimmed
    const defaultChanged = nextDefault !== draft.defaultModelId
    onPatchDraft({
      candidateModels: nextCandidates,
      selectedModelIds: nextSelected,
      defaultModelId: nextDefault,
      ...(defaultChanged ? { defaultThinkingLevel: '' } : {}),
    })
    setManualModelId('')
  }

  const activePreset = creating ? findAcpAgentPreset(activePresetId) : undefined

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      initialFocus="first-field"
      title={
        creating
          ? t(ACP_DRAWER_CREATE_TITLE)
          : editingAgent
            ? editingAgent.name
            : t(ACP_DRAWER_NOT_FOUND)
      }
      titleExtra={
        !creating && editingAgent ? (
          <Badge tone={editingAgent.enabled ? 'ok' : 'neutral'}>
            {editingAgent.enabled
              ? (locale === 'zh-CN' ? '已启用' : 'Enabled')
              : (locale === 'zh-CN' ? '已停用' : 'Disabled')}
          </Badge>
        ) : undefined
      }
      meta={!creating && editingAgent ? <MonoId value={`acp:${editingAgent.id}`} /> : undefined}
      footer={
        creating || editingAgent ? (
          <>
            {!creating && editingAgent && (
              <Button
                variant="danger"
                size="sm"
                icon="trash-2"
                disabled={busy}
                onClick={onRequestDelete}
              >
                {t(ACP_DELETE)}
              </Button>
            )}
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
              {t(ACP_CANCEL)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="check"
              pending={saving}
              disabled={busy}
              onClick={onSubmit}
            >
              {t(creating ? ACP_CREATE : ACP_SAVE)}
            </Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t(ACP_CANCEL)}
          </Button>
        )
      }
    >
      {!creating && !editingAgent ? (
        <Callout tone="warn">{t(ACP_DRAWER_NOT_FOUND)}</Callout>
      ) : (
        <div onKeyDown={handleKeyDown}>
          <Stack gap="md">
            {(formError !== null || actionError !== undefined) && (
              <Callout tone="err">
                <span>{formError ?? actionError}</span>
              </Callout>
            )}

            {creating && onApplyPreset && (
              <Card variant="subtle">
                <div className="acp-preset-bar">
                  <span className="acp-exec-section-title">{t(ACP_PRESETS_LABEL)}</span>
                  <div className="acp-preset-buttons">
                    {ACP_AGENT_PRESETS.map((preset) => (
                      <Button
                        key={preset.presetId}
                        variant={activePresetId === preset.presetId ? 'primary' : 'secondary'}
                        size="sm"
                        disabled={busy}
                        aria-pressed={activePresetId === preset.presetId}
                        onClick={() => onApplyPreset(preset.presetId)}
                      >
                        {preset.label}
                      </Button>
                    ))}
                  </div>
                  {activePreset && (
                    <div className="acp-preset-hint">
                      {activePreset.installCommand && (
                        <span className="acp-preset-install">
                          <span>{t(ACP_PRESET_INSTALL_LABEL)}:</span>
                          <code className="mono">{activePreset.installCommand}</code>
                        </span>
                      )}
                      <span>{t(activePreset.hint)}</span>
                    </div>
                  )}
                </div>
              </Card>
            )}

            <Card variant="subtle">
              <Stack gap="md">
                <div className="acp-form-pair">
                  <Field label={t(ACP_FIELD_ID)} hint={t(ACP_FIELD_ID_HINT)} required>
                    <Input
                      mono
                      value={draft.id}
                      disabled={!creating}
                      placeholder="claude"
                      onChange={(e) => onPatchDraft({ id: e.target.value })}
                    />
                  </Field>
                  <Field label={t(ACP_FIELD_NAME)} required>
                    <Input
                      value={draft.name}
                      placeholder="Claude Code"
                      onChange={(e) => onPatchDraft({ name: e.target.value })}
                    />
                  </Field>
                </div>

                <div className="acp-form-pair">
                  <Field label={t(ACP_FIELD_COMMAND)} required>
                    <Input
                      mono
                      value={draft.command}
                      placeholder="claude-agent-acp"
                      onChange={(e) => onPatchDraft({ command: e.target.value })}
                    />
                  </Field>
                  <Field label={t(ACP_FIELD_ARGS)}>
                    <Input
                      mono
                      value={draft.argsText}
                      placeholder="acp"
                      onChange={(e) => onPatchDraft({ argsText: e.target.value })}
                    />
                  </Field>
                </div>

                <Field label={t(ACP_FIELD_NODE)} required>
                  <Select
                    value={draft.defaultNodeId}
                    inline={inline}
                    options={nodeOptions}
                    onChange={(e) => onPatchDraft({ defaultNodeId: e.target.value })}
                  />
                </Field>

                <Field
                  label={t(ACP_FIELD_CWD)}
                  hint={
                    draft.defaultNodeId !== 'local' && draft.defaultCwd.trim() === ''
                      ? t(ACP_FIELD_CWD_REMOTE_EMPTY_HINT)
                      : t(ACP_FIELD_CWD_HINT)
                  }
                >
                  <DirectoryInput
                    mode="directory"
                    nodeId={draft.defaultNodeId || 'local'}
                    value={draft.defaultCwd}
                    placeholder={t(ACP_FIELD_CWD_PLACEHOLDER)}
                    inline={inline}
                    resetKey={draft.defaultNodeId || 'local'}
                    onChange={(next) => onPatchDraft({ defaultCwd: next })}
                  />
                </Field>

                <Field label={t(ACP_FIELD_APPROVAL_MODE)} hint={t(ACP_FIELD_APPROVAL_HINT)} htmlFor={false}>
                  <SegmentedControl<AcpApprovalMode>
                    size="sm"
                    value={draft.approvalMode}
                    onValueChange={(next) => onPatchDraft({ approvalMode: next })}
                    items={[
                      { value: 'auto', label: t(ACP_APPROVAL_AUTO) },
                      { value: 'ask', label: t(ACP_APPROVAL_ASK) },
                    ]}
                  />
                </Field>

                <div className="acp-form-pair">
                  <Field label={t(ACP_FIELD_IDLE_TIMEOUT)}>
                    <Input
                      mono
                      inputMode="numeric"
                      value={draft.idleTimeoutSec}
                      onChange={(e) => onPatchDraft({ idleTimeoutSec: e.target.value })}
                    />
                  </Field>
                  <Field label={t(ACP_FIELD_MAX_SESSIONS)}>
                    <Input
                      mono
                      inputMode="numeric"
                      value={draft.maxConcurrentSessions}
                      onChange={(e) => onPatchDraft({ maxConcurrentSessions: e.target.value })}
                    />
                  </Field>
                </div>

                <Field htmlFor={false}>
                  <Switch
                    checked={draft.enabled}
                    label={t(ACP_FIELD_ENABLED)}
                    onChange={(checked) => onPatchDraft({ enabled: checked })}
                  />
                </Field>
              </Stack>
            </Card>

            <Card variant="subtle">
              <Stack gap="sm">
                <div className="flex-row justify-between items-center">
                  <strong>{t(ACP_SECTION_MODELS)}</strong>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon="refresh-cw"
                    pending={probing}
                    disabled={busy || draft.command.trim() === ''}
                    onClick={onProbe}
                  >
                    {t(ACP_PROBE_BTN)}
                  </Button>
                </div>

                {probeResult && (
                  <Callout tone="ok">
                    <span>
                      {locale === 'zh-CN'
                        ? `探测成功（节点 ${probeResult.nodeId}，发现 ${probeResult.availableModels.length} 个模型${probeResult.agentVersion ? `，版本 ${probeResult.agentVersion}` : ''}）`
                        : `Probe OK on ${probeResult.nodeId}: ${probeResult.availableModels.length} model(s)${probeResult.agentVersion ? ` (v${probeResult.agentVersion})` : ''}`}
                    </span>
                  </Callout>
                )}

                {draft.candidateModels.length === 0 ? (
                  <HelperText>{t(ACP_NO_MODELS_HINT)}</HelperText>
                ) : (
                  <div className="acp-model-list">
                    {draft.candidateModels.map((model) => {
                      const checked = draft.selectedModelIds.includes(model.id)
                      const rowThinkingValues = isLockedInlineModelOption(model)
                        ? []
                        : (model.supportedThinkingValues ?? [])
                      return (
                        <div key={model.id} className="acp-model-row">
                          <Checkbox
                            checked={checked}
                            label={formatModelOptionLabel(model)}
                            onChange={(next) => toggleModelSelection(model.id, next)}
                          />
                          <span className="acp-model-meta">
                            {rowThinkingValues.length > 0 && (
                              <Badge tone="neutral">{rowThinkingValues.join('/')}</Badge>
                            )}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}

                <div className="acp-manual-model-row">
                  <Input
                    mono
                    value={manualModelId}
                    placeholder={t(ACP_MANUAL_MODEL_PLACEHOLDER)}
                    onChange={(e) => setManualModelId(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return
                      if (
                        e.key === 'Enter' &&
                        !e.metaKey &&
                        !e.ctrlKey &&
                        !e.altKey &&
                        !e.shiftKey &&
                        manualModelId.trim() !== ''
                      ) {
                        e.preventDefault()
                        addManualModel()
                      }
                    }}
                  />
                  <Button
                    variant="secondary"
                    size="md"
                    disabled={manualModelId.trim() === ''}
                    onClick={addManualModel}
                  >
                    {t(ACP_ADD_MODEL_BTN)}
                  </Button>
                </div>

                {defaultModelOptions.length > 0 && (
                  <div className="acp-form-pair">
                    <Field label={t(ACP_FIELD_DEFAULT_MODEL)}>
                      <Select
                        value={draft.defaultModelId || defaultModelOptions[0]!.value}
                        inline={inline}
                        options={defaultModelOptions}
                        onChange={(e) =>
                          onPatchDraft({ defaultModelId: e.target.value, defaultThinkingLevel: '' })
                        }
                      />
                    </Field>
                    {thinkingValues.length > 0 && (
                      <Field label={t(ACP_FIELD_DEFAULT_THINKING)}>
                        <Select
                          value={
                            draft.defaultThinkingLevel && thinkingValues.includes(draft.defaultThinkingLevel)
                              ? draft.defaultThinkingLevel
                              : THINKING_INHERIT_SENTINEL
                          }
                          inline={inline}
                          options={thinkingOptions}
                          onChange={(e) =>
                            onPatchDraft({
                              defaultThinkingLevel:
                                e.target.value === THINKING_INHERIT_SENTINEL ? '' : e.target.value,
                            })
                          }
                        />
                      </Field>
                    )}
                  </div>
                )}
              </Stack>
            </Card>

            <Card variant="subtle">
              <Stack gap="sm">
                <div className="flex-row justify-between items-center">
                  <strong>{t(ACP_SECTION_ENV)}</strong>
                  <Button
                    variant="secondary"
                    size="xs"
                    icon="plus"
                    onClick={() =>
                      onPatchDraft({ envRows: [...draft.envRows, { key: '', value: '' }] })
                    }
                  >
                    {t(ACP_ADD_ENV)}
                  </Button>
                </div>
                {draft.envRows.map((row, idx) => (
                  <div key={idx} className="acp-kv-row">
                    <Input
                      mono
                      value={row.key}
                      placeholder="KEY"
                      onChange={(e) => {
                        const next = draft.envRows.map((r, i) =>
                          i === idx ? { ...r, key: e.target.value } : r,
                        )
                        onPatchDraft({ envRows: next })
                      }}
                    />
                    <Input
                      mono
                      value={row.value}
                      placeholder="value"
                      onChange={(e) => {
                        const next = draft.envRows.map((r, i) =>
                          i === idx ? { ...r, value: e.target.value } : r,
                        )
                        onPatchDraft({ envRows: next })
                      }}
                    />
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="x"
                      label="Remove env row"
                      onClick={() =>
                        onPatchDraft({ envRows: draft.envRows.filter((_, i) => i !== idx) })
                      }
                    />
                  </div>
                ))}
              </Stack>
            </Card>

            <Card variant="subtle">
              <Stack gap="sm">
                <div className="flex-row justify-between items-center">
                  <strong>{t(ACP_SECTION_SECRETS)}</strong>
                  <Button
                    variant="secondary"
                    size="xs"
                    icon="plus"
                    onClick={() =>
                      onPatchDraft({
                        secretWriteRows: [...draft.secretWriteRows, { key: '', value: '' }],
                      })
                    }
                  >
                    {t(ACP_ADD_SECRET)}
                  </Button>
                </div>
                <HelperText>{t(ACP_SECRETS_HINT)}</HelperText>

                {activeStoredSecrets.length > 0 && (
                  <div className="acp-stored-secrets">
                    <span className="acp-meta-strip">{t(ACP_STORED_SECRETS_LABEL)}:</span>
                    {activeStoredSecrets.map((key) => (
                      <Badge key={key} tone="neutral" icon="key">
                        <span className="mono">{key}</span>
                        <IconButton
                          variant="ghost"
                          size="xs"
                          icon="x"
                          label={`Delete secret ${key}`}
                          onClick={() =>
                            onPatchDraft({
                              secretDeleteKeys: [...new Set([...draft.secretDeleteKeys, key])],
                            })
                          }
                        />
                      </Badge>
                    ))}
                  </div>
                )}

                {draft.secretWriteRows.map((row, idx) => (
                  <div key={idx} className="acp-kv-row">
                    <Input
                      mono
                      value={row.key}
                      placeholder="API_KEY"
                      onChange={(e) => {
                        const next = draft.secretWriteRows.map((r, i) =>
                          i === idx ? { ...r, key: e.target.value } : r,
                        )
                        onPatchDraft({ secretWriteRows: next })
                      }}
                    />
                    <Input
                      mono
                      type="password"
                      autoComplete="off"
                      value={row.value}
                      placeholder="Write-only secret value"
                      onChange={(e) => {
                        const next = draft.secretWriteRows.map((r, i) =>
                          i === idx ? { ...r, value: e.target.value } : r,
                        )
                        onPatchDraft({ secretWriteRows: next })
                      }}
                    />
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="x"
                      label="Remove secret input row"
                      onClick={() =>
                        onPatchDraft({
                          secretWriteRows: draft.secretWriteRows.filter((_, i) => i !== idx),
                        })
                      }
                    />
                  </div>
                ))}
              </Stack>
            </Card>
          </Stack>
        </div>
      )}
    </DetailDrawer>
  )
}
