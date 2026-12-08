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
import { formatWorktreeBranchLabel, parsePositiveIntParam, readNonEmptyString } from './inspector-helpers.ts'
import { useChangesInspectorModel } from './useChangesInspectorModel.ts'

export interface ChangesInspectorScreenProps extends Partial<ScreenProps> {}

const TARGET_CLEAR_PATCH = {
  wt: undefined,
  conv: undefined,
  term: undefined,
  scope: undefined,
  commit: undefined,
  base: undefined,
  file: undefined,
} as const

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
      if (setParamsFn) {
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
    if (paramWt) return { kind: 'worktree', worktreeId: paramWt }
    if (paramConv !== undefined) return { kind: 'workspace', conversationId: paramConv }
    if (paramTerm) return { kind: 'workspace', terminalId: paramTerm }
    return ctx.conversationId !== undefined ? { kind: 'workspace', conversationId: ctx.conversationId } : undefined
  }, [paramWt, paramConv, paramTerm, ctx.conversationId])

  const model = useChangesInspectorModel({
    selection: activeSelection,
    worktreeScope: normalizeWorktreeScopeParam(params['scope']),
    workspaceScope: normalizeWorkspaceScopeParam(params['scope']),
    ...(paramCommit ? { commit: paramCommit } : {}),
    ...(paramBase ? { base: paramBase } : {}),
    ...(paramFile ? { filePath: paramFile } : {}),
    autoSelectFirstFile: true,
    searchQuery,
    ...(ctx.conversationId !== undefined ? { fallbackConversationId: ctx.conversationId } : {}),
  })

  const { worktreeEnabled, worktrees, scopedWorktrees, scopedConversationId, targetKey, activeCommits } = model

  const targetOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = []
    const seen = new Set<string>()
    const push = (opt: SelectOption<string>): void => {
      if (seen.has(opt.value)) return
      seen.add(opt.value)
      opts.push(opt)
    }
    if (scopedConversationId !== undefined) {
      push({
        value: `conv:${scopedConversationId}`,
        label: t(CHG_COPY.workbenchCurrentWorkspace),
        icon: 'folder',
        meta: `#${scopedConversationId}`,
      })
    }
    if (worktreeEnabled) {
      for (const wt of scopedWorktrees) {
        push({ value: `wt:${wt.id}`, label: formatWorktreeBranchLabel(wt), icon: 'git-branch', meta: 'worktree' })
      }
      if (paramWt) {
        const matched = worktrees.find((wt) => wt.id === paramWt)
        if (matched) {
          push({
            value: `wt:${matched.id}`,
            label: formatWorktreeBranchLabel(matched),
            icon: 'git-branch',
            meta: matched.status === 'removed' ? 'removed' : 'worktree',
          })
        }
      }
    }
    if (targetKey !== '' && !seen.has(targetKey)) {
      const isWt = activeSelection?.kind === 'worktree'
      const isTerm = !isWt && activeSelection?.terminalId !== undefined
      opts.unshift({
        value: targetKey,
        label: isWt ? activeSelection.worktreeId : isTerm ? activeSelection.terminalId! : `#${activeSelection?.conversationId}`,
        icon: isWt ? 'git-branch' : isTerm ? 'terminal' : 'folder',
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
        const prefix = next.startsWith('wt:') ? 'wt' : next.startsWith('conv:') ? 'conv' : next.startsWith('term:') ? 'term' : undefined
        if (prefix) updateParams({ ...TARGET_CLEAR_PATCH, [prefix]: next.slice(prefix.length + 1) }, { push: true })
      }}
      onChangeScope={(nextScope) => {
        setSearchQuery('')
        if (activeSelection?.kind === 'worktree') {
          updateParams({ scope: nextScope, commit: nextScope === 'committed' ? paramCommit : undefined, file: undefined })
        } else {
          updateParams({
            scope: nextScope,
            commit: nextScope === 'commit' ? (paramCommit ?? activeCommits[0]?.oid) : undefined,
            base: nextScope === 'since' ? paramBase : undefined,
            file: undefined,
          })
        }
      }}
      onSelectCommit={(nextCommit) => {
        setSearchQuery('')
        const commit = nextCommit === '' ? undefined : nextCommit
        updateParams(
          activeSelection?.kind === 'worktree'
            ? { scope: 'committed', commit, file: undefined }
            : { scope: 'commit', commit, base: undefined, file: undefined },
        )
      }}
      onSelectFile={(filePath) => updateParams({ file: filePath }, paramFile === undefined ? { push: true } : undefined)}
      onStepFile={(filePath) => updateParams({ file: filePath })}
      onBackToFiles={() => updateParams({ file: undefined })}
    />
  )
}
