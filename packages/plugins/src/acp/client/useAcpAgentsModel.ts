/**
 * State & action controller hook for `AcpAgentsScreen` (pure `.ts` for Fast Refresh).
 */
import { useMemo, useState } from 'react'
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
  draftLaunchFields,
  saveFields,
  selectedDraftModels,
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

function withProbe(draft: AcpAgentDraft, models: AcpAgentDraft['candidateModels']) {
  const candidateModels = mergeCandidateModels(draft.candidateModels, models)
  const { active } = selectedDraftModels({ ...draft, candidateModels })
  const supported = active?.supportedThinkingValues ?? []
  return { ...draft, candidateModels, defaultThinkingLevel: supported.includes(draft.defaultThinkingLevel) ? draft.defaultThinkingLevel : '' }
}

// Probe results change model capabilities, but only selected IDs are a user choice.
function settings(draft: AcpAgentDraft) {
  return JSON.stringify({ ...draft, candidateModels: undefined })
}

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

  const dialog = useScreenDialog({ param: 'edit', createParam: 'create', scope: props })
  const creating = dialog.creating
  const editingId = dialog.itemId
  const presetParam = typeof props.params?.['preset'] === 'string' ? props.params['preset'] : undefined
  const editingAgent: AcpAgentConfig | undefined = useMemo(
    () => (editingId ? agents.find((a) => a.id === editingId) : undefined),
    [agents, editingId],
  )

  const target = creating ? `create:${presetParam ?? localPresetId ?? ''}` : `edit:${editingId ?? ''}`
  const [baseline, setBaseline] = useState({ target: '', agent: editingAgent, draft })
  const changed = settings(draft) !== settings(baseline.draft)
  const refreshed = editingAgent && baseline.agent !== editingAgent ? agentToDraft(editingAgent) : undefined
  const stale = baseline.agent?.id !== editingAgent?.id || (!!refreshed && (
    settings(withProbe(baseline.draft, refreshed.candidateModels)) !== settings(refreshed)
    || JSON.stringify(baseline.agent?.secretEnvKeys) !== JSON.stringify(editingAgent?.secretEnvKeys)
  ))
  if (target !== baseline.target || (stale && !changed)) {
    const preset = creating ? findAcpAgentPreset(presetParam ?? localPresetId) : undefined
    const initial = editingAgent ? agentToDraft(editingAgent)
      : preset ? createDraftFromPreset(preset.presetId, agents.map(a => a.id)) : createEmptyDraft()
    setBaseline({ target, agent: editingAgent, draft: initial })
    setDraft(initial)
    setActivePresetId(preset?.presetId)
    setFormError(null)
    setProbeResult(null)
  } else if (refreshed && !stale) {
    setBaseline({ target, agent: editingAgent, draft: refreshed })
    setDraft(withProbe(draft, refreshed.candidateModels))
  }
  const active = rows.some(row => row.id === editingId && row.activeExecutions > 0)
  const canSave = !actions.pending && !stale && !active && (creating || (!!editingAgent && changed &&
    JSON.stringify(buildSavePayloadFromDraft(draft)) !== JSON.stringify(buildSavePayloadFromDraft(baseline.draft))))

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
    setDraft((prev) => applyPresetToDraft(prev, preset, agents.map((a) => a.id)))
  }

  const closeDialog = (): void => {
    setLocalPresetId(undefined)
    dialog.close({ preset: undefined })
  }

  const runProbe = async (): Promise<void> => {
    setFormError(null)
    setProbeResult(null)
    const probeCwd = draft.defaultCwd.trim()
    const res = await actions.run<AcpProbeResultDto>(
      'probe',
      {
        ...(!creating && editingAgent ? { id: editingAgent.id } : {}),
        nodeId: draft.defaultNodeId || 'local',
        ...(probeCwd ? { cwd: probeCwd } : {}),
        ...draftLaunchFields(draft),
      },
      { key: 'probe' },
    )
    if (!res) return
    const probedModels = parseModelOptions(res.availableModels)
    setProbeResult({ ...res, availableModels: probedModels })
    setDraft(prev => withProbe(prev, probedModels))
  }

  const submitDraft = async (): Promise<void> => {
    if (!canSave) return
    if (creating && agents.some(a => a.id === draft.id.trim())) {
      return setFormError(locale === 'zh-CN' ? '代理 ID 已存在。' : 'Agent ID already exists.')
    }
    setFormError(null)
    const built = buildSavePayloadFromDraft(draft)
    if (!built.ok) return setFormError(built.error)
    if (!(await actions.run('save', built.payload, { key: 'save' }))) return
    ctx.notify(locale === 'zh-CN' ? 'ACP 代理配置已保存' : 'ACP agent saved', 'success')
    closeDialog()
  }

  const toggleEnabled = async (row: AcpAgentRow, nextEnabled: boolean): Promise<void> => {
    await actions.run('save', saveFields({ ...row, enabled: nextEnabled }), { key: `toggle:${row.id}` })
  }

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete) return
    const target = rows.find(row => row.id === pendingDelete.id)
    setPendingDelete(null)
    if (!target || target.activeExecutions > 0 || stale) return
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
    editingAgent: editingAgent ?? baseline.agent,
    target, changed, stale, active, canSave,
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
