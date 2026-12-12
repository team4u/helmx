/**
 * State & action controller hook for `AcpAgentsScreen` (pure `.ts` for Fast Refresh).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  useHostNodes,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenDrawer,
} from '@helmx/plugin-client'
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

export type AcpAgentsScreenProps = ScreenProps & { inlineDrawer?: boolean }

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

  const drawer = useScreenDrawer({
    param: 'edit',
    createParam: 'create',
    scope: props,
  })
  const inspectDrawer = useScreenDrawer({
    param: 'inspect',
    scope: props,
  })

  const creating = drawer.creating
  const editingId = drawer.itemId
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
      const existingIds = agentsRef.current.map((a) => a.id)
      setActivePresetId(preset?.presetId)
      setDraft(preset ? createDraftFromPreset(preset.presetId, existingIds) : createEmptyDraft())
    } else if (editingAgent) {
      setActivePresetId(undefined)
      setDraft(agentToDraft(editingAgent))
    } else {
      setActivePresetId(undefined)
    }
  }, [creating, editingAgent?.id, drawer.open, presetParam, localPresetId])

  const counts = useMemo(() => {
    let enabled = 0
    let disabled = 0
    let activeExecutions = 0
    let warmIdleProcesses = 0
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
      if (filter === 'enabled' && !row.enabled) return false
      if (filter === 'disabled' && row.enabled) return false
      if (q === '') return true
      return (
        row.id.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q) ||
        row.command.toLowerCase().includes(q) ||
        row.defaultNodeId.toLowerCase().includes(q) ||
        (row.defaultCwd?.toLowerCase().includes(q) ?? false)
      )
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

  const openCreateDrawer = (presetId?: AcpAgentPresetId): void => {
    setLocalPresetId(presetId)
    drawer.openCreate({ preset: presetId, inspect: undefined })
  }

  const closeDrawer = (): void => {
    setLocalPresetId(undefined)
    drawer.close({ preset: undefined })
  }

  const openInspectDrawer = (executionId: string): void => {
    inspectDrawer.openItem(executionId, { edit: undefined, create: undefined, preset: undefined })
  }

  const closeInspectDrawer = (): void => {
    inspectDrawer.close()
  }

  const runProbe = async (): Promise<void> => {
    setFormError(null)
    setProbeResult(null)
    const env: Record<string, string> = {}
    for (const row of draft.envRows) {
      const k = row.key.trim()
      if (k !== '') env[k] = row.value
    }
    const secretEnv: Record<string, string> = {}
    for (const row of draft.secretWriteRows) {
      const k = row.key.trim()
      if (k !== '' && row.value !== '') secretEnv[k] = row.value
    }
    const probeCwd = draft.defaultCwd.trim()
    const input: Record<string, unknown> = {
      ...(!creating && editingAgent ? { id: editingAgent.id } : {}),
      nodeId: draft.defaultNodeId || 'local',
      ...(probeCwd !== '' ? { cwd: probeCwd } : {}),
      command: draft.command.trim(),
      args: parseArgsText(draft.argsText),
      env,
      ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
    }
    const res = await actions.run<AcpProbeResultDto>('probe', input, { key: 'probe' })
    if (!res) return
    const probedModels = parseModelOptions(res.availableModels)
    setProbeResult({ ...res, availableModels: probedModels })
    setDraft((prev) => {
      const nextCandidates = mergeCandidateModels(prev.candidateModels, probedModels)
      const activeDefault =
        nextCandidates.find((m) => m.id === prev.defaultModelId && prev.selectedModelIds.includes(m.id)) ??
        nextCandidates.find((m) => prev.selectedModelIds.includes(m.id))
      const supported = activeDefault?.supportedThinkingValues ?? []
      const nextDefaultThinkingLevel =
        supported.length > 0 && (prev.defaultThinkingLevel === '' || supported.includes(prev.defaultThinkingLevel))
          ? prev.defaultThinkingLevel
          : ''
      return {
        ...prev,
        candidateModels: nextCandidates,
        defaultThinkingLevel: nextDefaultThinkingLevel,
      }
    })
  }

  const submitDraft = async (): Promise<void> => {
    setFormError(null)
    const built = buildSavePayloadFromDraft(draft)
    if (!built.ok) {
      setFormError(built.error)
      return
    }
    const res = await actions.run('save', built.payload, { key: 'save' })
    if (!res) return
    ctx.notify(
      locale === 'zh-CN' ? 'ACP 代理配置已保存' : 'ACP agent saved',
      'info',
    )
    closeDrawer()
  }

  const toggleEnabled = async (row: AcpAgentRow, nextEnabled: boolean): Promise<void> => {
    const activeDefaultModel =
      row.selectedModels.find((m) => m.id === row.defaultModelId) ?? row.selectedModels[0]
    const activeSupportsThinking =
      activeDefaultModel?.supportedThinkingValues !== undefined &&
      activeDefaultModel.supportedThinkingValues.length > 0
    const payload = {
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
      ...(activeSupportsThinking && row.defaultThinkingLevel
        ? { defaultThinkingLevel: row.defaultThinkingLevel }
        : {}),
    }
    await actions.run('save', payload, { key: `toggle:${row.id}` })
  }

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete) return
    const target = pendingDelete
    setPendingDelete(null)
    const res = await actions.run('remove', { id: target.id }, { key: `remove:${target.id}` })
    if (!res) return
    ctx.notify(
      locale === 'zh-CN' ? `已移除 ACP 代理 ${target.name}` : `Removed ACP agent ${target.name}`,
      'info',
    )
    if (editingId === target.id) drawer.close()
  }

  const parkIdle = async (): Promise<void> => {
    const res = await actions.run<{ parkedProcesses: number; busySkipped: number }>('park', {}, { key: 'park' })
    if (!res) return
    ctx.notify(
      locale === 'zh-CN'
        ? `已回收 ${res.parkedProcesses} 个空闲进程`
        : `Parked ${res.parkedProcesses} warm idle process(es)`,
      'info',
    )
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
    drawerOpen: drawer.open,
    creating,
    editingId,
    editingAgent,
    openCreateDrawer,
    openEditDrawer: (id: string) => {
      setLocalPresetId(undefined)
      drawer.openItem(id, { preset: undefined, inspect: undefined })
    },
    closeDrawer,
    inspectDrawerOpen: inspectDrawer.open,
    inspectExecutionId: inspectDrawer.itemId,
    openInspectDrawer,
    closeInspectDrawer,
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
