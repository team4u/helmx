/**
 * Conversation right-stage Workbench `Changes` panel (`workbenchPanel` id `'changes'`,
 * `layout: 'full-bleed'`, `preferredWidth: 'wide'`).
 * Adapts local panel state + `props.params` to the shared adaptive `ChangesInspectorStage`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  resolveLocalizedText,
  usePersistedState,
  type LocalizedText,
  type SelectOption,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { WorkspaceDiffScope, WorktreeDiffScope } from '../../contracts-types.js'
import { ChangesInspectorStage } from './ChangesInspectorStage.tsx'
import { CHG_COPY } from './copy.ts'
import type { ChangesTargetSelection } from './diff-model.ts'
import {
  DEFAULT_WORKBENCH_SELECTION,
  applyExplicitWorkbenchParams,
  filterActiveWorktreesForConversation,
  formatWorktreeBranchLabel,
  hasExplicitWorkbenchParams,
  parsePersistedWorkbenchSearch,
  parsePersistedWorkbenchSelection,
  workbenchSelectionsEqual,
  type PersistedWorkbenchSelection,
} from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

const CURRENT_WORKSPACE_VALUE = '__workspace__'

export function ChangesWorkbenchPanel(props: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const conversationId = props.conversation?.id ?? ctx.conversationId
  const scopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined

  const [selection, setSelection] = usePersistedState<PersistedWorkbenchSelection>(
    'workbench-selection',
    DEFAULT_WORKBENCH_SELECTION,
    {
      scopeKey,
      tier: 'session',
      enabled: conversationId !== undefined,
      parse: parsePersistedWorkbenchSelection,
    },
  )
  const [searchQuery, setSearchQuery, clearSearchQuery] = usePersistedState<string>(
    'workbench-search',
    '',
    {
      scopeKey,
      tier: 'session',
      enabled: conversationId !== undefined,
      parse: parsePersistedWorkbenchSearch,
    },
  )

  const syncedParamsRef = useRef<{
    conversationId: number | undefined
    params: Readonly<Record<string, unknown>> | undefined
  } | null>(null)

  // Compute effective selection synchronously before effects run so explicit deep-link `props.params`
  // take immediate precedence without firing a stale fetch on render 1.
  const prevSynced = syncedParamsRef.current
  const convChanged = prevSynced !== null && !Object.is(prevSynced.conversationId, conversationId)
  const paramsRefChanged = prevSynced === null || !Object.is(prevSynced.params, props.params)
  const pendingParamApply =
    paramsRefChanged && hasExplicitWorkbenchParams(props.params)
      ? applyExplicitWorkbenchParams(selection, props.params!, {
          resetTarget: prevSynced === null || convChanged,
        })
      : null

  const effectiveSelection = pendingParamApply !== null ? pendingParamApply.selection : selection
  const effectiveSearchQuery = pendingParamApply?.clearSearch === true ? '' : searchQuery

  useEffect(() => {
    const prev = syncedParamsRef.current
    const changedConv = prev !== null && !Object.is(prev.conversationId, conversationId)
    const changedParams = prev === null || !Object.is(prev.params, props.params)
    if (!changedConv && !changedParams) return
    syncedParamsRef.current = { conversationId, params: props.params }
    if (changedParams && hasExplicitWorkbenchParams(props.params)) {
      const applied = applyExplicitWorkbenchParams(selection, props.params!, {
        resetTarget: prev === null || changedConv,
      })
      if (!workbenchSelectionsEqual(selection, applied.selection)) {
        setSelection(applied.selection)
      }
      if (applied.clearSearch && searchQuery !== '') {
        clearSearchQuery()
      }
    }
  }, [conversationId, props.params, selection, searchQuery, setSelection, clearSearchQuery])

  const activeWorktreeId = effectiveSelection.wt
  const activeSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (activeWorktreeId !== undefined) return { kind: 'worktree', worktreeId: activeWorktreeId }
    if (conversationId !== undefined) return { kind: 'workspace', conversationId }
    return undefined
  }, [activeWorktreeId, conversationId])

  const model = useChangesInspectorModel({
    selection: activeSelection,
    worktreeScope: effectiveSelection.worktreeScope,
    workspaceScope: effectiveSelection.workspaceScope,
    ...(effectiveSelection.commit !== undefined ? { commit: effectiveSelection.commit } : {}),
    ...(effectiveSelection.base !== undefined ? { base: effectiveSelection.base } : {}),
    ...(effectiveSelection.file !== undefined ? { filePath: effectiveSelection.file } : {}),
    autoSelectFirstFile: true,
    searchQuery: effectiveSearchQuery,
    ...(conversationId !== undefined ? { fallbackConversationId: conversationId, resetKey: conversationId } : {}),
  })

  const { worktreeEnabled, worktrees, activeCommits } = model

  const conversationWorktrees = useMemo(
    () => (worktreeEnabled ? filterActiveWorktreesForConversation(worktrees, conversationId) : []),
    [worktreeEnabled, worktrees, conversationId],
  )

  const showTargetSelector = conversationWorktrees.length > 0 || activeWorktreeId !== undefined
  const targetKey = activeWorktreeId !== undefined ? `wt:${activeWorktreeId}` : CURRENT_WORKSPACE_VALUE
  const targetOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showTargetSelector) return []
    const opts: SelectOption<string>[] = [
      {
        value: CURRENT_WORKSPACE_VALUE,
        label: t(CHG_COPY.workbenchCurrentWorkspace),
        icon: 'folder',
      },
    ]
    const seen = new Set<string>()
    for (const wt of conversationWorktrees) {
      const value = `wt:${wt.id}`
      seen.add(value)
      opts.push({
        value,
        label: formatWorktreeBranchLabel(wt),
        icon: 'git-branch',
        meta: wt.nodeId && wt.nodeId !== 'local' ? wt.nodeId : 'worktree',
      })
    }
    if (activeWorktreeId !== undefined && !seen.has(`wt:${activeWorktreeId}`)) {
      opts.push({
        value: `wt:${activeWorktreeId}`,
        label: activeWorktreeId,
        icon: 'git-branch',
        meta: 'worktree',
      })
    }
    return opts
  }, [showTargetSelector, conversationWorktrees, activeWorktreeId, locale])

  return (
    <ChangesInspectorStage
      mode="workbench"
      selection={activeSelection}
      model={model}
      targetSelectLabel={t(CHG_COPY.workbenchTargetLabel)}
      showTargetSelector={showTargetSelector}
      targetKey={targetKey}
      targetOptions={targetOptions}
      searchQuery={effectiveSearchQuery}
      onSearchQueryChange={(nextQuery) => {
        if (nextQuery === '') clearSearchQuery()
        else setSearchQuery(nextQuery)
      }}
      onSelectTarget={(next) => {
        if (next === CURRENT_WORKSPACE_VALUE) {
          clearSearchQuery()
          setSelection((prev) => ({
            worktreeScope: prev.worktreeScope,
            workspaceScope: prev.workspaceScope,
          }))
          return
        }
        if (next.startsWith('wt:')) {
          clearSearchQuery()
          setSelection((prev) => ({
            wt: next.slice(3),
            worktreeScope: 'all',
            workspaceScope: prev.workspaceScope,
          }))
        }
      }}
      onChangeScope={(nextScope) => {
        clearSearchQuery()
        setSelection((prev) => {
          if (prev.wt !== undefined) {
            const nextCommit = nextScope === 'committed' ? prev.commit : undefined
            return {
              wt: prev.wt,
              worktreeScope: nextScope as WorktreeDiffScope,
              workspaceScope: prev.workspaceScope,
              ...(nextCommit !== undefined ? { commit: nextCommit } : {}),
              ...(prev.base !== undefined ? { base: prev.base } : {}),
            }
          }
          const nextCommit = nextScope === 'commit' ? (prev.commit ?? activeCommits[0]?.oid) : undefined
          const nextBase = nextScope === 'since' ? prev.base : undefined
          return {
            worktreeScope: prev.worktreeScope,
            workspaceScope: nextScope as WorkspaceDiffScope,
            ...(nextCommit !== undefined ? { commit: nextCommit } : {}),
            ...(nextBase !== undefined ? { base: nextBase } : {}),
          }
        })
      }}
      onSelectCommit={(nextCommit) => {
        clearSearchQuery()
        setSelection((prev) => {
          const resolvedCommit = nextCommit === '' ? undefined : nextCommit
          const nextBase = prev.wt === undefined ? undefined : prev.base
          return {
            ...(prev.wt !== undefined ? { wt: prev.wt } : {}),
            worktreeScope: prev.worktreeScope,
            workspaceScope: prev.workspaceScope,
            ...(resolvedCommit !== undefined ? { commit: resolvedCommit } : {}),
            ...(nextBase !== undefined ? { base: nextBase } : {}),
          }
        })
      }}
      onSelectFile={(filePath) => {
        setSelection((prev) => ({
          ...prev,
          file: filePath,
        }))
      }}
      onStepFile={(filePath) => {
        setSelection((prev) => ({
          ...prev,
          file: filePath,
        }))
      }}
      onBackToFiles={() => {
        setSelection((prev) => {
          const { file: _dropped, ...rest } = prev
          return rest
        })
      }}
      onInspectRecentCommits={() => {
        if (activeCommits[0] === undefined) return
        clearSearchQuery()
        setSelection((prev) => ({
          ...(prev.wt !== undefined ? { wt: prev.wt } : {}),
          worktreeScope: prev.worktreeScope,
          workspaceScope: 'commit',
          commit: activeCommits[0]!.oid,
        }))
      }}
    />
  )
}
