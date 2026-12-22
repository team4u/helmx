/**
 * State & action controller hook for `AcpAgentsScreen` (pure `.ts` for Fast Refresh).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import { useHostNodes, usePluginAction, usePluginContext, usePluginDoc, usePluginLocale, useScreenDialog } from '@helmx/plugin-client'
import {
  ACP_AGENTS_DOC,
  ACP_STATUS_DOC,
  agentToDraft,
  applyPresetToDraft,
  buildSavePayloadFromDraft,
  createDraftFromPreset,
  createEmptyDraft,
  findAcpAgentPreset,
  mergeCandidateModels,
  parseAgentsDoc,
  parseArgsText,
  parseModelOptions,
  parseStatusDoc,
  synthesizeAgentRows,
  type AcpAgentConfig,
  type AcpAgentDraft,
  type AcpAgentPresetId,
  type AcpAgentRow,
  type AcpFilter,
  type AcpProbeResultDto,
} from './models.ts'

export type AcpAgentsScreenProps = ScreenProps & { inlineDialog?: boolean }

export function useAcpAgentsModel(props: AcpAgentsScreenProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const nodes = useHostNodes()
  const rawAgents = usePluginDoc(ACP_AGENTS_DOC)
  const rawStatus = usePluginDoc(ACP_STATUS_DOC)
  const actions = usePluginAction()

  const agents = useMemo(() => parseAgentsDoc(rawAgents), [rawAgents])
  const statusByAgent = useMemo(() => parseStatusDoc(rawStatus), [rawStatus])
  const rows = useMemo(() => synthesizeAgentRows(agents, statusByAgent), [agents, statusByAgent])

  const [filter, setFilter] = useState<AcpFilter>('all')
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState<AcpAgentDraft>(() => createEmptyDraft())
  const [activePresetId, setActivePresetId] = useState<AcpAgentPresetId | undefined>(undefined)
  const [localPresetId, setLocalPresetId] = useState<AcpAgentPresetId | undefined>(undefined)
  const [formError, setFormError] = useState<string | null>(null)
  const [probeResult, setProbeResult] = useState<AcpProbeResultDto | null>(null)
  const [pendingDelete, setPendingDelete] = useState<AcpAgentRow | null>(null)

  const agentsRef = useRef(agents)
  agentsRef.current = agents
  const dialog = useScreenDialog({ param: 'edit', createParam: 'create', scope: props })
  const creating = dialog.creating
  const editingId = dialog.itemId
  const presetParam = typeof props.params?.['preset'] === 'string' ? props.params['preset'] : undefined
  const editingAgent: AcpAgentConfig | undefined = useMemo(
    () => (editingId ? agents.find((a) => a.id === editingId) : undefined),
    [agents, editingId],
  )

  useEffect(() => {
    setFormError(null)
    setProbeResult(null)
    if (creating) {
      const preset = findAcpAgentPreset(presetParam ?? localPresetId)
      setActivePresetId(preset?.presetId)
      setDraft(preset ? createDraftFromPreset(preset.presetId, agentsRef.current.map((a) => a.id)) : createEmptyDraft())
    } else if (editingAgent) {
      setActivePresetId(undefined)
      setDraft(agentToDraft(editingAgent))
    } else {
      setActivePresetId(undefined)
    }
  }, [creating, editingAgent?.id, dialog.open, presetParam, localPresetId])

  const counts = useMemo(() => {
    let enabled = 0, disabled = 0, activeExecutions = 0, warmIdleProcesses = 0
    for (const r of rows) {
      if (r.enabled) enabled += 1
      else disabled += 1
      activeExecutions += r.activeExecutions
      warmIdleProcesses += r.warmIdleProcesses
    }
    return { all: rows.length, enabled, disabled, activeExecutions, warmIdleProcesses }
  }, [rows])

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => {
      if ((filter === 'enabled' && !row.enabled) || (filter === 'disabled' && row.enabled)) return false
      if (!q) return true
      return [row.id, row.name, row.command, row.defaultNodeId, row.defaultCwd ?? ''].some((s) => s.toLowerCase().includes(q))
    })
  }, [rows, filter, query])

  const patchDraft = (patch: Partial<AcpAgentDraft>): void => {
    setFormError(null)
    setDraft((prev) => ({ ...prev, ...patch }))
  }

  const applyPreset = (presetId: AcpAgentPresetId): void => {
    const preset = findAcpAgentPreset(presetId)
    if (!preset) return
    setFormError(null)
    setProbeResult(null)
    setActivePresetId(preset.presetId)
    setDraft((prev) => applyPresetToDraft(prev, preset, agentsRef.current.map((a) => a.id)))
  }

  const closeDialog = (): void => {
    setLocalPresetId(undefined)
    dialog.close({ preset: undefined })
  }

  const runProbe = async (): Promise<void> => {
    setFormError(null)
    setProbeResult(null)
    const env: Record<string, string> = {}
    for (const row of draft.envRows) if (row.key.trim()) env[row.key.trim()] = row.value
    const secretEnv: Record<string, string> = {}
    for (const row of draft.secretWriteRows) if (row.key.trim() && row.value !== '') secretEnv[row.key.trim()] = row.value
    const probeCwd = draft.defaultCwd.trim()
    const res = await actions.run<AcpProbeResultDto>(
      'probe',
      {
        ...(!creating && editingAgent ? { id: editingAgent.id } : {}),
        nodeId: draft.defaultNodeId || 'local',
        ...(probeCwd ? { cwd: probeCwd } : {}),
        command: draft.command.trim(),
        args: parseArgsText(draft.argsText),
        env,
        ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
      },
      { key: 'probe' },
    )
    if (!res) return
    const probedModels = parseModelOptions(res.availableModels)
    setProbeResult({ ...res, availableModels: probedModels })
    setDraft((prev) => {
      const nextCandidates = mergeCandidateModels(prev.candidateModels, probedModels)
      const activeDefault =
        nextCandidates.find((m) => m.id === prev.defaultModelId && prev.selectedModelIds.includes(m.id)) ??
        nextCandidates.find((m) => prev.selectedModelIds.includes(m.id))
      const supported = activeDefault?.supportedThinkingValues ?? []
      return {
        ...prev,
        candidateModels: nextCandidates,
        defaultThinkingLevel:
          supported.length > 0 && (prev.defaultThinkingLevel === '' || supported.includes(prev.defaultThinkingLevel))
            ? prev.defaultThinkingLevel
            : '',
      }
    })
  }

  const submitDraft = async (): Promise<void> => {
    setFormError(null)
    const built = buildSavePayloadFromDraft(draft)
    if (!built.ok) return setFormError(built.error)
    if (!(await actions.run('save', built.payload, { key: 'save' }))) return
    ctx.notify(locale === 'zh-CN' ? 'ACP 代理配置已保存' : 'ACP agent saved', 'success')
    closeDialog()
  }

  const toggleEnabled = async (row: AcpAgentRow, nextEnabled: boolean): Promise<void> => {
    const activeDefault = row.selectedModels.find((m) => m.id === row.defaultModelId) ?? row.selectedModels[0]
    await actions.run(
      'save',
      {
        id: row.id,
        name: row.name,
        enabled: nextEnabled,
        defaultNodeId: row.defaultNodeId,
        ...(row.defaultCwd ? { defaultCwd: row.defaultCwd } : {}),
        command: row.command,
        args: row.args,
        env: row.env,
        approvalMode: row.approvalMode,
        idleTimeoutSec: row.idleTimeoutSec,
        maxConcurrentSessions: row.maxConcurrentSessions,
        selectedModels: row.selectedModels,
        ...(row.defaultModelId ? { defaultModelId: row.defaultModelId } : {}),
        ...(activeDefault?.supportedThinkingValues?.length && row.defaultThinkingLevel ? { defaultThinkingLevel: row.defaultThinkingLevel } : {}),
      },
      { key: `toggle:${row.id}` },
    )
  }

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete) return
    const target = pendingDelete
    setPendingDelete(null)
    if (!(await actions.run('remove', { id: target.id }, { key: `remove:${target.id}` }))) return
    ctx.notify(locale === 'zh-CN' ? `已移除 ACP 代理 ${target.name}` : `Removed ACP agent ${target.name}`, 'success')
    if (editingId === target.id) dialog.close()
  }

  const parkIdle = async (): Promise<void> => {
    const res = await actions.run<{ parkedProcesses: number; busySkipped: number }>('park', {}, { key: 'park' })
    if (!res) return
    ctx.notify(locale === 'zh-CN' ? `已回收 ${res.parkedProcesses} 个空闲进程` : `Parked ${res.parkedProcesses} warm idle process(es)`, 'success')
  }

  return {
    loading: rawAgents === undefined,
    locale,
    nodes,
    agents,
    rows,
    filteredRows,
    counts,
    filter,
    setFilter,
    query,
    setQuery,
    resetFilters: () => {
      setFilter('all')
      setQuery('')
    },
    dialogOpen: dialog.open,
    creating,
    editingId,
    editingAgent,
    openCreateDialog: (presetId?: AcpAgentPresetId) => {
      setLocalPresetId(presetId)
      dialog.openCreate({ preset: presetId })
    },
    openEditDialog: (id: string) => {
      setLocalPresetId(undefined)
      dialog.openItem(id, { preset: undefined })
    },
    closeDialog,
    activePresetId,
    applyPreset,
    draft,
    patchDraft,
    formError,
    probeResult,
    runProbe,
    submitDraft,
    toggleEnabled,
    pendingDelete,
    setPendingDelete,
    confirmDelete,
    parkIdle,
    actions,
  }
}
