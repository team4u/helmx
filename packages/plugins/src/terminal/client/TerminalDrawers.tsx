/**
 * Right-side Quiet Surface `<DetailDrawer>` components for `builtin:terminal`:
 * - `TerminalBackendBadges` / `TerminalBackendInstallActions`: shared backend identity badges (tmux /
 *   psmux version, commit, default shell) and the "Ask assistant to install" / "Copy install guide"
 *   quick actions for blocked nodes (consumed by `CreateTerminalDrawer` and `slots.tsx`).
 * - `CreateTerminalDrawer`: Node Radix `<Select>`, `<DirectoryInput>`, auto-probed presets,
 *   live CLI / static model picker, startup env vars, and optional title.
 * - `PresetManagerDrawer`: Full CRUD for custom CLI presets gated with `<ConfirmDialog danger />`.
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
  isImeComposingEvent,
  usePersistedState,
  type SelectOption,
} from '@helmx/ui'
import {
  DirectoryInput,
  useHostProfiles,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import {
  buildBackendInstallPrompt,
  formatBackendCommitLabel,
  formatDefaultShellLabel,
  isProbeBlocked,
  isProbeInstallable,
  normalizeClientWorkspaceCwd,
  resolveBackendBadgeLabel,
  resolveDefaultProfileId,
  resolveIsWindowsNode,
} from './backend-guide.ts'
import {
  TERMINAL_COPY,
  buildProjectWorkspaceSuggestions,
  formatEnvTextError,
  formatErrorMessage,
  formatLineTextError,
  formatPresetModelsText,
  parseEnvText,
  parsePersistedModelByPreset,
  parsePersistedPresetId,
  parsePersistedRecentCwds,
  parsePresetModelsResult,
  parsePresetModelsText,
  parseProbeNodeResult,
  parseRecentWorkspacesResult,
  recordRecentCwd,
  resolvePresetIcon,
  type CreateTerminalInput,
  type TerminalCreateResult,
  type TerminalPreset,
  type TerminalPresetModelsResult,
  type TerminalProbeNodeResult,
  type TerminalRecentWorkspaceItem,
  type TerminalSession,
  type TerminalStatusStrategy,
} from './types.ts'
import { copyTextPreservingFocus } from './clipboard-links.ts'
import { buildNodeDisplayNames } from './live-docs.ts'

const MODEL_DEFAULT_SENTINEL = '__default__'
const MODEL_CUSTOM_SENTINEL = '__custom__'
const PROBE_CACHE_TTL_MS = 30_000
const nodeProbeCache = new Map<string, { result: TerminalProbeNodeResult; expiresAt: number }>()

const STRATEGY_OPTIONS: SelectOption<string>[] = [
  { value: 'shell', label: 'shell' },
  { value: 'agent-hook', label: 'agent-hook' },
  { value: 'agent-heuristic', label: 'agent-heuristic' },
]

const ICON_OPTIONS: SelectOption<string>[] = [
  { value: 'terminal', label: 'terminal', icon: 'terminal' },
  { value: 'sparkles', label: 'sparkles', icon: 'sparkles' },
  { value: 'bot', label: 'bot', icon: 'bot' },
  { value: 'code', label: 'code', icon: 'code' },
  { value: 'wrench', label: 'wrench', icon: 'wrench' },
  { value: 'cpu', label: 'cpu', icon: 'cpu' },
]

function splitTrimmedLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

// ---------------------------------------------------------------------------
// Shared backend status & install-guidance blocks (CreateTerminalDrawer + NodeTerminalsSection)
// ---------------------------------------------------------------------------

/** Backend identity badges: backend + version, commit, default shell, arch and platform (mono, zero emoji). */
export function TerminalBackendBadges({
  probe,
  showPlatform = true,
}: {
  probe: TerminalProbeNodeResult
  showPlatform?: boolean
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const blocked = isProbeBlocked(probe)
  // Identity badges (commit / shell / arch) describe a backend the node actually has; an unsupported
  // platform has none, so only the status badge and the platform are shown — never a stray version hash.
  const showIdentity = probe.capabilities.supported
  const commit = showIdentity ? formatBackendCommitLabel(probe.capabilities.buildCommit) : undefined
  const shell = showIdentity ? formatDefaultShellLabel(probe.capabilities.defaultShell) : undefined
  return (
    <div className="flex-row-sm flex-wrap" data-testid="terminal-backend-badges">
      <Badge tone={blocked ? 'warn' : 'ok'} icon={blocked ? 'alert-triangle' : 'check-circle'} mono={probe.capabilities.available}>
        {resolveBackendBadgeLabel(probe, locale)}
      </Badge>
      {commit !== undefined ? (
        <Badge tone="neutral" mono title={`${probe.capabilities.backend} commit ${probe.capabilities.buildCommit}`}>
          {t(TERMINAL_COPY.backendBuildCommit)} {commit}
        </Badge>
      ) : null}
      {shell !== undefined ? (
        <Badge tone="neutral" mono title={`${t(TERMINAL_COPY.backendDefaultShell)}: ${probe.capabilities.defaultShell}`}>
          {shell}
        </Badge>
      ) : null}
      {showIdentity && probe.capabilities.arch ? (
        <Badge tone="neutral" mono title={t(TERMINAL_COPY.backendArch)}>
          {probe.capabilities.arch}
        </Badge>
      ) : null}
      {showPlatform && probe.capabilities.platform ? (
        <Badge tone="neutral" mono>
          {probe.capabilities.platform}
        </Badge>
      ) : null}
    </div>
  )
}

/**
 * Two quick actions for a blocked backend: "Ask assistant to install" opens a standby conversation bound
 * to the target node with the structured install guide prefilled (idempotent via `dedupeToken`), and
 * "Copy install guide" puts the same guide on the clipboard.
 */
export function TerminalBackendInstallActions({
  nodeId,
  probe,
  onCopied,
}: {
  nodeId: string
  probe: TerminalProbeNodeResult
  onCopied?: () => void
}): ReactNode {
  const ctx = usePluginContext()
  const profiles = useHostProfiles()
  const t = usePluginTranslator()
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleAsk = useCallback(() => {
    const installPrompt = buildBackendInstallPrompt(probe)
    ctx.openAgentStandby(resolveDefaultProfileId(profiles), {
      split: true,
      nodeId,
      appendText: installPrompt,
      dedupeToken: `terminal-install:${nodeId}:${probe.capabilities.backend}:${probe.capabilities.status}`,
    })
  }, [ctx, profiles, nodeId, probe])

  const handleCopy = useCallback(() => {
    void copyTextPreservingFocus(buildBackendInstallPrompt(probe)).then((ok) => {
      setCopied(ok ? 'copied' : 'failed')
      if (ok) onCopied?.()
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopied('idle')
      }, 2000)
    })
  }, [probe, onCopied])

  return (
    <Stack gap="xs">
      <div className="flex-row-sm flex-wrap" data-testid="terminal-backend-install-actions">
        <Button
          variant="secondary"
          size="xs"
          icon="bot"
          disabled={!isProbeInstallable(probe)}
          onClick={handleAsk}
        >
          {t(TERMINAL_COPY.askAssistantInstall)}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          icon={copied === 'copied' ? 'check' : 'copy'}
          disabled={!isProbeInstallable(probe)}
          onClick={handleCopy}
        >
          {copied === 'copied' ? t(TERMINAL_COPY.installGuideCopied) : t(TERMINAL_COPY.copyInstallGuide)}
        </Button>
      </div>
      {copied === 'failed' ? <HelperText>{t(TERMINAL_COPY.installGuideCopyFailed)}</HelperText> : null}
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// CreateTerminalDrawer
// ---------------------------------------------------------------------------

export interface CreateTerminalDrawerProps {
  open: boolean
  inline?: boolean
  nodes: HostNodesSlice | undefined
  presets: readonly TerminalPreset[]
  sessions?: readonly TerminalSession[]
  initialNodeId?: string
  initialCwd?: string
  initialPresetId?: string
  initialModel?: string
  conversationId?: number
  onClose: () => void
  onCreated: (terminalId: string) => void
}

export function CreateTerminalDrawer({
  open,
  inline,
  nodes,
  presets,
  sessions,
  initialNodeId,
  initialCwd,
  initialPresetId,
  initialModel,
  conversationId,
  onClose,
  onCreated,
}: CreateTerminalDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const defaultNodeId = useMemo(() => {
    if (initialNodeId && initialNodeId.trim() !== '') return initialNodeId
    return (
      nodes?.find((n) => n.id === 'local' && n.online)?.id ??
      nodes?.find((n) => n.online)?.id ??
      nodes?.[0]?.id ??
      'local'
    )
  }, [initialNodeId, nodes])

  const [nodeId, setNodeId] = useState(defaultNodeId)
  const [cwd, setCwd] = useState(initialCwd ?? '')
  const [presetId, setPresetId] = useState(presets[0]?.id ?? 'shell')
  const [modelChoice, setModelChoice] = useState(MODEL_DEFAULT_SENTINEL)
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
  const [serverWorkspaces, setServerWorkspaces] = useState<TerminalRecentWorkspaceItem[]>([])
  const [recentCwds, setRecentCwds] = usePersistedState<Record<string, string[]>>(
    'recent-cwds',
    {},
    { tier: 'local', parse: parsePersistedRecentCwds },
  )
  const [lastUsedPresetId, setLastUsedPresetId] = usePersistedState<string>(
    'last-used-preset',
    '',
    { tier: 'local', parse: parsePersistedPresetId },
  )
  const [lastUsedModelByPreset, setLastUsedModelByPreset] = usePersistedState<Record<string, string>>(
    'last-used-model-by-preset',
    {},
    { tier: 'local', parse: parsePersistedModelByPreset },
  )

  const prevOpenRef = useRef(false)
  const openingTargetNodeRef = useRef<string | null>(null)
  const probeReqSeqRef = useRef(0)
  const modelsReqSeqRef = useRef(0)
  const workspacesReqSeqRef = useRef(0)
  const userTouchedModelRef = useRef(false)

  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const hasModelFlag = Boolean(selectedPreset?.modelFlag && selectedPreset.modelFlag.trim() !== '')

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened) return
    const templatePreset =
      initialPresetId !== undefined && initialPresetId.trim() !== ''
        ? presets.find((p) => p.id === initialPresetId.trim())
        : undefined
    const rememberedPreset =
      lastUsedPresetId !== '' ? presets.find((p) => p.id === lastUsedPresetId) : undefined
    const targetPreset = templatePreset ?? rememberedPreset ?? presets[0]
    const resolvedPresetId = targetPreset?.id ?? 'shell'

    let resolvedModelChoice = targetPreset?.defaultModel ?? MODEL_DEFAULT_SENTINEL
    let touchedModel = false
    if (templatePreset !== undefined) {
      resolvedModelChoice =
        initialModel !== undefined && initialModel.trim() !== ''
          ? initialModel.trim()
          : MODEL_DEFAULT_SENTINEL
      touchedModel = true
    } else if (lastUsedModelByPreset[resolvedPresetId] !== undefined) {
      const rememberedModel = lastUsedModelByPreset[resolvedPresetId]!
      resolvedModelChoice = rememberedModel !== '' ? rememberedModel : MODEL_DEFAULT_SENTINEL
      touchedModel = true
    }

    openingTargetNodeRef.current = defaultNodeId
    setNodeId(defaultNodeId)
    setCwd(initialCwd ?? '')
    setTitle('')
    setEnvText('')
    setSubmitError(null)
    setPresetId(resolvedPresetId)
    setModelChoice(resolvedModelChoice)
    setCustomModel('')
    setModelFilter('')
    setModelsResult(null)
    setProbeResult(null)
    setProbeError(null)
    userTouchedModelRef.current = touchedModel
  }, [
    open,
    defaultNodeId,
    initialCwd,
    initialPresetId,
    initialModel,
    presets,
    lastUsedPresetId,
    lastUsedModelByPreset,
  ])

  useEffect(() => {
    if (!open) {
      workspacesReqSeqRef.current += 1
      return
    }
    const seq = ++workspacesReqSeqRef.current
    void ctx
      .callAction('recent_workspaces', { limit: 20 })
      .then((raw) => {
        if (seq === workspacesReqSeqRef.current) {
          setServerWorkspaces(parseRecentWorkspacesResult(raw))
        }
      })
      .catch(() => {})
  }, [open, ctx])

  useEffect(() => {
    if (open && presets.length > 0 && !presets.some((p) => p.id === presetId)) {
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
        if (!userTouchedModelRef.current && parsed.defaultModel) setModelChoice(parsed.defaultModel)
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
        if (seq === modelsReqSeqRef.current) setModelsLoading(false)
      }
    },
    [ctx],
  )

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
        if (parsed.capabilities.supported && parsed.capabilities.available) {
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
        if (seq === probeReqSeqRef.current) setProbing(false)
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
    const opts: SelectOption<string>[] = (nodes ?? []).map((n) => {
      const label = n.id === 'local' ? t(TERMINAL_COPY.localNode) : n.id
      const statusText = n.online ? t(TERMINAL_COPY.online) : t(TERMINAL_COPY.offline)
      const host = n.hostname?.trim() || ''
      const meta = host !== '' && host !== n.id && host !== label
        ? `${host} · ${statusText}`
        : statusText
      return {
        value: n.id,
        label,
        icon: n.id === 'local' ? 'laptop' : 'server',
        meta,
      }
    })
    if (nodeId !== '' && !opts.some((o) => o.value === nodeId)) {
      opts.unshift({
        value: nodeId,
        label: nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId,
        icon: nodeId === 'local' ? 'laptop' : 'server',
      })
    }
    return opts
  }, [nodes, nodeId, t])

  const nodeNames = useMemo(() => buildNodeDisplayNames(nodes, t(TERMINAL_COPY.localNode)), [nodes, t])

  const workspaceChips = useMemo(
    () =>
      buildProjectWorkspaceSuggestions({
        activeNodeId: nodeId,
        serverItems: serverWorkspaces,
        sessions,
        recentCwds,
        nodeNames,
        limit: 12,
      }),
    [nodeId, serverWorkspaces, sessions, recentCwds, nodeNames],
  )

  const probeAvailabilityByPreset = useMemo(() => {
    const map = new Map<string, boolean>()
    for (const p of probeResult?.presets ?? []) map.set(p.id, p.available)
    return map
  }, [probeResult])

  const availableModels = useMemo(() => {
    // `preset_models` (backend static + live CLI probe) first, then the browser preset's own static extras.
    const byId = new Map<string, TerminalPresetModelsResult['items'][number]>()
    if (modelsResult && modelsResult.presetId === presetId) {
      for (const item of modelsResult.items) byId.set(item.id, item)
    }
    for (const m of selectedPreset?.models ?? []) {
      if (!byId.has(m.id)) byId.set(m.id, { id: m.id, label: m.label, source: 'static' })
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
          m.source === 'cli' ? t(TERMINAL_COPY.modelsLiveSource) : t(TERMINAL_COPY.modelsStaticSource),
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

  const resolvedModel = !hasModelFlag
    ? ''
    : modelChoice === MODEL_CUSTOM_SENTINEL
      ? customModel.trim()
      : modelChoice === MODEL_DEFAULT_SENTINEL
        ? ''
        : modelChoice.trim()

  const nodeBlocked = probeResult !== null && isProbeBlocked(probeResult)
  const installable = probeResult !== null && isProbeInstallable(probeResult)
  const canCreate = !submitting && nodeId.trim() !== '' && cwd.trim() !== '' && !nodeBlocked
  // Windows path conventions follow the selected node's host platform, then the probe's platform.
  const isWindowsNode = resolveIsWindowsNode(nodes?.find((n) => n.id === nodeId)?.platform, probeResult)
  const cwdPlaceholder = isWindowsNode ? t(TERMINAL_COPY.fieldCwdPlaceholderWindows) : t(TERMINAL_COPY.fieldCwdPlaceholder)
  const cwdHint = isWindowsNode ? t(TERMINAL_COPY.fieldCwdHintWindows) : t(TERMINAL_COPY.fieldCwdHintPosix)

  const handleSubmit = async (): Promise<void> => {
    if (!canCreate) return
    const parsedEnv = parseEnvText(envText)
    if (!parsedEnv.ok) {
      setSubmitError(formatEnvTextError(parsedEnv.error, locale))
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const payload: CreateTerminalInput = {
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
      setLastUsedPresetId(presetId)
      if (hasModelFlag) {
        setLastUsedModelByPreset((prev) => ({ ...prev, [presetId]: resolvedModel }))
      }
      const createdId = res.item.id
      if (createdId !== '') onCreated(createdId)
      else onClose()
    } catch (err) {
      setSubmitError(formatErrorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposingEvent(event)) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter' && canCreate) {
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
          ) : nodeBlocked && probeResult !== null ? (
            <div data-testid="terminal-backend-blocked">
              <Callout tone="err" title={t(TERMINAL_COPY.installBlockedTitle)}>
                <Stack gap="xs">
                  {/* Install guidance only makes sense when the platform is supported and the backend is
                      missing / incompatible; an unsupported platform or a failed probe just reports why. */}
                  {installable ? (
                    <span>
                      {probeResult.capabilities.backend === 'psmux'
                        ? t(TERMINAL_COPY.installBlockedDescPsmux)
                        : t(TERMINAL_COPY.installBlockedDescTmux)}
                    </span>
                  ) : null}
                  <TerminalBackendBadges probe={probeResult} />
                  <span className="term-backend-diagnostic">
                    {probeResult.capabilities.errorMessage ?? t(TERMINAL_COPY.nodeUnsupported)}
                  </span>
                  {installable && probeResult.capabilities.installHint ? (
                    <HelperText>{probeResult.capabilities.installHint}</HelperText>
                  ) : null}
                  {installable ? <TerminalBackendInstallActions nodeId={nodeId} probe={probeResult} /> : null}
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
            </div>
          ) : probeResult !== null ? (
            <TerminalBackendBadges probe={probeResult} />
          ) : null}

          <Field label={t(TERMINAL_COPY.fieldCwd)} required hint={cwdHint}>
            <Stack gap="xs">
              <DirectoryInput
                nodeId={nodeId}
                value={cwd}
                onChange={setCwd}
                placeholder={cwdPlaceholder}
                disabled={submitting}
                inline={inline}
                locale={locale}
                resetKey={nodeId}
              />
              {workspaceChips.length > 0 ? (
                <div className="term-recent-cwds" data-testid="terminal-recent-cwds">
                  <span className="term-recent-cwds-label">
                    {t(TERMINAL_COPY.quickWorkspaces)}
                  </span>
                  <ToggleChipGroup label={t(TERMINAL_COPY.quickWorkspaces)}>
                    {workspaceChips.map((chip) => (
                      <ToggleChip
                        key={chip.key}
                        mono
                        icon="folder"
                        selected={
                          chip.nodeId === nodeId && normalizeClientWorkspaceCwd(cwd) === chip.cwd
                        }
                        disabled={submitting}
                        title={chip.title}
                        onClick={() => {
                          if (chip.nodeId !== nodeId) setNodeId(chip.nodeId)
                          setCwd(chip.cwd)
                        }}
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
                const unavailable = preset.probeBinary !== undefined && probed === false
                return (
                  <ListRow
                    key={preset.id}
                    selected={isSelected}
                    leading={<HelmxIcon name={resolvePresetIcon(preset.id, presets)} size={14} />}
                    title={preset.name}
                    meta={<span className="mono">{preset.id}</span>}
                    trailing={
                      preset.probeBinary !== undefined && probed !== undefined ? (
                        <Badge tone={probed ? 'ok' : 'warn'}>
                          {probed ? t(TERMINAL_COPY.presetInstalled) : t(TERMINAL_COPY.presetNotFound)}
                        </Badge>
                      ) : preset.builtin ? (
                        <Badge tone="neutral">{t(TERMINAL_COPY.builtinTag)}</Badge>
                      ) : undefined
                    }
                    onSelect={() => {
                      if (submitting) return
                      setPresetId(preset.id)
                      const savedModel = lastUsedModelByPreset[preset.id]
                      if (savedModel !== undefined) {
                        userTouchedModelRef.current = true
                        setModelChoice(savedModel !== '' ? savedModel : MODEL_DEFAULT_SENTINEL)
                      } else {
                        userTouchedModelRef.current = false
                        setModelChoice(preset.defaultModel ?? MODEL_DEFAULT_SENTINEL)
                      }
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
                <div className="flex-row-sm" data-testid="terminal-model-picker">
                  <div className="flex-1 min-w-0">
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
  statusStrategy: TerminalStatusStrategy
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
  const presetFormRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) {
      setDraft(null)
      setError(null)
      setConfirmDeleteId(null)
    }
  }, [open])

  const draftModeKey = draft === null ? null : `${draft.isNew ? 'new' : 'edit'}:${draft.id}`
  useEffect(() => {
    if (!open || draftModeKey === null) return
    const firstField = presetFormRef.current?.querySelector<HTMLElement>(
      'input:not([type="hidden"]):not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly]), [role="combobox"]:not([disabled])',
    )
    firstField?.focus({ preventScroll: true })
  }, [open, draftModeKey])

  const patchDraft = <K extends keyof PresetDraft>(key: K, value: PresetDraft[K]): void => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev))
  }

  const handleSave = async (): Promise<void> => {
    if (!draft) return
    const cleanId = draft.id.trim()
    const cleanName = draft.name.trim()
    if (cleanId === '' || cleanName === '') return
    const parsedEnv = parseEnvText(draft.envText)
    if (!parsedEnv.ok) {
      setError(formatEnvTextError(parsedEnv.error, locale))
      return
    }
    const parsedModels = parsePresetModelsText(draft.modelsText)
    if (!parsedModels.ok) {
      setError(formatLineTextError(parsedModels.error, locale, TERMINAL_COPY.presetModelsInvalid))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const args = splitTrimmedLines(draft.argsText)
      const blockedPatterns = splitTrimmedLines(draft.blockedPatternsText)
      const workingPatterns = splitTrimmedLines(draft.workingPatternsText)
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

  const canSave = draft !== null && !saving && draft.id.trim() !== '' && draft.name.trim() !== ''

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      initialFocus="first-field"
      onSubmit={
        draft !== null
          ? () => {
              if (canSave) void handleSave()
            }
          : undefined
      }
      onEscapeKeyDown={(event) => {
        if (draft !== null) {
          event.preventDefault()
          setDraft(null)
          setError(null)
        }
      }}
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
          onOpenChange={(nextOpen) => !nextOpen && setConfirmDeleteId(null)}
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
                leading={<HelmxIcon name={resolvePresetIcon(preset.id, presets)} size={14} />}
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
          <div ref={presetFormRef}>
          <Card variant="subtle">
            <Stack gap="md">
              <Field label={t(TERMINAL_COPY.presetId)} required>
                <Input
                  mono
                  value={draft.id}
                  disabled={!draft.isNew || saving}
                  placeholder="my-cli"
                  onChange={(e) => patchDraft('id', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetName)} required>
                <Input
                  value={draft.name}
                  disabled={saving}
                  placeholder="My CLI Agent"
                  onChange={(e) => patchDraft('name', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetCommand)}>
                <Input
                  mono
                  value={draft.command}
                  disabled={saving}
                  placeholder="agy"
                  onChange={(e) => patchDraft('command', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetArgs)}>
                <Textarea
                  rows={3}
                  value={draft.argsText}
                  disabled={saving}
                  placeholder={'--flag\nvalue'}
                  onChange={(e) => patchDraft('argsText', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetEnv)} hint={t(TERMINAL_COPY.fieldEnvHint)}>
                <Textarea
                  mono
                  rows={3}
                  value={draft.envText}
                  disabled={saving}
                  placeholder={t(TERMINAL_COPY.fieldEnvPlaceholder)}
                  onChange={(e) => patchDraft('envText', e.target.value)}
                />
              </Field>
              {!draft.isNew ? <HelperText>{t(TERMINAL_COPY.presetLaunchKeep)}</HelperText> : null}
              <Field label={t(TERMINAL_COPY.presetProbeBinary)}>
                <Input
                  mono
                  value={draft.probeBinary}
                  disabled={saving}
                  placeholder="agy"
                  onChange={(e) => patchDraft('probeBinary', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetModelFlag)}>
                <Input
                  mono
                  value={draft.modelFlag}
                  disabled={saving}
                  placeholder="--model"
                  onChange={(e) => patchDraft('modelFlag', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetDefaultModel)}>
                <Input
                  mono
                  value={draft.defaultModel}
                  disabled={saving}
                  placeholder="gemini-3-pro"
                  onChange={(e) => patchDraft('defaultModel', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetModels)} hint={t(TERMINAL_COPY.presetModelsHint)}>
                <Textarea
                  mono
                  rows={3}
                  value={draft.modelsText}
                  disabled={saving}
                  placeholder={t(TERMINAL_COPY.presetModelsPlaceholder)}
                  onChange={(e) => patchDraft('modelsText', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetStrategy)}>
                <Select
                  value={draft.statusStrategy}
                  inline={inline}
                  disabled={saving}
                  options={STRATEGY_OPTIONS}
                  onChange={(e) =>
                    patchDraft('statusStrategy', e.target.value as TerminalStatusStrategy)
                  }
                />
              </Field>
              <Field label="Icon">
                <Select
                  value={draft.icon}
                  inline={inline}
                  disabled={saving}
                  options={ICON_OPTIONS}
                  onChange={(e) => patchDraft('icon', e.target.value)}
                />
              </Field>
              <Field label={t(TERMINAL_COPY.presetBlockedPatterns)}>
                <Textarea
                  rows={2}
                  value={draft.blockedPatternsText}
                  disabled={saving}
                  placeholder="Do you want to proceed?"
                  onChange={(e) => patchDraft('blockedPatternsText', e.target.value)}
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
                  onChange={(e) => patchDraft('workingPatternsText', e.target.value)}
                />
              </Field>
            </Stack>
          </Card>
          </div>
        )}
      </Stack>
    </DetailDrawer>
  )
}
