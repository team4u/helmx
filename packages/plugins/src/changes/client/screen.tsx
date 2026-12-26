/**
 * Full-screen / right-stage Git Diff Inspector (`screen:builtin:changes/inspector`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import { resolveLocalizedText, type LocalizedText } from '@helmx/ui'
import { readTrimmedStrings, usePluginContext, usePluginLocale, useScreenParams } from '@helmx/plugin-client'
import { ChangesInspectorStage } from './ChangesInspectorStage.tsx'
import { CHG_COPY } from './copy.ts'
import { normalizeWorkspaceScopeParam, normalizeWorktreeScopeParam, type ChangesTargetSelection } from './diff-model.ts'
import { parsePositiveIntParam } from './inspector-helpers.ts'
import { useChangesInspectorModel, useInspectorTargets } from './useChangesInspectorModel.ts'

export interface ChangesInspectorScreenProps extends Partial<ScreenProps> {}

const TARGET_CLEAR_PATCH = { wt: undefined, conv: undefined, term: undefined, scope: undefined, commit: undefined, base: undefined, file: undefined } as const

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
      if (setParamsFn) { setParamsFn(patch, options); return }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) { if (v === undefined || v === '') delete next[k]; else next[k] = v }
        return next
      })
    },
    [setParamsFn],
  )

  const { wt, term, file, commit, base } = readTrimmedStrings(params, ['wt', 'term', 'file', 'commit', 'base'])
  const paramConv = parsePositiveIntParam(params['conv'])
  const activeSelection = useMemo<ChangesTargetSelection | undefined>(() => {
    if (wt) return { kind: 'worktree', worktreeId: wt }
    if (paramConv !== undefined) return { kind: 'workspace', conversationId: paramConv }
    if (term) return { kind: 'workspace', terminalId: term }
    return ctx.conversationId !== undefined ? { kind: 'workspace', conversationId: ctx.conversationId } : undefined
  }, [wt, paramConv, term, ctx.conversationId])

  const model = useChangesInspectorModel({
    selection: activeSelection, worktreeScope: normalizeWorktreeScopeParam(params['scope']), workspaceScope: normalizeWorkspaceScopeParam(params['scope']),
    commit, base, filePath: file, autoSelectFirstFile: true, searchQuery, fallbackConversationId: ctx.conversationId,
  })

  const targets = useInspectorTargets(model, activeSelection)
  const changeScope = (scope: string, selected = commit) => {
    setSearchQuery('')
    const next = scope === 'committed' ? selected : scope === 'commit' ? selected ?? model.activeCommits[0]?.oid : undefined
    updateParams({ scope, commit: next || undefined, file: undefined, ...(wt ? {} : { base: scope === 'since' ? base : undefined }) })
  }

  return (
    <ChangesInspectorStage
      mode="screen" selection={activeSelection} model={model} targetSelectLabel={t(CHG_COPY.targetPlaceholder)}
      {...targets}
      searchQuery={searchQuery} onSearchQueryChange={setSearchQuery}
      onSelectTarget={(next) => {
        setSearchQuery('')
        const prefix = next.startsWith('wt:') ? 'wt' : next.startsWith('conv:') ? 'conv' : next.startsWith('term:') ? 'term' : undefined
        if (prefix) updateParams({ ...TARGET_CLEAR_PATCH, [prefix]: next.slice(prefix.length + 1) }, { push: true })
      }}
      onChangeScope={changeScope}
      onSelectCommit={value => changeScope(wt ? 'committed' : 'commit', value)}
      onSelectFile={(filePath) => updateParams({ file: filePath }, file === undefined ? { push: true } : undefined)}
      onStepFile={(filePath) => updateParams({ file: filePath })}
      onBackToFiles={() => updateParams({ file: undefined })}
    />
  )
}
