import type { HelmxLocale } from '@helmx/ui'
import type { ReactElement } from 'react'
import type { ConversationSummary, ScreenProps } from '@helmx/protocol/browser'
import { createBuiltinHostHarness } from './builtin-clients.js'
import { makeConversation, makePlugin } from './fixtures.js'

export interface ChangesViews {
  ChangesInspectorScreen: (p: Partial<ScreenProps>) => ReactElement
  ChangesWorkbenchPanel: (p: { conversation?: ConversationSummary; params?: Readonly<Record<string, unknown>> }) => ReactElement
}

export const changesConversation = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Session ${id}`, profileId: 'assistant', ownedBy: 'human', cwd: `/repo/conv-${id}`, model: 'faux/faux-1', stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000, ...overrides })

export const worktreePlugin = makePlugin({ id: 'builtin:worktree', actions: ['inspect_worktree', 'list_worktrees', 'inspect_worktree_file'], name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' }, version: '0.1.0', status: 'active' })
export interface ChangesOptions {
  locale?: HelmxLocale
  conversationId?: number
  conversations?: ConversationSummary[]
  worktreeEnabled?: boolean
  onAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}
export function changesHost(options: ChangesOptions, conversation = changesConversation(1)) {
  const plugin = makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, version: '0.1.0', status: 'active' })
  return createBuiltinHostHarness({
    ...options, pluginId: plugin.id, conversations: options.conversations ?? [conversation],
    plugins: options.worktreeEnabled === false ? [plugin] : [plugin, worktreePlugin],
  })
}

export const makeFileEntry = (path: string, status: 'M' | 'A' | 'D' = 'M', additions = 1, deletions = 0, binary = false) =>
  ({ path, status, additions, deletions, binary, untracked: false })

export const makeDiffRes = (filePath: string, rows: Array<{ kind: 'add' | 'remove' | 'context'; oldLine?: number; newLine?: number; text: string }>, extra: Record<string, unknown> = {}) => ({
  kind: 'diff', filePath, status: 'M', additions: 1, deletions: 1,
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: '@@ -1,1 +1,1 @@', rows }],
  ...extra,
})
