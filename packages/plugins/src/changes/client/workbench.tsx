/**
 * Conversation right-stage Workbench `Changes` panel (`workbenchPanel` id `'changes'`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { resolveLocalizedText, usePersistedState, type LocalizedText } from '@helmx/ui'
import { usePluginContext, usePluginLocale, useScreenParams } from '@helmx/plugin-client'
import type { WorktreeDiffScope } from '../../contracts-types.js'
import { ChangesInspectorStage } from './ChangesInspectorStage.tsx'
import { CHG_COPY } from './copy.ts'
import type { ChangesTargetSelection } from './diff-model.ts'
import {
  DEFAULT_WORKBENCH_SELECTION, applyExplicitWorkbenchParams, hasExplicitWorkbenchParams, parsePersistedWorkbenchSearch,
  parsePersistedWorkbenchSelection, workbenchSelectionsEqual,
  type ChangesWorkbenchScope, type PersistedWorkbenchSelection,
} from './inspector-helpers.ts'
import { CURRENT_WORKSPACE_VALUE, useChangesInspectorModel, useInspectorTargets } from './useChangesInspectorModel.ts'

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
  // Resolve an incoming navigation once. The route owns the open file when hosted.
  const previous = syncedParamsRef.current
  const incoming = (previous?.params !== props.params || previous?.conversationId !== conversationId) && hasExplicitWorkbenchParams(props.params)
    ? applyExplicitWorkbenchParams(selection, props.params!, { resetTarget: !previous || previous.conversationId !== conversationId })
    : undefined
  const effectiveSelection = incoming?.selection ?? selection
  const effectiveSearchQuery = incoming?.clearSearch ? '' : searchQuery
  const routeFile = screenParams?.params.file
  const activeFilePath = !isRouteHosted || incoming ? effectiveSelection.file : typeof routeFile === 'string' && routeFile || undefined

  useEffect(() => {
    if (syncedParamsRef.current !== previous) return
    syncedParamsRef.current = { conversationId, params: props.params }
    if (!incoming) return
    const { file, ...rest } = incoming.selection
    const next = isRouteHosted ? rest : incoming.selection
    if (!workbenchSelectionsEqual(selection, next)) setSelection(next)
    if (screenParams && routeFile !== file) screenParams.setParams({ file })
    if (incoming.clearSearch && searchQuery) clearSearchQuery()
  }, [conversationId, props.params, incoming, selection, setSelection, screenParams, searchQuery, clearSearchQuery])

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

  const { activeCommits } = model
  const targets = useInspectorTargets(model, activeSelection, { conversationId })
  const changeView = (next: PersistedWorkbenchSelection) => {
    if (routeFile !== undefined) screenParams?.setParams({ file: undefined })
    clearSearchQuery()
    setSelection(next)
  }
  const { wt, worktreeScope, workspaceScope, base, commit, turnEntryId } = effectiveSelection
  const changeScope = (scope: string, selected = commit, turn = turnEntryId) => {
    const next: PersistedWorkbenchSelection = { worktreeScope, workspaceScope }
    if (wt) {
      next.wt = wt
      next.worktreeScope = scope as WorktreeDiffScope
    } else next.workspaceScope = scope as ChangesWorkbenchScope
    if ((wt || scope === 'since') && base) next.base = base
    if (scope === 'turn' && turn) next.turnEntryId = turn
    if ((scope === 'committed' || scope === 'commit') && selected) next.commit = selected
    changeView(next)
  }

  const updateFile = (file: string | undefined, push = false): void => {
    if (screenParams !== null) { screenParams.setParams({ file }, push ? { push: true } : undefined); return }
    setSelection((prev) => { if (file !== undefined) return { ...prev, file }; const { file: _dropped, ...rest } = prev; return rest })
  }

  return (
    <ChangesInspectorStage
      mode="workbench" stageRef={stageRef} selection={activeSelection} model={model}
      targetSelectLabel={t(CHG_COPY.workbenchTargetLabel)} {...targets}
      searchQuery={effectiveSearchQuery}
      onSearchQueryChange={(q) => (q === '' ? clearSearchQuery() : setSearchQuery(q))}
      onSelectTarget={next => {
        if (next === CURRENT_WORKSPACE_VALUE) changeView({ worktreeScope, workspaceScope })
        else if (next.startsWith('wt:')) changeView({ wt: next.slice(3), worktreeScope: 'all', workspaceScope })
      }}
      onChangeScope={scope => changeScope(scope, scope === 'commit' ? commit ?? activeCommits[0]?.oid : commit)}
      onSelectCommit={value => changeScope(wt ? worktreeScope : workspaceScope, value)}
      onSelectTurn={id => changeScope('turn', '', id)}
      onSelectFile={(file) => {
        const w = stageRef.current?.clientWidth ?? 0
        updateFile(file, screenParams !== null && w > 0 && w <= NARROW_WORKBENCH_MAX_WIDTH && activeFilePath === undefined && model.activeFiles.length > 1)
      }}
      onStepFile={(file) => updateFile(file)}
      onBackToFiles={() => updateFile(undefined)}
      onInspectRecentCommits={() => { if (activeCommits[0]) changeScope('commit', activeCommits[0].oid) }}
    />
  )
}
