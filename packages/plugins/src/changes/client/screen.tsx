/**
 * Full-screen / right-stage Git Diff Inspector (`screen:builtin:changes/inspector`).
 * Adapts URL screen params (`useScreenParams()`) to the shared adaptive `ChangesInspectorStage`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import { resolveLocalizedText, type LocalizedText, type SelectOption } from '@helmx/ui'
import { usePluginContext, usePluginLocale, useScreenParams } from '@helmx/plugin-client'
import { ChangesInspectorStage } from './ChangesInspectorStage.tsx'
import { CHG_COPY } from './copy.ts'
import {
  normalizeWorkspaceScopeParam,
  normalizeWorktreeScopeParam,
  type ChangesTargetSelection,
} from './diff-model.ts'
import {
  formatWorktreeBranchLabel,
  parsePositiveIntParam,
  readNonEmptyString,
} from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

export interface ChangesInspectorScreenProps extends Partial<ScreenProps> {}

export function ChangesInspectorScreen(props: ChangesInspectorScreenProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const screenScope = useScreenParams()

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({ ...(props.params ?? {}) }))
  const [searchQuery, setSearchQuery] = useState('')
  const params = screenScope?.params ?? props.params ?? localParams
  const setParamsFn = screenScope?.setParams ?? props.setParams

  const updateParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }): void => {
      if (setParamsFn !== undefined) {
        setParamsFn(patch, options)
        return
      }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined || v === '') delete next[k]
          else next[k] = v
        }
        return next
      })
    },
    [setParamsFn],
  )

  const paramWt = readNonEmptyString(params['wt'])
  const paramConv = parsePositiveIntParam(params['conv'])
  const paramTerm = readNonEmptyString(params['term'])
  const paramFile = readNonEmptyString(params['file'])
  const paramCommit = readNonEmptyString(params['commit'])
  const paramBase = readNonEmptyString(params['base'])

  const activeSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (paramWt !== undefined) return { kind: 'worktree', worktreeId: paramWt }
    if (paramConv !== undefined) return { kind: 'workspace', conversationId: paramConv }
    if (paramTerm !== undefined) return { kind: 'workspace', terminalId: paramTerm }
    if (ctx.conversationId !== undefined) return { kind: 'workspace', conversationId: ctx.conversationId }
    return undefined
  }, [paramWt, paramConv, paramTerm, ctx.conversationId])

  const worktreeScope = normalizeWorktreeScopeParam(params['scope'])
  const workspaceScope = normalizeWorkspaceScopeParam(params['scope'])

  const model = useChangesInspectorModel({
    selection: activeSelection,
    worktreeScope,
    workspaceScope,
    ...(paramCommit !== undefined ? { commit: paramCommit } : {}),
    ...(paramBase !== undefined ? { base: paramBase } : {}),
    ...(paramFile !== undefined ? { filePath: paramFile } : {}),
    autoSelectFirstFile: true,
    searchQuery,
    ...(ctx.conversationId !== undefined ? { fallbackConversationId: ctx.conversationId } : {}),
  })

  const {
    worktreeEnabled,
    worktrees,
    scopedWorktrees,
    scopedConversationId,
    targetKey,
    activeCommits,
  } = model

  const targetOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = []
    const seen = new Set<string>()
    if (scopedConversationId !== undefined) {
      const value = `conv:${scopedConversationId}`
      seen.add(value)
      opts.push({
        value,
        label: t(CHG_COPY.workbenchCurrentWorkspace),
        icon: 'folder',
        meta: `#${scopedConversationId}`,
      })
    }
    if (worktreeEnabled) {
      for (const wt of scopedWorktrees) {
        const value = `wt:${wt.id}`
        seen.add(value)
        opts.push({
          value,
          label: formatWorktreeBranchLabel(wt),
          icon: 'git-branch',
          meta: 'worktree',
        })
      }
      if (paramWt !== undefined && !seen.has(`wt:${paramWt}`)) {
        const matched = worktrees.find((wt) => wt.id === paramWt)
        if (matched !== undefined) {
          const value = `wt:${matched.id}`
          seen.add(value)
          opts.push({
            value,
            label: formatWorktreeBranchLabel(matched),
            icon: 'git-branch',
            meta: matched.status === 'removed' ? 'removed' : 'worktree',
          })
        }
      }
    }
    if (targetKey !== '' && !seen.has(targetKey)) {
      opts.unshift({
        value: targetKey,
        label:
          activeSelection?.kind === 'worktree'
            ? activeSelection.worktreeId
            : activeSelection?.terminalId !== undefined
              ? activeSelection.terminalId
              : `#${activeSelection?.conversationId}`,
        icon:
          activeSelection?.kind === 'worktree'
            ? 'git-branch'
            : activeSelection?.terminalId !== undefined
              ? 'terminal'
              : 'folder',
      })
    }
    return opts
  }, [scopedConversationId, scopedWorktrees, worktrees, worktreeEnabled, targetKey, activeSelection, paramWt, locale])

  return (
    <ChangesInspectorStage
      mode="screen"
      selection={activeSelection}
      model={model}
      targetSelectLabel={t(CHG_COPY.targetPlaceholder)}
      showTargetSelector={targetOptions.length > 1}
      targetKey={targetKey}
      targetOptions={targetOptions}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      onSelectTarget={(next) => {
        setSearchQuery('')
        if (next.startsWith('wt:')) {
          updateParams(
            { wt: next.slice(3), conv: undefined, term: undefined, scope: undefined, commit: undefined, base: undefined, file: undefined },
            { push: true },
          )
        } else if (next.startsWith('conv:')) {
          updateParams(
            { conv: next.slice(5), wt: undefined, term: undefined, scope: undefined, commit: undefined, base: undefined, file: undefined },
            { push: true },
          )
        } else if (next.startsWith('term:')) {
          updateParams(
            { term: next.slice(5), wt: undefined, conv: undefined, scope: undefined, commit: undefined, base: undefined, file: undefined },
            { push: true },
          )
        }
      }}
      onChangeScope={(nextScope) => {
        setSearchQuery('')
        if (activeSelection?.kind === 'worktree') {
          updateParams({
            scope: nextScope,
            commit: nextScope === 'committed' ? paramCommit : undefined,
            file: undefined,
          })
        } else {
          const defaultCommit = nextScope === 'commit' ? (paramCommit ?? activeCommits[0]?.oid) : undefined
          updateParams({
            scope: nextScope,
            commit: defaultCommit,
            base: nextScope === 'since' ? paramBase : undefined,
            file: undefined,
          })
        }
      }}
      onSelectCommit={(nextCommit) => {
        setSearchQuery('')
        if (activeSelection?.kind === 'worktree') {
          updateParams({
            scope: 'committed',
            commit: nextCommit === '' ? undefined : nextCommit,
            file: undefined,
          })
        } else {
          updateParams({
            scope: 'commit',
            commit: nextCommit === '' ? undefined : nextCommit,
            base: undefined,
            file: undefined,
          })
        }
      }}
      onSelectFile={(filePath) => {
        updateParams({ file: filePath }, paramFile === undefined ? { push: true } : undefined)
      }}
      onStepFile={(filePath) => {
        updateParams({ file: filePath })
      }}
      onBackToFiles={() => {
        updateParams({ file: undefined })
      }}
    />
  )
}
