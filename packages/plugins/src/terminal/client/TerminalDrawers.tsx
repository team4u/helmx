/**
 * Right-side drawers (`520~560px` Quiet Surface `<DetailDrawer>`) for `builtin:terminal`:
 * - `CreateTerminalDrawer`: Node Radix `<Select>`, `<DirectoryInput nodeId={...} />`,
 *   auto-probed Preset picker showing node-installed availability, and optional custom title.
 * - `PresetManagerDrawer`: Full CRUD for custom CLI presets (`preset_save` / `preset_delete`),
 *   gated with `<ConfirmDialog danger />`.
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
  HelmxIcon,
  Input,
  List,
  ListRow,
  LoadingState,
  MonoId,
  Select,
  Stack,
  Textarea,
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
  formatErrorMessage,
  formatTmuxVersionBadge,
  parseProbeNodeResult,
  resolvePresetIcon,
  type TerminalCreateInput,
  type TerminalCreateResult,
  type TerminalPreset,
  type TerminalPresetStatusStrategy,
  type TerminalProbeNodeResult,
} from './types.ts'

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
  const [title, setTitle] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<TerminalProbeNodeResult | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)

  const prevOpenRef = useRef(false)

  // Reset form fields strictly on the closed -> open transition so selecting a preset
  // or receiving catalog updates never wipes the user's nodeId, cwd, or title.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened) return
    setNodeId(defaultNodeId)
    setCwd(initialCwd ?? '')
    setTitle('')
    setSubmitError(null)
    setPresetId(presets[0]?.id ?? 'shell')
  }, [open, defaultNodeId, initialCwd, presets])

  // Keep presetId valid if the presets list changes while open, without resetting other fields.
  useEffect(() => {
    if (!open || presets.length === 0) return
    if (!presets.some((p) => p.id === presetId)) {
      setPresetId(presets[0]!.id)
    }
  }, [open, presets, presetId])

  const runProbe = useCallback(
    async (targetNodeId: string): Promise<void> => {
      if (!targetNodeId) return
      setProbing(true)
      setProbeError(null)
      try {
        const raw = await ctx.callAction('probe_node', { nodeId: targetNodeId })
        setProbeResult(parseProbeNodeResult(targetNodeId, raw))
      } catch (err) {
        setProbeResult(null)
        setProbeError(formatErrorMessage(err))
      } finally {
        setProbing(false)
      }
    },
    [ctx],
  )

  useEffect(() => {
    if (!open || !nodeId) return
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

  const nodeBlocked = probeResult !== null && (!probeResult.supported || !probeResult.tmuxAvailable)
  const canCreate = !submitting && nodeId.trim() !== '' && cwd.trim() !== '' && !nodeBlocked

  const handleSubmit = async (): Promise<void> => {
    if (!canCreate) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const payload: TerminalCreateInput = {
        nodeId: nodeId.trim(),
        cwd: cwd.trim(),
        presetId,
        ...(title.trim() !== '' ? { title: title.trim() } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        requestId: `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      }
      const res = (await ctx.callAction('create', payload)) as TerminalCreateResult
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
              <span>{probeError}</span>
            </Callout>
          ) : nodeBlocked ? (
            <Callout tone="err" title={t(TERMINAL_COPY.tmuxUnavailable)}>
              <Stack gap="xs">
                <span>{probeResult?.reason ?? t(TERMINAL_COPY.nodeUnsupported)}</span>
                {probeResult?.installHint ? (
                  <span className="mono">{probeResult.installHint}</span>
                ) : null}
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
                      preset.command ? (
                        <span className="mono">
                          {preset.command}
                          {preset.args && preset.args.length > 0
                            ? ` ${preset.args.join(' ')}`
                            : ''}
                        </span>
                      ) : (
                        <span>{preset.id}</span>
                      )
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
                      if (!submitting) setPresetId(preset.id)
                    }}
                    tone={unavailable && isSelected ? 'warn' : 'default'}
                  />
                )
              })}
            </List>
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
    isNew: true,
    builtin: false,
  }
}

function presetToDraft(preset: TerminalPreset): PresetDraft {
  return {
    id: preset.id,
    name: preset.name,
    icon: preset.icon ?? 'terminal',
    command: preset.command ?? '',
    argsText: (preset.args ?? []).join('\n'),
    probeBinary: preset.probeBinary ?? '',
    statusStrategy: preset.statusStrategy ?? 'shell',
    blockedPatternsText: (preset.blockedPatterns ?? []).join('\n'),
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
      await ctx.callAction('preset_save', {
        id: cleanId,
        name: cleanName,
        ...(draft.icon.trim() !== '' ? { icon: draft.icon.trim() } : {}),
        ...(draft.command.trim() !== '' ? { command: draft.command.trim() } : {}),
        ...(args.length > 0 ? { args } : {}),
        ...(draft.probeBinary.trim() !== '' ? { probeBinary: draft.probeBinary.trim() } : {}),
        statusStrategy: draft.statusStrategy,
        ...(blockedPatterns.length > 0 ? { blockedPatterns } : {}),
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
                    {preset.command ?? 'login-shell'}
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
              <Field label={t(TERMINAL_COPY.presetProbeBinary)}>
                <Input
                  mono
                  value={draft.probeBinary}
                  disabled={saving}
                  placeholder="agy"
                  onChange={(e) => setDraft({ ...draft, probeBinary: e.target.value })}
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
            </Stack>
          </Card>
        )}
      </Stack>
    </DetailDrawer>
  )
}
