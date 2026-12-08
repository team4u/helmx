/**
 * Right-side drawers (`520~560px` Quiet Surface `<DetailDrawer>`) for `builtin:terminal`:
 * - `CreateTerminalDrawer`: Node Radix `<Select>`, `<DirectoryInput nodeId={...} />`,
 *   auto-probed Preset picker showing node-installed availability, optional custom title and
 *   optional `KEY=VALUE` startup environment variables.
 * - `PresetManagerDrawer`: Full CRUD for custom CLI presets (`preset_save` / `preset_delete`),
 *   including `KEY=VALUE` preset environment variables and a static `model-id | label` model
 *   list, gated with `<ConfirmDialog danger />`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  Card,
  ConfirmDialog,
  DetailDrawer,
  Field,
  HelperText,
  HelmxIcon,
  IconButton,
  Input,
  List,
  ListRow,
  LoadingState,
  MonoId,
  SearchBox,
  Select,
  Stack,
  Textarea,
  ToggleChip,
  ToggleChipGroup,
  usePersistedState,
  type SelectOption,
} from '@helmx/ui'
import {
  DirectoryInput,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  formatEnvTextError,
  formatErrorMessage,
  formatLineTextError,
  formatPresetModelsText,
  formatTmuxVersionBadge,
  parseEnvText,
  parsePersistedRecentCwds,
  parsePresetModelsResult,
  parsePresetModelsText,
  parseProbeNodeResult,
  recordRecentCwd,
  resolvePresetIcon,
  type TerminalCreateInput,
  type TerminalCreateResult,
  type TerminalPreset,
  type TerminalPresetModelsResult,
  type TerminalPresetStatusStrategy,
  type TerminalProbeNodeResult,
} from './types.ts'

const MODEL_DEFAULT_SENTINEL = '__default__'
const MODEL_CUSTOM_SENTINEL = '__custom__'
const PROBE_CACHE_TTL_MS = 30_000
const nodeProbeCache = new Map<string, { result: TerminalProbeNodeResult; expiresAt: number }>()

// ---------------------------------------------------------------------------
// CreateTerminalDrawer
// ---------------------------------------------------------------------------

export interface CreateTerminalDrawerProps {
  open: boolean
  inline?: boolean
  nodes: HostNodesSlice | undefined
  presets: readonly TerminalPreset[]
  initialNodeId?: string
  initialCwd?: string
  conversationId?: number
  onClose: () => void
  onCreated: (terminalId: string) => void
}

export function CreateTerminalDrawer({
  open,
  inline,
  nodes,
  presets,
  initialNodeId,
  initialCwd,
  conversationId,
  onClose,
  onCreated,
}: CreateTerminalDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const defaultNodeId = useMemo(() => {
    if (initialNodeId && initialNodeId.trim() !== '') return initialNodeId
    const onlineLocal = nodes?.find((n) => n.id === 'local' && n.online)
    if (onlineLocal) return onlineLocal.id
    const firstOnline = nodes?.find((n) => n.online)
    return firstOnline?.id ?? nodes?.[0]?.id ?? 'local'
  }, [initialNodeId, nodes])

  const [nodeId, setNodeId] = useState(defaultNodeId)
  const [cwd, setCwd] = useState(initialCwd ?? '')
  const [presetId, setPresetId] = useState(presets[0]?.id ?? 'shell')
  const [modelChoice, setModelChoice] = useState<string>(MODEL_DEFAULT_SENTINEL)
  const [customModel, setCustomModel] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsResult, setModelsResult] = useState<TerminalPresetModelsResult | null>(null)
  const [title, setTitle] = useState('')
  const [envText, setEnvText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<TerminalProbeNodeResult | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [recentCwds, setRecentCwds] = usePersistedState<Record<string, string[]>>(
    'recent-cwds',
    {},
    {
      tier: 'local',
      parse: parsePersistedRecentCwds,
    },
  )

  const prevOpenRef = useRef(false)
  const openingTargetNodeRef = useRef<string | null>(null)
  const probeReqSeqRef = useRef(0)
  const modelsReqSeqRef = useRef(0)
  const userTouchedModelRef = useRef(false)

  const selectedPreset = useMemo(
    () => presets.find((p) => p.id === presetId),
    [presets, presetId],
  )
  const hasModelFlag = Boolean(
    selectedPreset?.modelFlag && selectedPreset.modelFlag.trim() !== '',
  )

  // Reset form fields strictly on the closed -> open transition so selecting a preset
  // or receiving catalog updates never wipes the user's nodeId, cwd, or title.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened) return
    const firstPreset = presets[0]
    openingTargetNodeRef.current = defaultNodeId
    setNodeId(defaultNodeId)
    setCwd(initialCwd ?? '')
    setTitle('')
    setEnvText('')
    setSubmitError(null)
    setPresetId(firstPreset?.id ?? 'shell')
    setModelChoice(firstPreset?.defaultModel ?? MODEL_DEFAULT_SENTINEL)
    setCustomModel('')
    setModelFilter('')
    setModelsResult(null)
    setProbeResult(null)
    setProbeError(null)
    userTouchedModelRef.current = false
  }, [open, defaultNodeId, initialCwd, presets])

  // Keep presetId valid if the presets list changes while open, without resetting other fields.
  useEffect(() => {
    if (!open || presets.length === 0) return
    if (!presets.some((p) => p.id === presetId)) {
      setPresetId(presets[0]!.id)
    }
  }, [open, presets, presetId])

  const loadPresetModels = useCallback(
    async (targetPresetId: string, targetNodeId: string, refresh: boolean): Promise<void> => {
      const seq = ++modelsReqSeqRef.current
      setModelsLoading(true)
      try {
        const raw = await ctx.callAction('preset_models', {
          presetId: targetPresetId,
          ...(targetNodeId !== '' ? { nodeId: targetNodeId } : {}),
          ...(refresh ? { refresh: true } : {}),
        })
        if (seq !== modelsReqSeqRef.current) return
        const parsed = parsePresetModelsResult(targetPresetId, raw)
        setModelsResult(parsed)
        if (!userTouchedModelRef.current && parsed.defaultModel) {
          setModelChoice(parsed.defaultModel)
        }
      } catch (err) {
        if (seq !== modelsReqSeqRef.current) return
        setModelsResult({
          presetId: targetPresetId,
          supported: true,
          probed: false,
          probeReason: formatErrorMessage(err),
          items: [],
        })
      } finally {
        if (seq === modelsReqSeqRef.current) {
          setModelsLoading(false)
        }
      }
    },
    [ctx],
  )

  // Probe live CLI models whenever an eligible preset & node are active.
  useEffect(() => {
    if (!open || !hasModelFlag || !nodeId) {
      modelsReqSeqRef.current += 1
      setModelsLoading(false)
      setModelsResult(null)
      return
    }
    void loadPresetModels(presetId, nodeId, false)
  }, [open, hasModelFlag, presetId, nodeId, loadPresetModels])

  const runProbe = useCallback(
    async (targetNodeId: string, force = false): Promise<void> => {
      if (!targetNodeId) return
      const seq = ++probeReqSeqRef.current
      if (!force) {
        const cached = nodeProbeCache.get(targetNodeId)
        if (cached && cached.expiresAt > Date.now()) {
          setProbeResult(cached.result)
          setProbeError(null)
          setProbing(false)
          return
        }
      }
      setProbing(true)
      setProbeResult(null)
      setProbeError(null)
      try {
        const raw = await ctx.callAction('probe_node', {
          nodeId: targetNodeId,
          ...(force ? { refresh: true } : {}),
        })
        if (seq !== probeReqSeqRef.current) return
        const parsed = parseProbeNodeResult(targetNodeId, raw)
        // Only cache positive tmux probes so transient failures or freshly installed tmux
        // never stay pinned behind the 30s client cache.
        if (parsed.supported && parsed.tmuxAvailable) {
          nodeProbeCache.set(targetNodeId, {
            result: parsed,
            expiresAt: Date.now() + PROBE_CACHE_TTL_MS,
          })
        } else {
          nodeProbeCache.delete(targetNodeId)
        }
        setProbeResult(parsed)
      } catch (err) {
        if (seq !== probeReqSeqRef.current) return
        setProbeResult(null)
        setProbeError(formatErrorMessage(err))
      } finally {
        if (seq === probeReqSeqRef.current) {
          setProbing(false)
        }
      }
    },
    [ctx],
  )

  useEffect(() => {
    if (!open || !nodeId) {
      openingTargetNodeRef.current = null
      probeReqSeqRef.current += 1
      setProbing(false)
      return
    }
    if (openingTargetNodeRef.current !== null) {
      if (nodeId !== openingTargetNodeRef.current) return
      openingTargetNodeRef.current = null
    }
    void runProbe(nodeId)
  }, [open, nodeId, runProbe])

  const nodeOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = []
    if (nodes !== undefined) {
      for (const n of nodes) {
        opts.push({
          value: n.id,
          label: n.hostname || (n.id === 'local' ? t(TERMINAL_COPY.localNode) : n.id),
          icon: n.id === 'local' ? 'laptop' : 'server',
          meta: n.online ? t(TERMINAL_COPY.online) : t(TERMINAL_COPY.offline),
        })
      }
    }
    if (nodeId !== '' && !opts.some((o) => o.value === nodeId)) {
      opts.unshift({
        value: nodeId,
        label: nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId,
        icon: nodeId === 'local' ? 'laptop' : 'server',
      })
    }
    return opts
  }, [nodes, nodeId, t])

  const probeAvailabilityByPreset = useMemo(() => {
    const map = new Map<string, boolean>()
    if (probeResult) {
      for (const p of probeResult.presets) {
        map.set(p.id, p.available)
      }
    }
    return map
  }, [probeResult])

  const availableModels = useMemo(() => {
    const byId = new Map<string, { id: string; label: string; source: 'static' | 'cli' }>()
    if (modelsResult && modelsResult.presetId === presetId && modelsResult.items.length > 0) {
      for (const item of modelsResult.items) {
        byId.set(item.id, item)
      }
    }
    if (selectedPreset?.models) {
      for (const m of selectedPreset.models) {
        if (!byId.has(m.id)) {
          byId.set(m.id, { id: m.id, label: m.label, source: m.source ?? 'static' })
        }
      }
    }
    return Array.from(byId.values())
  }, [modelsResult, presetId, selectedPreset])

  const modelSelectOptions = useMemo<SelectOption<string>[]>(() => {
    const q = modelFilter.trim().toLowerCase()
    const filtered =
      q === ''
        ? availableModels
        : availableModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.label.toLowerCase().includes(q) ||
              m.id === modelChoice,
          )
    const opts: SelectOption<string>[] = [
      { value: MODEL_DEFAULT_SENTINEL, label: t(TERMINAL_COPY.modelDefault) },
      ...filtered.map((m) => ({
        value: m.id,
        label: m.label,
        meta:
          m.source === 'cli'
            ? t(TERMINAL_COPY.modelsLiveSource)
            : t(TERMINAL_COPY.modelsStaticSource),
      })),
      { value: MODEL_CUSTOM_SENTINEL, label: t(TERMINAL_COPY.modelCustom) },
    ]
    if (
      modelChoice !== MODEL_DEFAULT_SENTINEL &&
      modelChoice !== MODEL_CUSTOM_SENTINEL &&
      !opts.some((o) => o.value === modelChoice)
    ) {
      opts.splice(1, 0, { value: modelChoice, label: modelChoice })
    }
    return opts
  }, [availableModels, modelFilter, modelChoice, t])

  const resolvedModel = useMemo(() => {
    if (!hasModelFlag) return ''
    if (modelChoice === MODEL_CUSTOM_SENTINEL) return customModel.trim()
    if (modelChoice === MODEL_DEFAULT_SENTINEL) return ''
    return modelChoice.trim()
  }, [hasModelFlag, modelChoice, customModel])

  const nodeBlocked = probeResult !== null && (!probeResult.supported || !probeResult.tmuxAvailable)
  const canCreate = !submitting && nodeId.trim() !== '' && cwd.trim() !== '' && !nodeBlocked

  const handleSubmit = async (): Promise<void> => {
    if (!canCreate) return
    // Malformed env lines block submission instead of being dropped; the server still owns
    // variable-name / reserved-key validation and reports it through `formatErrorMessage`.
    const parsedEnv = parseEnvText(envText)
    if (!parsedEnv.ok) {
      setSubmitError(formatEnvTextError(parsedEnv.error, locale))
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const payload: TerminalCreateInput = {
        nodeId: nodeId.trim(),
        cwd: cwd.trim(),
        presetId,
        ...(resolvedModel !== '' ? { model: resolvedModel } : {}),
        ...(title.trim() !== '' ? { title: title.trim() } : {}),
        ...(Object.keys(parsedEnv.env).length > 0 ? { env: parsedEnv.env } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        requestId: `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      }
      const res = (await ctx.callAction('create', payload)) as TerminalCreateResult
      setRecentCwds((prev) => recordRecentCwd(prev, payload.nodeId, payload.cwd))
      const createdId = res?.item?.id ?? res?.terminal?.id ?? res?.id ?? ''
      if (createdId !== '') {
        onCreated(createdId)
      } else {
        onClose()
      }
    } catch (err) {
      setSubmitError(formatErrorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canCreate) {
      event.preventDefault()
      void handleSubmit()
    }
  }

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      initialFocus="first-field"
      title={t(TERMINAL_COPY.newTerminal)}
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" disabled={submitting} onClick={onClose}>
            {t(TERMINAL_COPY.cancel)}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="terminal"
            pending={submitting}
            disabled={!canCreate}
            onClick={() => void handleSubmit()}
          >
            {t(TERMINAL_COPY.create)}
          </Button>
        </>
      }
    >
      <div onKeyDown={handleKeyDown}>
        <Stack gap="md">
          {submitError !== null ? (
            <Callout tone="err">
              <span>{submitError}</span>
            </Callout>
          ) : null}

          <Field label={t(TERMINAL_COPY.fieldNode)} required>
            <Select
              value={nodeId}
              inline={inline}
              disabled={nodes === undefined || submitting}
              placeholder={t(TERMINAL_COPY.fieldNodePlaceholder)}
              options={nodeOptions}
              onChange={(e) => setNodeId(e.target.value)}
            />
          </Field>

          {probing ? (
            <LoadingState label={t(TERMINAL_COPY.probingNode)} />
          ) : probeError !== null ? (
            <Callout tone="warn">
              <Stack gap="xs">
                <span>{probeError}</span>
                <div>
                  <Button
                    variant="inline"
                    size="xs"
                    icon="refresh-cw"
                    onClick={() => void runProbe(nodeId, true)}
                  >
                    {t(TERMINAL_COPY.reprobe)}
                  </Button>
                </div>
              </Stack>
            </Callout>
          ) : nodeBlocked ? (
            <Callout tone="err" title={t(TERMINAL_COPY.tmuxUnavailable)}>
              <Stack gap="xs">
                <span>{probeResult?.reason ?? t(TERMINAL_COPY.nodeUnsupported)}</span>
                {probeResult?.installHint ? (
                  <span className="mono">{probeResult.installHint}</span>
                ) : null}
                <div>
                  <Button
                    variant="inline"
                    size="xs"
                    icon="refresh-cw"
                    onClick={() => void runProbe(nodeId, true)}
                  >
                    {t(TERMINAL_COPY.reprobe)}
                  </Button>
                </div>
              </Stack>
            </Callout>
          ) : probeResult !== null ? (
            <div className="term-probe-summary">
              <Badge tone="ok" icon="check-circle">
                {probeResult.tmuxVersion
                  ? formatTmuxVersionBadge(probeResult.tmuxVersion)
                  : t(TERMINAL_COPY.tmuxReady)}
              </Badge>
              {probeResult.platform ? (
                <Badge tone="neutral" mono>
                  {probeResult.platform}
                </Badge>
              ) : null}
            </div>
          ) : null}

          <Field label={t(TERMINAL_COPY.fieldCwd)} required>
            <Stack gap="xs">
              <DirectoryInput
                nodeId={nodeId}
                value={cwd}
                onChange={setCwd}
                placeholder={t(TERMINAL_COPY.fieldCwdPlaceholder)}
                disabled={submitting}
                inline={inline}
                locale={locale}
                resetKey={nodeId}
              />
              {(recentCwds[nodeId]?.length ?? 0) > 0 ? (
                <div className="term-recent-cwds" data-testid="terminal-recent-cwds">
                  <span className="term-recent-cwds-label">
                    {t(TERMINAL_COPY.recentDirectories)}
                  </span>
                  <ToggleChipGroup label={t(TERMINAL_COPY.recentDirectories)}>
                    {recentCwds[nodeId]!.map((dir) => (
                      <ToggleChip
                        key={dir}
                        mono
                        icon="folder"
                        selected={cwd.trim() === dir}
                        disabled={submitting}
                        title={dir}
                        onClick={() => setCwd(dir)}
                      >
                        {dir}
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
                const unavailable =
                  preset.probeBinary !== undefined && probed === false
                return (
                  <ListRow
                    key={preset.id}
                    selected={isSelected}
                    leading={
                      <HelmxIcon name={resolvePresetIcon(preset.id, presets)} size={14} />
                    }
                    title={preset.name}
                    meta={
                      <span className="mono">{preset.id}</span>
                    }
                    trailing={
                      preset.probeBinary !== undefined && probed !== undefined ? (
                        <Badge tone={probed ? 'ok' : 'warn'}>
                          {probed
                            ? t(TERMINAL_COPY.presetInstalled)
                            : t(TERMINAL_COPY.presetNotFound)}
                        </Badge>
                      ) : preset.builtin ? (
                        <Badge tone="neutral">{t(TERMINAL_COPY.builtinTag)}</Badge>
                      ) : undefined
                    }
                    onSelect={() => {
                      if (submitting) return
                      setPresetId(preset.id)
                      userTouchedModelRef.current = false
                      setModelChoice(preset.defaultModel ?? MODEL_DEFAULT_SENTINEL)
                      setCustomModel('')
                      setModelFilter('')
                    }}
                    tone={unavailable && isSelected ? 'warn' : 'default'}
                  />
                )
              })}
            </List>
          </Field>

          {hasModelFlag ? (
            <Field label={t(TERMINAL_COPY.fieldModel)} htmlFor={false}>
              <Stack gap="xs">
                {availableModels.length > 4 ? (
                  <SearchBox
                    size="sm"
                    surface="subtle"
                    value={modelFilter}
                    placeholder={t(TERMINAL_COPY.modelSearchPlaceholder)}
                    onChange={setModelFilter}
                  />
                ) : null}
                <div className="term-model-row" data-testid="terminal-model-picker">
                  <div className="term-model-select-wrap">
                    <Select
                      size="md"
                      inline={inline}
                      disabled={submitting}
                      value={modelChoice}
                      popoverClassName="helmx-select-popover-wide"
                      options={modelSelectOptions}
                      onChange={(e) => {
                        userTouchedModelRef.current = true
                        setModelChoice(e.target.value)
                      }}
                    />
                  </div>
                  <IconButton
                    variant="secondary"
                    size="md"
                    icon="refresh-cw"
                    pending={modelsLoading}
                    disabled={submitting || !nodeId}
                    label={t(TERMINAL_COPY.refreshModels)}
                    onClick={() => void loadPresetModels(presetId, nodeId, true)}
                  />
                </div>
                {modelChoice === MODEL_CUSTOM_SENTINEL ? (
                  <Input
                    mono
                    size="md"
                    value={customModel}
                    disabled={submitting}
                    placeholder={t(TERMINAL_COPY.modelCustomPlaceholder)}
                    onChange={(e) => setCustomModel(e.target.value)}
                  />
                ) : null}
                {modelsLoading ? (
                  <HelperText>{t(TERMINAL_COPY.loadingModels)}</HelperText>
                ) : modelsResult !== null && !modelsResult.probed ? (
                  <HelperText>
                    {t(TERMINAL_COPY.modelsStaticFallback)}
                    {modelsResult.probeReason ? ` · ${modelsResult.probeReason}` : ''}
                  </HelperText>
                ) : null}
              </Stack>
            </Field>
          ) : null}

          <Field label={t(TERMINAL_COPY.fieldEnv)} hint={t(TERMINAL_COPY.fieldEnvHint)}>
            <Textarea
              mono
              rows={3}
              value={envText}
              disabled={submitting}
              placeholder={t(TERMINAL_COPY.fieldEnvPlaceholder)}
              onChange={(e) => setEnvText(e.target.value)}
            />
          </Field>

          <Field label={t(TERMINAL_COPY.fieldTitle)}>
            <Input
              value={title}
              disabled={submitting}
              placeholder={t(TERMINAL_COPY.fieldTitlePlaceholder)}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
        </Stack>
      </div>
    </DetailDrawer>
  )
}

// ---------------------------------------------------------------------------
// PresetManagerDrawer
// ---------------------------------------------------------------------------

interface PresetDraft {
  id: string
  name: string
  icon: string
  command: string
  argsText: string
  probeBinary: string
  statusStrategy: TerminalPresetStatusStrategy
  blockedPatternsText: string
  workingPatternsText: string
  modelFlag: string
  defaultModel: string
  modelsText: string
  envText: string
  isNew: boolean
  builtin: boolean
}

function emptyPresetDraft(): PresetDraft {
  return {
    id: '',
    name: '',
    icon: 'terminal',
    command: '',
    argsText: '',
    probeBinary: '',
    statusStrategy: 'agent-heuristic',
    blockedPatternsText: '',
    workingPatternsText: '',
    modelFlag: '',
    defaultModel: '',
    modelsText: '',
    envText: '',
    isNew: true,
    builtin: false,
  }
}

function presetToDraft(preset: TerminalPreset): PresetDraft {
  // Launch configuration is private (never projected to the client): the editor opens blank and
  // saving without re-entering keeps the stored command / arguments.
  return {
    id: preset.id,
    name: preset.name,
    icon: preset.icon ?? 'terminal',
    command: '',
    argsText: '',
    probeBinary: preset.probeBinary ?? '',
    statusStrategy: preset.statusStrategy ?? 'shell',
    blockedPatternsText: (preset.blockedPatterns ?? []).join('\n'),
    workingPatternsText: (preset.workingPatterns ?? []).join('\n'),
    modelFlag: preset.modelFlag ?? '',
    defaultModel: preset.defaultModel ?? '',
    modelsText: formatPresetModelsText(preset.models),
    envText: '',
    isNew: false,
    builtin: preset.builtin === true,
  }
}

export interface PresetManagerDrawerProps {
  open: boolean
  inline?: boolean
  presets: readonly TerminalPreset[]
  onClose: () => void
}

export function PresetManagerDrawer({
  open,
  inline,
  presets,
  onClose,
}: PresetManagerDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const [draft, setDraft] = useState<PresetDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setDraft(null)
      setError(null)
      setConfirmDeleteId(null)
    }
  }, [open])

  const strategyOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: 'shell', label: 'shell' },
      { value: 'agent-hook', label: 'agent-hook' },
      { value: 'agent-heuristic', label: 'agent-heuristic' },
    ],
    [],
  )

  const iconOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: 'terminal', label: 'terminal', icon: 'terminal' },
      { value: 'sparkles', label: 'sparkles', icon: 'sparkles' },
      { value: 'bot', label: 'bot', icon: 'bot' },
      { value: 'code', label: 'code', icon: 'code' },
      { value: 'wrench', label: 'wrench', icon: 'wrench' },
      { value: 'cpu', label: 'cpu', icon: 'cpu' },
    ],
    [],
  )

  const handleSave = async (): Promise<void> => {
    if (!draft) return
    const cleanId = draft.id.trim()
    const cleanName = draft.name.trim()
    if (cleanId === '' || cleanName === '') return
    // Same parser as the create drawer; a malformed line blocks saving instead of being dropped.
    const parsedEnv = parseEnvText(draft.envText)
    if (!parsedEnv.ok) {
      setError(formatEnvTextError(parsedEnv.error, locale))
      return
    }
    // Same contract for the static model list: an empty-id line blocks saving instead of being dropped.
    const parsedModels = parsePresetModelsText(draft.modelsText)
    if (!parsedModels.ok) {
      setError(formatLineTextError(parsedModels.error, locale, TERMINAL_COPY.presetModelsInvalid))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const args = draft.argsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      const blockedPatterns = draft.blockedPatternsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      const workingPatterns = draft.workingPatternsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      await ctx.callAction('preset_save', {
        id: cleanId,
        name: cleanName,
        ...(draft.icon.trim() !== '' ? { icon: draft.icon.trim() } : {}),
        ...(draft.command.trim() !== '' ? { command: draft.command.trim() } : {}),
        ...(args.length > 0 ? { args } : {}),
        ...(draft.probeBinary.trim() !== '' ? { probeBinary: draft.probeBinary.trim() } : {}),
        statusStrategy: draft.statusStrategy,
        ...(blockedPatterns.length > 0 ? { blockedPatterns } : {}),
        ...(workingPatterns.length > 0 ? { workingPatterns } : {}),
        ...(draft.modelFlag.trim() !== '' ? { modelFlag: draft.modelFlag.trim() } : {}),
        ...(draft.defaultModel.trim() !== '' ? { defaultModel: draft.defaultModel.trim() } : {}),
        // `preset_save` is a full overwrite, so omitting `models` clears the list.
        ...(parsedModels.models.length > 0 ? { models: parsedModels.models } : {}),
        ...(Object.keys(parsedEnv.env).length > 0 ? { env: parsedEnv.env } : {}),
      })
      setDraft(null)
    } catch (err) {
      setError(formatErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!confirmDeleteId) return
    setDeleting(true)
    setError(null)
    try {
      await ctx.callAction('preset_delete', { id: confirmDeleteId })
      if (draft?.id === confirmDeleteId) setDraft(null)
      setConfirmDeleteId(null)
    } catch (err) {
      setError(formatErrorMessage(err))
    } finally {
      setDeleting(false)
    }
  }

  const canSave =
    draft !== null &&
    !saving &&
    draft.id.trim() !== '' &&
    draft.name.trim() !== ''

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      title={
        draft === null
          ? t(TERMINAL_COPY.managePresets)
          : draft.isNew
            ? t(TERMINAL_COPY.newPreset)
            : draft.name || t(TERMINAL_COPY.editPreset)
      }
      meta={draft !== null && !draft.isNew ? <MonoId value={draft.id} /> : undefined}
      footer={
        draft !== null ? (
          <>
            {!draft.isNew && !draft.builtin ? (
              <Button
                variant="danger"
                size="sm"
                icon="trash-2"
                disabled={saving || deleting}
                onClick={() => setConfirmDeleteId(draft.id)}
              >
                {t(TERMINAL_COPY.delete)}
              </Button>
            ) : null}
            <div className="flex-1" />
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => {
                setDraft(null)
                setError(null)
              }}
            >
              {t(TERMINAL_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="check"
              pending={saving}
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              {t(TERMINAL_COPY.save)}
            </Button>
          </>
        ) : (
          <>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t(TERMINAL_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              onClick={() => {
                setError(null)
                setDraft(emptyPresetDraft())
              }}
            >
              {t(TERMINAL_COPY.newPreset)}
            </Button>
          </>
        )
      }
      aux={
        <ConfirmDialog
          open={confirmDeleteId !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setConfirmDeleteId(null)
          }}
          title={t(TERMINAL_COPY.delete)}
          description={confirmDeleteId ?? ''}
          confirmText={t(TERMINAL_COPY.delete)}
          cancelText={t(TERMINAL_COPY.cancel)}
          danger
          pending={deleting}
          inline={inline}
          onConfirm={() => void handleConfirmDelete()}
          onCancel={() => setConfirmDeleteId(null)}
        />
      }
    >
      <Stack gap="md">
        {error !== null ? (
          <Callout tone="err">
            <span>{error}</span>
          </Callout>
        ) : null}

        {draft === null ? (
          <List density="compact" label={t(TERMINAL_COPY.presets)}>
            {presets.map((preset) => (
              <ListRow
                key={preset.id}
                leading={
                  <HelmxIcon name={resolvePresetIcon(preset.id, presets)} size={14} />
                }
                title={preset.name}
                meta={
                  <span className="mono">
                    {preset.id}
                    {preset.probeBinary ? ` · probe:${preset.probeBinary}` : ''}
                  </span>
                }
                trailing={
                  <Badge tone={preset.builtin ? 'neutral' : 'accent'}>
                    {preset.builtin ? t(TERMINAL_COPY.builtinTag) : t(TERMINAL_COPY.customTag)}
                  </Badge>
                }
                onSelect={() => {
                  setError(null)
                  setDraft(presetToDraft(preset))
                }}
              />
            ))}
          </List>
        ) : (
          <Card variant="subtle">
            <Stack gap="md">
              <Field label={t(TERMINAL_COPY.presetId)} required>
                <Input
                  mono
                  value={draft.id}
                  disabled={!draft.isNew || saving}
                  placeholder="my-cli"
                  onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetName)} required>
                <Input
                  value={draft.name}
                  disabled={saving}
                  placeholder="My CLI Agent"
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetCommand)}>
                <Input
                  mono
                  value={draft.command}
                  disabled={saving}
                  placeholder="agy"
                  onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetArgs)}>
                <Textarea
                  rows={3}
                  value={draft.argsText}
                  disabled={saving}
                  placeholder="--flag&#10;value"
                  onChange={(e) => setDraft({ ...draft, argsText: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetEnv)} hint={t(TERMINAL_COPY.fieldEnvHint)}>
                <Textarea
                  mono
                  rows={3}
                  value={draft.envText}
                  disabled={saving}
                  placeholder={t(TERMINAL_COPY.fieldEnvPlaceholder)}
                  onChange={(e) => setDraft({ ...draft, envText: e.target.value })}
                />
              </Field>
              {!draft.isNew ? <HelperText>{t(TERMINAL_COPY.presetLaunchKeep)}</HelperText> : null}
              <Field label={t(TERMINAL_COPY.presetProbeBinary)}>
                <Input
                  mono
                  value={draft.probeBinary}
                  disabled={saving}
                  placeholder="agy"
                  onChange={(e) => setDraft({ ...draft, probeBinary: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetModelFlag)}>
                <Input
                  mono
                  value={draft.modelFlag}
                  disabled={saving}
                  placeholder="--model"
                  onChange={(e) => setDraft({ ...draft, modelFlag: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetDefaultModel)}>
                <Input
                  mono
                  value={draft.defaultModel}
                  disabled={saving}
                  placeholder="gemini-3-pro"
                  onChange={(e) => setDraft({ ...draft, defaultModel: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetModels)} hint={t(TERMINAL_COPY.presetModelsHint)}>
                <Textarea
                  mono
                  rows={3}
                  value={draft.modelsText}
                  disabled={saving}
                  placeholder={t(TERMINAL_COPY.presetModelsPlaceholder)}
                  onChange={(e) => setDraft({ ...draft, modelsText: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetStrategy)}>
                <Select
                  value={draft.statusStrategy}
                  inline={inline}
                  disabled={saving}
                  options={strategyOptions}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      statusStrategy: e.target.value as TerminalPresetStatusStrategy,
                    })
                  }
                />
              </Field>
              <Field label="Icon">
                <Select
                  value={draft.icon}
                  inline={inline}
                  disabled={saving}
                  options={iconOptions}
                  onChange={(e) => setDraft({ ...draft, icon: e.target.value })}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetBlockedPatterns)}>
                <Textarea
                  rows={2}
                  value={draft.blockedPatternsText}
                  disabled={saving}
                  placeholder="Do you want to proceed?"
                  onChange={(e) =>
                    setDraft({ ...draft, blockedPatternsText: e.target.value })
                  }
                />
              </Field>
              <Field
                label={t(TERMINAL_COPY.presetWorkingPatterns)}
                hint={t(TERMINAL_COPY.presetWorkingPatternsHint)}
              >
                <Textarea
                  rows={2}
                  value={draft.workingPatternsText}
                  disabled={saving}
                  placeholder="esc to interrupt"
                  onChange={(e) =>
                    setDraft({ ...draft, workingPatternsText: e.target.value })
                  }
                />
              </Field>
            </Stack>
          </Card>
        )}
      </Stack>
    </DetailDrawer>
  )
}
