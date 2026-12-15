/**
 * Conversation right-stage Workbench `Changes` panel (`workbenchPanel` id `'changes'`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { resolveLocalizedText, usePersistedState, type LocalizedText, type SelectOption } from '@helmx/ui'
import { usePluginContext, usePluginLocale, useScreenParams } from '@helmx/plugin-client'
import type { WorktreeDiffScope } from '../../contracts-types.js'
import { ChangesInspectorStage } from './ChangesInspectorStage.tsx'
import { CHG_COPY } from './copy.ts'
import type { ChangesTargetSelection } from './diff-model.ts'
import {
  DEFAULT_WORKBENCH_SELECTION, applyExplicitWorkbenchParams, filterActiveWorktreesForConversation,
  formatWorktreeBranchLabel, hasExplicitWorkbenchParams, parsePersistedWorkbenchSearch,
  parsePersistedWorkbenchSelection, workbenchSelectionsEqual,
  type ChangesWorkbenchScope, type PersistedWorkbenchSelection,
} from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

const CURRENT_WORKSPACE_VALUE = '__workspace__'
const NARROW_WORKBENCH_MAX_WIDTH = 680

export function ChangesWorkbenchPanel(props: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenParams = useScreenParams()
  const isRouteHosted = screenParams !== null
  const stageRef = useRef<HTMLDivElement | null>(null)
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const persistOpts = { scopeKey: conversationId !== undefined ? `conv:${conversationId}` : undefined, tier: 'session' as const, enabled: conversationId !== undefined }

  const [selection, setSelection] = usePersistedState<PersistedWorkbenchSelection>('workbench-selection', DEFAULT_WORKBENCH_SELECTION, { ...persistOpts, parse: parsePersistedWorkbenchSelection })
  const [searchQuery, setSearchQuery, clearSearchQuery] = usePersistedState<string>('workbench-search', '', { ...persistOpts, parse: parsePersistedWorkbenchSearch })

  const syncedParamsRef = useRef<{ conversationId: number | undefined; params: Readonly<Record<string, unknown>> | undefined } | null>(null)
  const prevSynced = syncedParamsRef.current
  const convChanged = prevSynced !== null && !Object.is(prevSynced.conversationId, conversationId)
  const paramsRefChanged = prevSynced === null || !Object.is(prevSynced.params, props.params)
  const pendingParamApply = paramsRefChanged && hasExplicitWorkbenchParams(props.params)
    ? applyExplicitWorkbenchParams(selection, props.params!, { resetTarget: prevSynced === null || convChanged })
    : null

  const effectiveSelection = pendingParamApply ? pendingParamApply.selection : selection
  const effectiveSearchQuery = pendingParamApply?.clearSearch === true ? '' : searchQuery
  const routeFile = isRouteHosted && typeof screenParams.params.file === 'string' && screenParams.params.file !== '' ? screenParams.params.file : undefined
  const activeFilePath = isRouteHosted ? (pendingParamApply !== null ? pendingParamApply.selection.file : routeFile) : effectiveSelection.file

  const screenParamsRef = useRef(screenParams)
  screenParamsRef.current = screenParams

  useEffect(() => {
    const prev = syncedParamsRef.current
    const changedConv = prev !== null && !Object.is(prev.conversationId, conversationId)
    const changedParams = prev === null || !Object.is(prev.params, props.params)
    if (!changedConv && !changedParams) return
    syncedParamsRef.current = { conversationId, params: props.params }
    if (!changedParams || !hasExplicitWorkbenchParams(props.params)) return
    const applied = applyExplicitWorkbenchParams(selection, props.params!, { resetTarget: prev === null || changedConv })
    const scope = screenParamsRef.current
    if (scope !== null) {
      const { file: nextRouteFile, ...persistedWithoutFile } = applied.selection
      if (!workbenchSelectionsEqual(selection, persistedWithoutFile)) setSelection(persistedWithoutFile)
      if ((scope.params.file ?? undefined) !== nextRouteFile) scope.setParams({ file: nextRouteFile })
    } else if (!workbenchSelectionsEqual(selection, applied.selection)) {
      setSelection(applied.selection)
    }
    if (applied.clearSearch && searchQuery !== '') clearSearchQuery()
  }, [conversationId, props.params, selection, searchQuery, setSelection, clearSearchQuery])

  const activeWorktreeId = effectiveSelection.wt
  const activeSelection = useMemo<ChangesTargetSelection | undefined>(
    () => (activeWorktreeId !== undefined ? { kind: 'worktree', worktreeId: activeWorktreeId } : conversationId !== undefined ? { kind: 'workspace', conversationId } : undefined),
    [activeWorktreeId, conversationId],
  )

  const model = useChangesInspectorModel({
    selection: activeSelection, worktreeScope: effectiveSelection.worktreeScope, workspaceScope: effectiveSelection.workspaceScope,
    commit: effectiveSelection.commit, base: effectiveSelection.base, turnEntryId: effectiveSelection.turnEntryId,
    filePath: activeFilePath, autoSelectFirstFile: true, searchQuery: effectiveSearchQuery,
    fallbackConversationId: conversationId, resetKey: conversationId,
  })

  const { worktreeEnabled, worktrees, activeCommits } = model
  const conversationWorktrees = useMemo(() => (worktreeEnabled ? filterActiveWorktreesForConversation(worktrees, conversationId) : []), [worktreeEnabled, worktrees, conversationId])
  const showTargetSelector = conversationWorktrees.length > 0 || activeWorktreeId !== undefined
  const targetKey = activeWorktreeId !== undefined ? `wt:${activeWorktreeId}` : CURRENT_WORKSPACE_VALUE

  const targetOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showTargetSelector) return []
    const opts: SelectOption<string>[] = [{ value: CURRENT_WORKSPACE_VALUE, label: t(CHG_COPY.workbenchCurrentWorkspace), icon: 'folder' }]
    const seen = new Set<string>()
    for (const wt of conversationWorktrees) {
      const value = `wt:${wt.id}`
      seen.add(value)
      opts.push({ value, label: formatWorktreeBranchLabel(wt), icon: 'git-branch', meta: wt.nodeId && wt.nodeId !== 'local' ? wt.nodeId : 'worktree' })
    }
    if (activeWorktreeId !== undefined && !seen.has(`wt:${activeWorktreeId}`)) {
      opts.push({ value: `wt:${activeWorktreeId}`, label: activeWorktreeId, icon: 'git-branch', meta: 'worktree' })
    }
    return opts
  }, [showTargetSelector, conversationWorktrees, activeWorktreeId, locale])

  const resetView = (): void => {
    if (screenParams !== null && screenParams.params.file !== undefined) screenParams.setParams({ file: undefined })
    clearSearchQuery()
  }

  const updateFile = (file: string | undefined, push = false): void => {
    if (screenParams !== null) { screenParams.setParams({ file }, push ? { push: true } : undefined); return }
    setSelection((prev) => { if (file !== undefined) return { ...prev, file }; const { file: _dropped, ...rest } = prev; return rest })
  }

  return (
    <ChangesInspectorStage
      mode="workbench" stageRef={stageRef} selection={activeSelection} model={model}
      targetSelectLabel={t(CHG_COPY.workbenchTargetLabel)} showTargetSelector={showTargetSelector}
      targetKey={targetKey} targetOptions={targetOptions} searchQuery={effectiveSearchQuery}
      onSearchQueryChange={(q) => (q === '' ? clearSearchQuery() : setSearchQuery(q))}
      onSelectTarget={(next) => {
        if (screenParams !== null && screenParams.params.file !== undefined) screenParams.setParams({ file: undefined })
        if (next === CURRENT_WORKSPACE_VALUE) { clearSearchQuery(); setSelection((prev) => ({ worktreeScope: prev.worktreeScope, workspaceScope: prev.workspaceScope })) }
        else if (next.startsWith('wt:')) { clearSearchQuery(); setSelection((prev) => ({ wt: next.slice(3), worktreeScope: 'all', workspaceScope: prev.workspaceScope })) }
      }}
      onChangeScope={(nextScope) => {
        resetView()
        setSelection((prev) => {
          if (prev.wt !== undefined) {
            return { wt: prev.wt, worktreeScope: nextScope as WorktreeDiffScope, workspaceScope: prev.workspaceScope, ...(nextScope === 'committed' && prev.commit !== undefined ? { commit: prev.commit } : {}), ...(prev.base !== undefined ? { base: prev.base } : {}) }
          }
          const nextWs = nextScope as ChangesWorkbenchScope
          const commit = nextWs === 'commit' ? (prev.commit ?? activeCommits[0]?.oid) : undefined
          return {
            worktreeScope: prev.worktreeScope, workspaceScope: nextWs,
            ...(commit !== undefined ? { commit } : {}),
            ...(nextWs === 'since' && prev.base !== undefined ? { base: prev.base } : {}),
            ...(nextWs === 'turn' && prev.turnEntryId !== undefined ? { turnEntryId: prev.turnEntryId } : {}),
          }
        })
      }}
      onSelectCommit={(nextCommit) => {
        resetView()
        setSelection((prev) => ({
          ...(prev.wt !== undefined ? { wt: prev.wt } : {}), worktreeScope: prev.worktreeScope, workspaceScope: prev.workspaceScope,
          ...(nextCommit !== '' ? { commit: nextCommit } : {}), ...(prev.wt !== undefined && prev.base !== undefined ? { base: prev.base } : {}),
        }))
      }}
      onSelectTurn={(nextTurn) => {
        resetView()
        setSelection((prev) => ({ worktreeScope: prev.worktreeScope, workspaceScope: 'turn', ...(nextTurn !== '' ? { turnEntryId: nextTurn } : {}) }))
      }}
      onSelectFile={(file) => {
        const w = stageRef.current?.clientWidth ?? 0
        updateFile(file, screenParams !== null && w > 0 && w <= NARROW_WORKBENCH_MAX_WIDTH && activeFilePath === undefined && model.activeFiles.length > 1)
      }}
      onStepFile={(file) => updateFile(file)}
      onBackToFiles={() => updateFile(undefined)}
      onInspectRecentCommits={() => {
        if (!activeCommits[0]) return
        resetView()
        setSelection((prev) => ({ ...(prev.wt !== undefined ? { wt: prev.wt } : {}), worktreeScope: prev.worktreeScope, workspaceScope: 'commit', commit: activeCommits[0]!.oid }))
      }}
    />
  )
}
