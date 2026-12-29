/**
 * Dialogs for `builtin:terminal`:
 * `TerminalBackendBadges`, `TerminalBackendInstallActions`, `CreateTerminalDialog`, `PresetManagerDialog`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Card, ConfirmDialog, EditorActions, ModalDialog, Field, HelperText, HelmxIcon, IconButton, Input,
  List, ListRow, LoadingState, MonoId, SearchBox, Select, Stack, Textarea, ToggleChip, ToggleChipGroup,
  usePersistedState, type SelectOption,
} from '@helmx/ui'
import { DirectoryInput, useHostProfiles, usePluginAction, usePluginContext, usePluginLocale, usePluginQuery, usePluginTranslator } from '@helmx/plugin-client'
import {
  buildBackendInstallPrompt, formatBackendCommitLabel, formatDefaultShellLabel, isProbeBlocked, isProbeInstallable,
  resolveBackendBadgeLabel, resolveDefaultProfileId, resolveIsWindowsNode,
} from './backend-guide.ts'
import {
  TERMINAL_COPY, buildProjectWorkspaceSuggestions, formatEnvTextError, formatErrorMessage, formatLineTextError,
  formatPresetModelsText, parseEnvText, parsePersistedModelByPreset, parsePersistedPresetId,
  parsePresetModelsText,
  resolvePresetIcon, type TerminalPreset,
  type TerminalProbeNodeResult,
  type TerminalSession, type TerminalStatusStrategy,
} from './types.ts'
import { buildNodeDisplayNames, useTerminalCreate, useNodeProbe, usePresetModels, useCopyFeedback } from './live-docs.ts'
import type { TerminalRecentWorkspacesResult } from '../contracts.js'
import { normalizeWorkspaceCwd } from '../terminal-paths.js'
import { STATUS_STRATEGY_VALUES } from '../terminal-values.js'
import { TerminalDialogFooter } from './terminal-actions.tsx'

const MODEL_DEFAULT_SENTINEL = '__default__'
const MODEL_CUSTOM_SENTINEL = '__custom__'
const STRATEGY_OPTIONS: SelectOption<string>[] = STATUS_STRATEGY_VALUES.map((v) => ({ value: v, label: v }))
const ICON_OPTIONS: SelectOption<string>[] = (['terminal', 'sparkles', 'bot', 'code', 'wrench', 'cpu'] as const).map((v) => ({ value: v, label: v, icon: v }))
const splitTrimmedLines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)

export function TerminalBackendBadges({ probe, showPlatform = true }: { probe: TerminalProbeNodeResult; showPlatform?: boolean }): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const c = probe.capabilities
  const blocked = isProbeBlocked(probe)
  const commit = c.supported ? formatBackendCommitLabel(c.buildCommit) : undefined
  const shell = c.supported ? formatDefaultShellLabel(c.defaultShell) : undefined
  return (
    <div className="flex-row-sm flex-wrap" data-testid="terminal-backend-badges">
      <Badge tone={blocked ? 'warn' : 'ok'} icon={blocked ? 'alert-triangle' : 'check-circle'} mono={c.available}>
        {resolveBackendBadgeLabel(probe, locale)}
      </Badge>
      {commit ? <Badge tone="neutral" mono title={`${c.backend} commit ${c.buildCommit}`}>{t(TERMINAL_COPY.backendBuildCommit)} {commit}</Badge> : null}
      {shell ? <Badge tone="neutral" mono title={`${t(TERMINAL_COPY.backendDefaultShell)}: ${c.defaultShell}`}>{shell}</Badge> : null}
      {c.supported && c.arch ? <Badge tone="neutral" mono title={t(TERMINAL_COPY.backendArch)}>{c.arch}</Badge> : null}
      {showPlatform && c.platform ? <Badge tone="neutral" mono>{c.platform}</Badge> : null}
    </div>
  )
}

export function TerminalBackendInstallActions({ nodeId, probe, onCopied }: { nodeId: string; probe: TerminalProbeNodeResult; onCopied?: () => void }): ReactNode {
  const ctx = usePluginContext()
  const profiles = useHostProfiles()
  const t = usePluginTranslator()
  const { copiedKey, failedKey, copy } = useCopyFeedback<'guide'>(2000)
  const installable = isProbeInstallable(probe)

  const handleAsk = useCallback(() => {
    ctx.openAgentStandby(resolveDefaultProfileId(profiles), {
      split: true, nodeId, appendText: buildBackendInstallPrompt(probe),
      dedupeToken: `terminal-install:${nodeId}:${probe.capabilities.backend}:${probe.capabilities.status}`,
    })
  }, [ctx, profiles, nodeId, probe])

  const handleCopy = useCallback(() => {
    void copy('guide', buildBackendInstallPrompt(probe)).then((ok) => { if (ok) onCopied?.() })
  }, [copy, probe, onCopied])

  return (
    <Stack gap="xs">
      <div className="flex-row-sm flex-wrap" data-testid="terminal-backend-install-actions">
        <Button variant="secondary" size="xs" icon="bot" disabled={!installable} onClick={handleAsk}>{t(TERMINAL_COPY.askAssistantInstall)}</Button>
        <Button variant="ghost" size="xs" icon={copiedKey === 'guide' ? 'check' : 'copy'} disabled={!installable} onClick={handleCopy}>
          {copiedKey === 'guide' ? t(TERMINAL_COPY.installGuideCopied) : t(TERMINAL_COPY.copyInstallGuide)}
        </Button>
      </div>
      {failedKey === 'guide' ? <HelperText>{t(TERMINAL_COPY.installGuideCopyFailed)}</HelperText> : null}
    </Stack>
  )
}

export interface CreateTerminalDialogProps {
  open: boolean; inline?: boolean; nodes: HostNodesSlice | undefined; presets: readonly TerminalPreset[]
  sessions?: readonly TerminalSession[]; initialNodeId?: string; initialCwd?: string; initialPresetId?: string
  initialModel?: string; conversationId?: number; onClose: () => void; onCreated: (terminalId: string) => void
}

export function CreateTerminalDialog(props: CreateTerminalDialogProps): ReactNode {
  return props.open ? <CreateTerminalForm {...props} /> : null
}

function CreateTerminalForm({
  open, inline, nodes, presets, sessions, initialNodeId, initialCwd, initialPresetId, initialModel, conversationId, onClose, onCreated,
}: CreateTerminalDialogProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const [nodeId, setNodeId] = useState(() => initialNodeId?.trim() || nodes?.find(n => n.id === 'local' && n.online)?.id
    || nodes?.find(n => n.online)?.id || nodes?.[0]?.id || 'local')
  const [cwd, setCwd] = useState(initialCwd ?? '')
  const [customModel, setCustomModel] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [title, setTitle] = useState('')
  const [envText, setEnvText] = useState('')
  const [submitError, setSubmitError] = useState<string | null>(null)
  const { recentCwds, create, submitting } = useTerminalCreate('web', setSubmitError)
  const [lastUsedPresetId, setLastUsedPresetId] = usePersistedState<string>('last-used-preset', '', { tier: 'local', parse: parsePersistedPresetId })
  const [lastUsedModelByPreset, setLastUsedModelByPreset] = usePersistedState<Record<string, string>>('last-used-model-by-preset', {}, { tier: 'local', parse: parsePersistedModelByPreset })

  const [selection, setSelection] = useState(() => {
    const template = presets.find(p => p.id === initialPresetId?.trim())
    const preset = template ?? presets.find(p => p.id === lastUsedPresetId) ?? presets[0]
    const id = preset?.id ?? 'shell'
    return { id, model: template ? initialModel?.trim() || MODEL_DEFAULT_SENTINEL : lastUsedModelByPreset[id] }
  })
  const presetId = selection.id
  const selectedPreset = presets.find(p => p.id === presetId)
  const hasModelFlag = Boolean(selectedPreset?.modelFlag?.trim())
  const choosePreset = useCallback(({ id }: TerminalPreset) => {
    setSelection({ id, model: lastUsedModelByPreset[id] })
    setCustomModel('')
    setModelFilter('')
  }, [lastUsedModelByPreset])
  useEffect(() => {
    if (presets[0] && !selectedPreset) choosePreset(presets[0])
  }, [presets, selectedPreset, choosePreset])

  const workspaces = usePluginQuery<TerminalRecentWorkspacesResult>('recent_workspaces', { limit: 20 })
  const probeReq = useNodeProbe(nodeId, true)
  const probeResult = probeReq.data
  const modelsReq = usePresetModels(nodeId, hasModelFlag ? presetId : '')
  const modelsResult = modelsReq.data?.presetId === presetId ? modelsReq.data : null
  const modelChoice = selection.model === undefined
    ? modelsResult?.defaultModel || selectedPreset?.defaultModel || MODEL_DEFAULT_SENTINEL
    : selection.model || MODEL_DEFAULT_SENTINEL
  const modelDiagnostic = modelsReq.error ?? modelsResult?.probeReason

  const nodeOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = (nodes ?? []).map((n) => {
      const label = n.id === 'local' ? t(TERMINAL_COPY.localNode) : n.id
      const statusText = n.online ? t(TERMINAL_COPY.online) : t(TERMINAL_COPY.offline)
      const host = n.hostname?.trim() || ''
      return { value: n.id, label, icon: n.id === 'local' ? 'laptop' : 'server', meta: host && host !== n.id && host !== label ? `${host} · ${statusText}` : statusText }
    })
    if (nodeId && !opts.some((o) => o.value === nodeId)) {
      opts.unshift({ value: nodeId, label: nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId, icon: nodeId === 'local' ? 'laptop' : 'server' })
    }
    return opts
  }, [nodes, nodeId, t])

  const nodeNames = useMemo(() => buildNodeDisplayNames(nodes, t(TERMINAL_COPY.localNode)), [nodes, t])
  const workspaceChips = useMemo(
    () => buildProjectWorkspaceSuggestions({ activeNodeId: nodeId, serverItems: workspaces.data?.items ?? [], sessions, recentCwds, nodeNames, limit: 12 }),
    [nodeId, workspaces.data?.items, sessions, recentCwds, nodeNames],
  )
  const probeAvailabilityByPreset = useMemo(() => new Map((probeResult?.presets ?? []).map((p) => [p.id, p.available])), [probeResult])
  const availableModels = useMemo(() => {
    const byId = new Map(modelsResult?.items.map((model) => [model.id, model]))
    // The public preset can change while a node's model response is displayed.
    for (const model of selectedPreset?.models ?? []) {
      if (!byId.has(model.id)) byId.set(model.id, { ...model, source: 'static' })
    }
    return [...byId.values()]
  }, [modelsResult, selectedPreset])

  const modelSelectOptions = useMemo<SelectOption<string>[]>(() => {
    const q = modelFilter.trim().toLowerCase()
    const filtered = q ? availableModels.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q) || m.id === modelChoice) : availableModels
    const opts: SelectOption<string>[] = [
      { value: MODEL_DEFAULT_SENTINEL, label: t(TERMINAL_COPY.modelDefault) },
      ...filtered.map((m) => ({ value: m.id, label: m.label, meta: m.source === 'cli' ? t(TERMINAL_COPY.modelsLiveSource) : t(TERMINAL_COPY.modelsStaticSource) })),
      { value: MODEL_CUSTOM_SENTINEL, label: t(TERMINAL_COPY.modelCustom) },
    ]
    if (modelChoice !== MODEL_DEFAULT_SENTINEL && modelChoice !== MODEL_CUSTOM_SENTINEL && !opts.some((o) => o.value === modelChoice)) {
      opts.splice(1, 0, { value: modelChoice, label: modelChoice })
    }
    return opts
  }, [availableModels, modelFilter, modelChoice, t])

  const resolvedModel = !hasModelFlag ? '' : modelChoice === MODEL_CUSTOM_SENTINEL ? customModel.trim() : modelChoice === MODEL_DEFAULT_SENTINEL ? '' : modelChoice.trim()
  const nodeBlocked = probeResult !== null && isProbeBlocked(probeResult)
  const installable = probeResult !== null && isProbeInstallable(probeResult)
  const canCreate = !submitting && selectedPreset !== undefined && nodeId.trim() !== '' && cwd.trim() !== '' && !nodeBlocked
  const isWindowsNode = resolveIsWindowsNode(nodes?.find((n) => n.id === nodeId)?.platform, probeResult)

  const handleSubmit = async (): Promise<void> => {
    if (!canCreate) return
    const parsedEnv = parseEnvText(envText)
    if (!parsedEnv.ok) { setSubmitError(formatEnvTextError(parsedEnv.error, locale)); return }
    setSubmitError(null)
    await create({
      nodeId: nodeId.trim(), cwd: cwd.trim(), presetId,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(Object.keys(parsedEnv.env).length ? { env: parsedEnv.env } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
    }, id => {
      setLastUsedPresetId(presetId)
      if (hasModelFlag) setLastUsedModelByPreset(prev => ({ ...prev, [presetId]: resolvedModel }))
      if (id) onCreated(id)
      else onClose()
    })
  }

  const reprobeBtn = (
    <div>
      <Button variant="inline" size="xs" icon="refresh-cw" onClick={probeReq.refresh}>{t(TERMINAL_COPY.reprobe)}</Button>
    </div>
  )

  return (
    <ModalDialog size="lg"
      open={open} onClose={onClose} inline={inline} closeWatcher={false} initialFocus="first-field" title={t(TERMINAL_COPY.newTerminal)}
      onSubmit={canCreate ? () => void handleSubmit() : undefined}
      footer={
        <TerminalDialogFooter
          cancelDisabled={submitting} onCancel={onClose}
          primaryLabel={t(TERMINAL_COPY.create)} primaryIcon="terminal" primaryPending={submitting} primaryDisabled={!canCreate}
          onPrimary={() => void handleSubmit()}
        />
      }
    >
      <Stack gap="md">
        {submitError !== null ? <Callout tone="err"><span>{submitError}</span></Callout> : null}

        <Field label={t(TERMINAL_COPY.fieldNode)} required>
          <Select value={nodeId} inline={inline} disabled={nodes === undefined || submitting} placeholder={t(TERMINAL_COPY.fieldNodePlaceholder)} options={nodeOptions} onChange={(e) => { setNodeId(e.target.value); setCwd('') }} />
        </Field>

        {probeReq.loading ? (
          <LoadingState label={t(TERMINAL_COPY.probingNode)} />
        ) : probeReq.error !== null ? (
          <Callout tone="warn"><Stack gap="xs"><span>{probeReq.error}</span>{reprobeBtn}</Stack></Callout>
        ) : nodeBlocked && probeResult !== null ? (
          <div data-testid="terminal-backend-blocked">
            <Callout tone="err" title={t(TERMINAL_COPY.installBlockedTitle)}>
              <Stack gap="xs">
                {installable ? <span>{t(probeResult.capabilities.backend === 'psmux' ? TERMINAL_COPY.installBlockedDescPsmux : TERMINAL_COPY.installBlockedDescTmux)}</span> : null}
                <TerminalBackendBadges probe={probeResult} />
                <span className="term-backend-diagnostic">{probeResult.capabilities.errorMessage ?? t(TERMINAL_COPY.nodeUnsupported)}</span>
                {installable && probeResult.capabilities.installHint ? <HelperText>{probeResult.capabilities.installHint}</HelperText> : null}
                {installable ? <TerminalBackendInstallActions nodeId={nodeId} probe={probeResult} /> : null}
                {reprobeBtn}
              </Stack>
            </Callout>
          </div>
        ) : probeResult !== null ? <TerminalBackendBadges probe={probeResult} /> : null}

        <Field label={t(TERMINAL_COPY.fieldCwd)} required hint={t(isWindowsNode ? TERMINAL_COPY.fieldCwdHintWindows : TERMINAL_COPY.fieldCwdHintPosix)}>
          <Stack gap="xs">
            <DirectoryInput
              nodeId={nodeId} value={cwd} onChange={setCwd} disabled={submitting} inline={inline} locale={locale} resetKey={nodeId}
              placeholder={t(isWindowsNode ? TERMINAL_COPY.fieldCwdPlaceholderWindows : TERMINAL_COPY.fieldCwdPlaceholder)}
            />
            {workspaceChips.length > 0 ? (
              <div className="term-recent-cwds" data-testid="terminal-recent-cwds">
                <span className="term-recent-cwds-label">{t(TERMINAL_COPY.quickWorkspaces)}</span>
                <ToggleChipGroup label={t(TERMINAL_COPY.quickWorkspaces)}>
                  {workspaceChips.map((chip) => (
                    <ToggleChip
                      key={chip.key} mono icon="folder" disabled={submitting} title={chip.title}
                      selected={chip.nodeId === nodeId && normalizeWorkspaceCwd(cwd) === chip.cwd}
                      onClick={() => { if (chip.nodeId !== nodeId) setNodeId(chip.nodeId); setCwd(chip.cwd) }}
                    >
                      {chip.label}
                    </ToggleChip>
                  ))}
                </ToggleChipGroup>
              </div>
            ) : null}
          </Stack>
        </Field>

        <Field label={t(TERMINAL_COPY.fieldPreset)} htmlFor={false}>
          <List density="compact" label={t(TERMINAL_COPY.fieldPreset)}>
            {presets.map((preset) => {
              const probed = probeAvailabilityByPreset.get(preset.id)
              const isSelected = presetId === preset.id
              return (
                <ListRow
                  key={preset.id} selected={isSelected} tone={preset.probeBinary !== undefined && probed === false && isSelected ? 'warn' : 'default'}
                  leading={<HelmxIcon name={resolvePresetIcon(preset.id, presets)} size={14} />}
                  title={preset.name} meta={<span className="mono">{preset.id}</span>}
                  trailing={
                    preset.probeBinary !== undefined && probed !== undefined ? (
                      <Badge tone={probed ? 'ok' : 'warn'}>{t(probed ? TERMINAL_COPY.presetInstalled : TERMINAL_COPY.presetNotFound)}</Badge>
                    ) : preset.builtin ? <Badge tone="neutral">{t(TERMINAL_COPY.builtinTag)}</Badge> : undefined
                  }
                  onSelect={() => { if (!submitting) choosePreset(preset) }}
                />
              )
            })}
          </List>
        </Field>

        {hasModelFlag ? (
          <Field label={t(TERMINAL_COPY.fieldModel)} htmlFor={false}>
            <Stack gap="xs">
              {availableModels.length > 4 ? <SearchBox size="sm" surface="subtle" value={modelFilter} placeholder={t(TERMINAL_COPY.modelSearchPlaceholder)} onChange={setModelFilter} /> : null}
              <div className="flex-row-sm" data-testid="terminal-model-picker">
                <div className="flex-1 min-w-0">
                  <Select
                    size="md" inline={inline} disabled={submitting} value={modelChoice} popoverClassName="helmx-select-popover-wide"
                    options={modelSelectOptions} onChange={(e) => setSelection({ id: presetId, model: e.target.value })}
                  />
                </div>
                <IconButton variant="secondary" size="md" icon="refresh-cw" pending={modelsReq.loading} disabled={submitting || !nodeId} label={t(TERMINAL_COPY.refreshModels)} onClick={modelsReq.refresh} />
              </div>
              {modelChoice === MODEL_CUSTOM_SENTINEL ? <Input mono size="md" value={customModel} disabled={submitting} placeholder={t(TERMINAL_COPY.modelCustomPlaceholder)} onChange={(e) => setCustomModel(e.target.value)} /> : null}
              {modelsReq.loading ? (
                <HelperText>{t(TERMINAL_COPY.loadingModels)}</HelperText>
              ) : modelsReq.error || (modelsResult !== null && !modelsResult.probed) ? (
                <HelperText>{t(TERMINAL_COPY.modelsStaticFallback)}{modelDiagnostic ? ` · ${modelDiagnostic}` : ''}</HelperText>
              ) : null}
            </Stack>
          </Field>
        ) : null}

        <Field label={t(TERMINAL_COPY.fieldEnv)} hint={t(TERMINAL_COPY.fieldEnvHint)}>
          <Textarea mono rows={3} value={envText} disabled={submitting} placeholder={t(TERMINAL_COPY.fieldEnvPlaceholder)} onChange={(e) => setEnvText(e.target.value)} />
        </Field>

        <Field label={t(TERMINAL_COPY.fieldTitle)}>
          <Input value={title} disabled={submitting} placeholder={t(TERMINAL_COPY.fieldTitlePlaceholder)} onChange={(e) => setTitle(e.target.value)} />
        </Field>
      </Stack>
    </ModalDialog>
  )
}

// PresetManagerDialog

interface PresetDraft {
  id: string; name: string; icon: string; command: string; argsText: string; probeBinary: string
  statusStrategy: TerminalStatusStrategy; blockedPatternsText: string; workingPatternsText: string
  modelFlag: string; defaultModel: string; modelsText: string; envText: string; isNew: boolean; builtin: boolean
}

const emptyPresetDraft = (): PresetDraft => ({
  id: '', name: '', icon: 'terminal', command: '', argsText: '', probeBinary: '', statusStrategy: 'agent-heuristic',
  blockedPatternsText: '', workingPatternsText: '', modelFlag: '', defaultModel: '', modelsText: '', envText: '', isNew: true, builtin: false,
})

const presetToDraft = (p: TerminalPreset): PresetDraft => ({
  ...emptyPresetDraft(), id: p.id, name: p.name, icon: p.icon ?? 'terminal', probeBinary: p.probeBinary ?? '',
  statusStrategy: p.statusStrategy ?? 'shell', blockedPatternsText: (p.blockedPatterns ?? []).join('\n'),
  workingPatternsText: (p.workingPatterns ?? []).join('\n'), modelFlag: p.modelFlag ?? '', defaultModel: p.defaultModel ?? '',
  modelsText: formatPresetModelsText(p.models), isNew: false, builtin: p.builtin === true,
})

export interface PresetManagerDialogProps { open: boolean; inline?: boolean; presets: readonly TerminalPreset[]; onClose: () => void }

export function PresetManagerDialog({ open, inline, presets, onClose }: PresetManagerDialogProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const [draft, setDraft] = useState<PresetDraft | null>(null)
  const [baseline, setBaseline] = useState<PresetDraft | null>(null)
  const [discard, setDiscard] = useState<'editor' | 'dialog'>()
  const current = draft && presets.find(p => p.id === draft.id.trim())
  const stale = draft && !draft.isNew && (!current || JSON.stringify(presetToDraft(current)) !== JSON.stringify(baseline))
  const duplicate = draft?.isNew && current !== undefined
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(baseline)
  const write = usePluginAction({ formatError: formatErrorMessage, onError: message => setError(message) })
  const saving = write.pendingKey === 'preset_save', deleting = write.pendingKey === 'preset_delete'
  const [error, setError] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const presetFormRef = useRef<HTMLDivElement | null>(null)

  const startEditing = (initial: PresetDraft | null) => {
    setBaseline(initial); setDraft(initial); setError(null); setConfirmDeleteId(null); setDiscard(undefined)
  }
  const requestClose = (scope: 'editor' | 'dialog') => {
    if (write.pending) return
    if (dirty) setDiscard(scope)
    else if (scope === 'dialog') onClose()
    else startEditing(null)
  }
  useEffect(() => { if (!open) startEditing(null) }, [open])

  const draftModeKey = draft === null ? null : draft.isNew ? 'new' : `edit:${draft.id}`
  useEffect(() => {
    if (!open || draftModeKey === null) return
    presetFormRef.current
      ?.querySelector<HTMLElement>('input:not([type="hidden"]):not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly]), [role="combobox"]:not([disabled])')
      ?.focus({ preventScroll: true })
  }, [open, draftModeKey])

  const patch = <K extends keyof PresetDraft>(key: K, value: PresetDraft[K]): void => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev))
  }

  const canSave = !!draft && dirty && !duplicate && !stale && !write.pending && !!draft.id.trim() && !!draft.name.trim()
  const handleSave = async (): Promise<void> => {
    if (!draft || !canSave) return
    const parsedEnv = parseEnvText(draft.envText)
    if (!parsedEnv.ok) { setError(formatEnvTextError(parsedEnv.error, locale)); return }
    const parsedModels = parsePresetModelsText(draft.modelsText)
    if (!parsedModels.ok) { setError(formatLineTextError(parsedModels.error, locale, TERMINAL_COPY.presetModelsInvalid)); return }
    setError(null)
    const payload: Record<string, unknown> = { id: draft.id.trim(), name: draft.name.trim(), statusStrategy: draft.statusStrategy }
    for (const k of ['icon', 'command', 'probeBinary', 'modelFlag', 'defaultModel'] as const) {
      if (draft[k].trim()) payload[k] = draft[k].trim()
    }
    for (const [field, outKey] of [['argsText', 'args'], ['blockedPatternsText', 'blockedPatterns'], ['workingPatternsText', 'workingPatterns']] as const) {
      const list = splitTrimmedLines(draft[field])
      if (list.length) payload[outKey] = list
    }
    if (parsedModels.models.length) payload['models'] = parsedModels.models
    if (Object.keys(parsedEnv.env).length) payload['env'] = parsedEnv.env
    await write.run('preset_save', payload, { onSuccess: () => setDraft(null) })
  }

  const handleConfirmDelete = async () => {
    if (!confirmDeleteId || stale || write.pending) return
    setError(null)
    await write.run('preset_delete', { id: confirmDeleteId }, { onSuccess: () => {
      if (draft?.id === confirmDeleteId) setDraft(null)
      setConfirmDeleteId(null)
    } })
  }

  const textField = (key: 'id' | 'name' | 'command' | 'probeBinary' | 'modelFlag' | 'defaultModel', label: string, placeholder: string, opts?: { mono?: boolean; required?: boolean; disabled?: boolean }): ReactNode =>
    draft && (
      <Field label={label} required={opts?.required}>
        <Input mono={opts?.mono} value={draft[key]} disabled={opts?.disabled || write.pending} placeholder={placeholder} onChange={(e) => patch(key, e.target.value)} />
      </Field>
    )
  const areaField = (key: 'argsText' | 'envText' | 'modelsText' | 'blockedPatternsText' | 'workingPatternsText', label: string, placeholder: string, rows: number, opts?: { mono?: boolean; hint?: string }): ReactNode =>
    draft && (
      <Field label={label} hint={opts?.hint}>
        <Textarea mono={opts?.mono} rows={rows} value={draft[key]} disabled={write.pending} placeholder={placeholder} onChange={(e) => patch(key, e.target.value)} />
      </Field>
    )

  return (
    <>
      <ModalDialog size="lg"
        open={open} onClose={() => requestClose('dialog')} inline={inline} closeWatcher={false} initialFocus="first-field"
        dirty={dirty} closeDisabled={write.pending}
        onSubmit={draft ? () => { if (canSave) void handleSave() } : undefined}
        onEscapeKeyDown={(event) => { if (draft) { event.preventDefault(); requestClose('editor') } }}
        title={draft === null ? t(TERMINAL_COPY.managePresets) : draft.isNew ? t(TERMINAL_COPY.newPreset) : baseline?.name || t(TERMINAL_COPY.editPreset)}
        meta={draft !== null && !draft.isNew ? <MonoId value={draft.id} /> : undefined}
        footer={
          draft !== null ? (
            <EditorActions
              remove={!draft.isNew && !draft.builtin && !stale ? {
                label: t(TERMINAL_COPY.delete), onClick: () => setConfirmDeleteId(draft.id), pending: deleting,
              } : undefined}
              onCancel={() => requestClose('editor')} cancelLabel={t(TERMINAL_COPY.cancel)}
              onSave={() => void handleSave()} saveLabel={t(TERMINAL_COPY.save)} saveDisabled={!canSave} saving={saving}
            />
          ) : (
            <TerminalDialogFooter onCancel={onClose} primaryLabel={t(TERMINAL_COPY.newPreset)} primaryIcon="plus" onPrimary={() => startEditing(emptyPresetDraft())} />
          )
        }
      >
        <Stack gap="md">
          {error !== null ? <Callout tone="err"><span>{error}</span></Callout> : null}
          {draft === null ? (
            <List density="compact" label={t(TERMINAL_COPY.presets)}>
              {presets.map((preset) => (
                <ListRow
                  key={preset.id} leading={<HelmxIcon name={resolvePresetIcon(preset.id, presets)} size={14} />}
                  title={preset.name} meta={<span className="mono">{preset.id}{preset.probeBinary ? ` · probe:${preset.probeBinary}` : ''}</span>}
                  trailing={<Badge tone={preset.builtin ? 'neutral' : 'accent'}>{t(preset.builtin ? TERMINAL_COPY.builtinTag : TERMINAL_COPY.customTag)}</Badge>}
                  onSelect={() => startEditing(presetToDraft(preset))}
                />
              ))}
            </List>
          ) : (
            <Stack ref={presetFormRef} gap="md">
              {stale && <Callout tone="warn"><span role="alert">{t(TERMINAL_COPY.presetConflict)}</span></Callout>}
              {duplicate && <Callout tone="err"><span role="alert">{t(TERMINAL_COPY.presetDuplicate)}</span></Callout>}
              <Card variant="subtle">
                <Stack gap="md">
                  {textField('id', t(TERMINAL_COPY.presetId), 'my-cli', { mono: true, required: true, disabled: !draft.isNew || saving })}
                  {textField('name', t(TERMINAL_COPY.presetName), 'My CLI Agent', { required: true })}
                  <Field label={t(TERMINAL_COPY.presetIcon)}>
                    <Select value={draft.icon} inline={inline} disabled={write.pending} options={ICON_OPTIONS} onChange={(e) => patch('icon', e.target.value)} />
                  </Field>
                </Stack>
              </Card>
              <Card variant="subtle" title={t(TERMINAL_COPY.presetLaunch)}>
                <Stack gap="md">
                  {textField('command', t(TERMINAL_COPY.presetCommand), 'agy', { mono: true })}
                  {areaField('argsText', t(TERMINAL_COPY.presetArgs), '--flag\nvalue', 3, { mono: true, hint: t(TERMINAL_COPY.presetArgsHint) })}
                  {areaField('envText', t(TERMINAL_COPY.presetEnv), t(TERMINAL_COPY.fieldEnvPlaceholder), 3, { mono: true, hint: t(TERMINAL_COPY.fieldEnvHint) })}
                  {!draft.isNew ? <HelperText>{t(TERMINAL_COPY.presetLaunchKeep)}</HelperText> : null}
                  {textField('probeBinary', t(TERMINAL_COPY.presetProbeBinary), 'agy', { mono: true })}
                </Stack>
              </Card>
              <Card variant="subtle" title={t(TERMINAL_COPY.fieldModel)}>
                <Stack gap="md">
                  {textField('modelFlag', t(TERMINAL_COPY.presetModelFlag), '--model', { mono: true })}
                  {textField('defaultModel', t(TERMINAL_COPY.presetDefaultModel), 'gemini-3-pro', { mono: true })}
                  {areaField('modelsText', t(TERMINAL_COPY.presetModels), t(TERMINAL_COPY.presetModelsPlaceholder), 3, { mono: true, hint: t(TERMINAL_COPY.presetModelsHint) })}
                </Stack>
              </Card>
              <Card variant="subtle" title={t(TERMINAL_COPY.presetStatus)}>
                <Stack gap="md">
                  <Field label={t(TERMINAL_COPY.presetStrategy)}>
                    <Select value={draft.statusStrategy} inline={inline} disabled={write.pending} options={STRATEGY_OPTIONS} onChange={(e) => patch('statusStrategy', e.target.value as TerminalStatusStrategy)} />
                  </Field>
                  {areaField('blockedPatternsText', t(TERMINAL_COPY.presetBlockedPatterns), 'Do you want to proceed?', 2)}
                  {areaField('workingPatternsText', t(TERMINAL_COPY.presetWorkingPatterns), 'esc to interrupt', 2, { hint: t(TERMINAL_COPY.presetWorkingPatternsHint) })}
                </Stack>
              </Card>
            </Stack>
          )}
        </Stack>
      </ModalDialog>
      <ConfirmDialog open={!!discard} inline={inline} danger onOpenChange={next => { if (!next) setDiscard(undefined) }}
        title={t(TERMINAL_COPY.discardTitle)} confirmText={t(TERMINAL_COPY.discard)}
        onConfirm={() => discard === 'dialog' ? onClose() : startEditing(null)} />
      <ConfirmDialog
          open={confirmDeleteId !== null && !stale} onOpenChange={(nextOpen) => !nextOpen && setConfirmDeleteId(null)}
          title={t(TERMINAL_COPY.deletePresetTitle)} description={baseline ? `${baseline.name} (${baseline.id})` : undefined}
          confirmText={t(TERMINAL_COPY.delete)} cancelText={t(TERMINAL_COPY.cancel)}
          danger pending={deleting} inline={inline} onConfirm={() => void handleConfirmDelete()} onCancel={() => setConfirmDeleteId(null)}
        />
    </>
  )
}
