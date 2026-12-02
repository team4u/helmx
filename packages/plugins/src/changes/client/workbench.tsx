/**
 * Conversation right-stage Workbench `Changes` panel (`workbenchPanel` id `'changes'`,
 * `layout: 'full-bleed'`, `preferredWidth: 'wide'`).
 * Adapts local panel state + `props.params` to the shared adaptive `ChangesInspectorStage`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useMemo, useState, type ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { resolveLocalizedText, type LocalizedText, type SelectOption } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { WorkspaceDiffScope, WorktreeDiffScope } from '../../contracts-types.js'
import { ChangesInspectorStage } from './ChangesInspectorStage.tsx'
import { CHG_COPY } from './copy.ts'
import type { ChangesTargetSelection } from './diff-model.ts'
import {
  createInitialWorkbenchParamState,
  filterActiveWorktreesForConversation,
  formatWorktreeBranchLabel,
  reconcileWorkbenchParamState,
  type WorkbenchParamState,
} from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

const CURRENT_WORKSPACE_VALUE = '__workspace__'

export function ChangesWorkbenchPanel(props: Partial<WorkbenchPanelProps>): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const conversationId = props.conversation?.id ?? ctx.conversationId

  const [paramState, setParamState] = useState<WorkbenchParamState>(() =>
    createInitialWorkbenchParamState(conversationId, props.params),
  )

  // Reconcile prop-driven conversation/params transitions before effects run so stale targets never fire fetches.
  if (!Object.is(paramState.conversationId, conversationId) || !Object.is(paramState.paramsRef, props.params)) {
    setParamState(reconcileWorkbenchParamState(paramState, conversationId, props.params))
  }

  const activeWorktreeId = paramState.wt
  const activeSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (activeWorktreeId !== undefined) return { kind: 'worktree', worktreeId: activeWorktreeId }
    if (conversationId !== undefined) return { kind: 'workspace', conversationId }
    return undefined
  }, [activeWorktreeId, conversationId])

  const model = useChangesInspectorModel({
    selection: activeSelection,
    worktreeScope: paramState.worktreeScope,
    workspaceScope: paramState.workspaceScope,
    ...(paramState.commit !== undefined ? { commit: paramState.commit } : {}),
    ...(paramState.base !== undefined ? { base: paramState.base } : {}),
    ...(paramState.file !== undefined ? { filePath: paramState.file } : {}),
    autoSelectFirstFile: true,
    searchQuery: paramState.searchQuery,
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
      searchQuery={paramState.searchQuery}
      onSearchQueryChange={(nextQuery) => setParamState((prev) => ({ ...prev, searchQuery: nextQuery }))}
      onSelectTarget={(next) => {
        setParamState((prev) => {
          if (next === CURRENT_WORKSPACE_VALUE) {
            return {
              ...prev,
              wt: undefined,
              commit: undefined,
              base: undefined,
              file: undefined,
              searchQuery: '',
            }
          }
          if (next.startsWith('wt:')) {
            return {
              ...prev,
              wt: next.slice(3),
              worktreeScope: 'all',
              commit: undefined,
              base: undefined,
              file: undefined,
              searchQuery: '',
            }
          }
          return prev
        })
      }}
      onChangeScope={(nextScope) => {
        setParamState((prev) => {
          if (prev.wt !== undefined) {
            return {
              ...prev,
              searchQuery: '',
              file: undefined,
              worktreeScope: nextScope as WorktreeDiffScope,
              commit: nextScope === 'committed' ? prev.commit : undefined,
            }
          }
          return {
            ...prev,
            searchQuery: '',
            file: undefined,
            workspaceScope: nextScope as WorkspaceDiffScope,
            commit: nextScope === 'commit' ? (prev.commit ?? activeCommits[0]?.oid) : undefined,
            base: nextScope === 'since' ? prev.base : undefined,
          }
        })
      }}
      onSelectCommit={(nextCommit) => {
        setParamState((prev) => ({
          ...prev,
          searchQuery: '',
          file: undefined,
          base: prev.wt === undefined ? undefined : prev.base,
          commit: nextCommit === '' ? undefined : nextCommit,
        }))
      }}
      onSelectFile={(filePath) => {
        setParamState((prev) => ({ ...prev, file: filePath }))
      }}
      onStepFile={(filePath) => {
        setParamState((prev) => ({ ...prev, file: filePath }))
      }}
      onBackToFiles={() => {
        setParamState((prev) => ({ ...prev, file: undefined }))
      }}
      onInspectRecentCommits={() => {
        if (activeCommits[0] === undefined) return
        setParamState((prev) => ({
          ...prev,
          file: undefined,
          searchQuery: '',
          workspaceScope: 'commit',
          commit: activeCommits[0]!.oid,
          base: undefined,
        }))
      }}
    />
  )
}
