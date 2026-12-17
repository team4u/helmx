import * as React from 'react'
import { act } from 'react'
import assert from 'node:assert/strict'
import type { Root } from 'react-dom/client'
import type { AskSpec, ConversationSummary, PluginClientContext as PluginClientContextType, TimelineRendererProps, ToolViewProps } from '@helmx/protocol'
import type { CodeBlockViewProps, MarkdownViewProps, PluginClientHostPort, PluginSessionDocKey } from '@helmx/plugin-client'
import { createProxyMock } from '@helmx/test-kit'
import { loadTestActivityLine } from './builtin-clients.js'
import { actClick, actKey, flushMacrotask, resetHappyDom } from './dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides, type SpyPluginClientContext } from './fixtures.js'

const e = React.createElement
export const T0 = 1_700_000_000_000
const EMPTY_SESSION_DOC = Object.freeze({ hasValue: false, deleted: false, connected: false })
const EMPTY_ASKS: AskSpec[] = []
const EMPTY_SLOTS: ReadonlyArray<never> = []
const PLUGINS_SNAPSHOT = { plugins: [], screens: [] }
const noop = () => {}
const noopAsync = async (): Promise<undefined> => undefined

export interface SwarmClientComponents {
  SwarmToolView: (p: ToolViewProps) => React.ReactElement
  SwarmActiveTray: (p: { conversation?: ConversationSummary }) => React.ReactElement
  SwarmWorkbenchPanel: (p: { conversation?: ConversationSummary; params?: Readonly<Record<string, unknown>> }) => React.ReactElement
  SwarmBoardReportCard: (p: TimelineRendererProps) => React.ReactElement
  SwarmBoardWakeupCard: (p: TimelineRendererProps) => React.ReactElement
  SwarmSilentExitNudgeCard: (p: TimelineRendererProps) => React.ReactElement
}

export const expectMatches = (text: string, patterns: RegExp[]): void => { for (const re of patterns) assert.match(text, re) }
export const clickSel = async (root: ParentNode, sel: string, flush = false): Promise<void> => {
  await actClick(root.querySelector<HTMLElement>(sel)!)
  if (flush) await flushMacrotask(0)
}
export const actionPairs = (spy: SpyPluginClientContext) => spy.actionCalls.map(({ actionId, input }) => ({ actionId, input }))

export const convSummary = (id: number, title: string, extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({ id, title, profileId: 'coder', cwd: '/tmp', model: 'openai/gpt-5', thinkingLevel: '', stateChangeSeq: 1, completionSeq: 0, createdAt: 0, updatedAt: 0, ...extra })
export const coordConv = (title = '主控', tags = ['swarm-coordinator']): ConversationSummary => convSummary(50, title, { tags })
export const workerConv = (id = 51, title = 'author', tags = ['swarm-worker']): ConversationSummary => convSummary(id, title, { tags })

export const DEFAULT_SWARM_CONVERSATIONS: ConversationSummary[] = [
  convSummary(50, '主控协同任务', { tags: ['swarm-coordinator'] }),
  convSummary(51, 'author 工作区', { tags: ['swarm-worker'], status: 'working', doing: 'writing auth module' }),
  convSummary(52, 'verifier 审阅', { tags: ['swarm-worker'] }),
]

export const makeBoardGroup = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'grp-live', title: '协同审改组', objective: '零回归完成鉴权改造', coordinatorConversationId: 50,
  status: 'active', activeWorkerCount: 2, headSeq: 3, createdAt: Date.now() - 3 * 60_000, updatedAt: 2000, ...o,
})
export const makeBoardMember = (name: string, conversationId: number, o: Record<string, unknown> = {}): Record<string, unknown> => ({
  name, conversationId, profileId: 'coder', access: 'readwrite', isolation: 'inherit', nodeId: 'local',
  cwd: '/repo', lifecycle: 'active', readCursorSeq: 1, pendingWakeupSeq: 1, createdAt: 1000, liveState: 'working', ...o,
})
export const makeBoardPost = (seq: number, o: Record<string, unknown> = {}): Record<string, unknown> => {
  const to = (o['to'] as string[] | undefined) ?? ['verifier']
  return { seq, groupId: 'grp-live', from: 'author', to, resolvedTargets: to, wake: true, kind: 'handoff', refs: [], body: `Post #${seq}`, createdAt: 1000 + seq * 1000, ...o }
}
export const makeReceiptEntry = (id: string, meta: Record<string, unknown>, extraData: Record<string, unknown> = {}) => ({
  id, kind: 'helmx.input', data: { ...extraData, meta: { renderer: 'swarm:board-report', groupId: 'grp-live', ...meta } },
})
export const coordinatorIndexFixture = (): Record<string, unknown> => ({
  workers: [
    { conversationId: 51, coordinatorConversationId: 50, profileId: 'coder', groupId: 'grp-live', name: 'author', createdAt: 1000 },
    { conversationId: 52, coordinatorConversationId: 50, profileId: 'reviewer', groupId: 'grp-live', name: 'verifier', createdAt: 1000 },
  ],
  groups: [{ id: 'grp-live', title: '协同审改组', coordinatorConversationId: 50, status: 'active', activeWorkerCount: 2, headSeq: 3, createdAt: 1000, updatedAt: 2000 }],
})
export const boardViewFixture = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  group: makeBoardGroup(),
  headline: { text: 'author handoff #2 awaiting verifier', tone: 'info', kind: 'normal' },
  members: [
    makeBoardMember('author', 51, { isolation: 'worktree', cwd: '/repo-wt/author', worktreeId: 'wt-author-1', lastPostSeq: 2, liveState: 'done', model: 'openai/gpt-5' }),
    makeBoardMember('verifier', 52, { profileId: 'reviewer', access: 'readonly', pendingWakeupSeq: 2, liveState: 'working', model: 'anthropic/claude-sonnet-4-5' }),
  ],
  posts: [
    makeBoardPost(1, { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Implement token refresh in isolated worktree.', createdAt: 1100 }),
    makeBoardPost(2, {
      refs: [1], body: 'Token refresh implemented, ready for review.', createdAt: 1500,
      worktreeSnapshot: { worktreeId: 'wt-author-1', branch: 'helmx/author', commitsAhead: 2, dirtyCount: 1, changedFilesPreview: ['src/auth.ts'] },
    }),
  ],
  activeWorkingMembers: ['verifier'],
  ...o,
})
function digestPostBody(body: string, maxChars = 90): string {
  const first = body.split(/\r?\n/).map((l) => l.replaceAll(/\s+/g, ' ').trim()).find(Boolean) ?? ''
  return first.length <= maxChars ? first : `${first.slice(0, maxChars - 1)}…`
}

function toBoardStateDoc(board: Record<string, unknown>): Record<string, unknown> {
  const { posts: rawPosts, ...rest } = board
  const posts = Array.isArray(rawPosts) ? (rawPosts as Array<Record<string, unknown>>) : []
  const latest = posts.length > 0 ? posts[posts.length - 1] : undefined
  const frontline = rest['frontline'] ?? (latest ? {
    seq: latest['seq'], from: latest['from'],
    to: (Array.isArray(latest['resolvedTargets']) && latest['resolvedTargets'][0]) || (Array.isArray(latest['to']) && latest['to'][0]) || '',
    kind: latest['kind'], digest: digestPostBody(String(latest['body'] ?? ''), 90),
  } : undefined)
  const members = Array.isArray(rest['members'])
    ? (rest['members'] as Array<Record<string, unknown>>).map((m) => {
      const name = String(m['name'] ?? '')
      let authored: Record<string, unknown> | undefined
      let received: Record<string, unknown> | undefined
      let worktree: unknown
      for (let i = posts.length - 1; i >= 0; i -= 1) {
        const p = posts[i]!
        if (p['from'] === name) {
          if (!authored) authored = p
          if (worktree === undefined && p['worktreeSnapshot'] !== undefined) worktree = p['worktreeSnapshot']
        }
        const rt = Array.isArray(p['resolvedTargets']) ? p['resolvedTargets'] : []
        const to = Array.isArray(p['to']) ? p['to'] : []
        if (!received && (rt.includes(name) || to.includes(name))) received = p
      }
      const latestActivity = m['latestActivity'] ?? (authored
        ? { seq: authored['seq'], kind: authored['kind'], digest: digestPostBody(String(authored['body'] ?? ''), 90), direction: 'authored' }
        : received
          ? { seq: received['seq'], kind: received['kind'], digest: digestPostBody(String(received['body'] ?? ''), 90), direction: 'received' }
          : undefined)
      return {
        ...m,
        ...(latestActivity !== undefined ? { latestActivity } : {}),
        ...(m['worktree'] !== undefined ? {} : m['worktreeId'] !== undefined && worktree !== undefined ? { worktree } : {}),
      }
    })
    : rest['members']
  return { ...rest, members, ...(frontline !== undefined ? { frontline } : {}) }
}
export const makeClosedBoard = (groupOverrides: Record<string, unknown>, o: Record<string, unknown> = {}): Record<string, unknown> =>
  boardViewFixture({
    group: makeBoardGroup({ status: 'closed', activeWorkerCount: 0, ...groupOverrides }),
    headline: { text: 'Swarm group closed', tone: 'ok', kind: 'closed' },
    members: [], activeWorkingMembers: [], ...o,
  })
export const toolViewProps = (o: Partial<ToolViewProps> = {}): ToolViewProps => ({ callId: 'call-1', toolName: 'swarm_board_post', status: 'done', conversationId: 50, ...o })

export async function selectSwarmGroupOption(host: HTMLElement, predicate: (el: HTMLElement) => boolean, flush = false): Promise<HTMLElement[]> {
  await actKey(host.querySelector<HTMLButtonElement>('.sw-panel-switcher .helmx-select-trigger')!, 'Enter')
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  await actClick(options.find(predicate)!)
  if (flush) await flushMacrotask(0)
  return options
}

export type SwarmStubOptions = { docs?: Record<string, unknown>; sessionDocs?: Record<string, unknown>; conversationLives?: Record<number, unknown> }
export type SwarmMountOptions = { spy?: SpyPluginClientContext; ctx?: SpyHostOverrides; conversations?: ConversationSummary[]; serverNowMs?: number }
export type SwarmMountHandle = { host: HTMLElement; spy: SpyPluginClientContext; subscribedSessionKeys: PluginSessionDocKey[] }

export async function createSwarmDomHarness() {
  const [{ createRoot }, { MarkdownText, PluginClientContext, PluginClientHostContext }, { importBuiltinClientModule, mountSharedPluginNamespaces }] =
    await Promise.all([import('react-dom/client'), import('@helmx/plugin-client'), import('./builtin-clients.js')])
  mountSharedPluginNamespaces({ realHooks: true })
  const rawModule = await importBuiltinClientModule('builtin:swarm', 'index.tsx')
  const components = rawModule as unknown as SwarmClientComponents
  const conversationActivityLine = await loadTestActivityLine()

  let docs: Record<string, unknown> = {}
  let sessionStates: Record<string, { value: unknown; hasValue: boolean; deleted: boolean; connected: boolean }> = {}
  let conversationLives: Record<number, unknown> = {}
  let stubbedPostsByGroup = new Map<string, Array<Record<string, unknown>>>()
  const sessionListeners = new Set<() => void>()

  function setStubState(o: SwarmStubOptions): void {
    if (o.docs !== undefined) docs = o.docs
    if (o.sessionDocs !== undefined) {
      sessionStates = Object.fromEntries(
        Object.entries(o.sessionDocs).filter(([, v]) => v !== undefined).map(([k, v]) => [k, { value: v, hasValue: true, deleted: false, connected: true }]),
      )
      for (const listener of [...sessionListeners]) listener()
    }
    if (o.conversationLives !== undefined) conversationLives = o.conversationLives
  }
  const stubBoard = (board?: Record<string, unknown>, index = coordinatorIndexFixture(), extra?: SwarmStubOptions) => {
    stubbedPostsByGroup = new Map()
    if (board !== undefined) {
      const g = board['group'] as { id?: string } | undefined
      if (g?.id && Array.isArray(board['posts'])) stubbedPostsByGroup.set(g.id, board['posts'] as Array<Record<string, unknown>>)
    }
    setStubState({ docs: { index, 'board-badges': { byConversation: {} } }, ...(board !== undefined ? { sessionDocs: { 'builtin:swarm/board-state/50': toBoardStateDoc(board) } } : {}), ...extra })
  }
  const resetDefaultStubs = () => {
    stubbedPostsByGroup = new Map()
    setStubState({ docs: { index: { workers: [], groups: [] }, 'board-badges': { byConversation: {} } }, sessionDocs: {}, conversationLives: {} })
  }
  resetDefaultStubs()

  let sharedHost: HTMLDivElement | undefined
  let sharedRoot: Root | undefined
  let mountSeq = 0
  const defaultCallAction = async (actionId: string, input?: Record<string, unknown>): Promise<unknown> => {
    if (actionId !== 'board_read') return {}
    const gid = typeof input?.['groupId'] === 'string' ? input['groupId'] : ''
    const all = stubbedPostsByGroup.get(gid) ?? []
    if (Array.isArray(input?.['seqs'])) {
      const wanted = new Set(input['seqs'] as number[])
      return { groupId: gid, headSeq: all.at(-1)?.['seq'] ?? 0, posts: all.filter((p) => wanted.has(Number(p['seq']))) }
    }
    const limit = typeof input?.['limit'] === 'number' ? input['limit'] : 50
    if (typeof input?.['sinceSeq'] === 'number') {
      const sinceSeq = input['sinceSeq']
      return { groupId: gid, headSeq: all.at(-1)?.['seq'] ?? 0, posts: all.filter((p) => Number(p['seq']) > sinceSeq).slice(0, limit) }
    }
    return { groupId: gid, headSeq: all.at(-1)?.['seq'] ?? 0, posts: all.slice(-limit) }
  }
  const makeSpyCtx = (o: SpyHostOverrides = {}): SpyPluginClientContext => makeSpyHost({ pluginId: 'builtin:swarm', theme: 'dark', conversationId: 50, callAction: defaultCallAction, ...o })

  async function withMount<T>(element: React.ReactElement, fn: (m: SwarmMountHandle) => Promise<T> | T, opts: SwarmMountOptions = {}): Promise<T> {
    if (!sharedHost?.isConnected || sharedRoot === undefined) {
      sharedHost = document.createElement('div')
      document.body.appendChild(sharedHost)
      sharedRoot = createRoot(sharedHost)
    }
    const spy = opts.spy ?? makeSpyCtx(opts.ctx)
    const conversations = opts.conversations ?? DEFAULT_SWARM_CONVERSATIONS
    const pluginDocs = Object.fromEntries(Object.entries(docs).filter(([, v]) => v !== undefined).map(([k, v]) => [`builtin:swarm/${k}`, v]))
    const subscribedSessionKeys: PluginSessionDocKey[] = []
    const hostPort = createProxyMock<PluginClientHostPort>(
      {
        getAuthenticated: () => false,
        getTheme: () => 'dark',
        getConversations: () => conversations,
        getConversationSummary: (id: number) => conversations.find((c) => c.id === id),
        getConversationLive: (id: number) => conversationLives[id],
        getConversationPendingAsks: () => EMPTY_ASKS,
        getLoadError: () => undefined,
        getPluginsSnapshot: () => PLUGINS_SNAPSHOT,
        slots: { collectItems: () => EMPTY_SLOTS, renderItem: () => null },
        getPluginDocValue: (k: string) => (Object.hasOwn(pluginDocs, k) ? pluginDocs[k] : undefined),
        ensurePluginDoc: noopAsync,
        subscribeSessionDoc: (k: PluginSessionDocKey, listener?: () => void) => {
          subscribedSessionKeys.push(k)
          if (listener) sessionListeners.add(listener)
          return () => { if (listener) sessionListeners.delete(listener) }
        },
        getSessionDocState: (k: PluginSessionDocKey) => sessionStates[`${k.pluginId}/${k.docName}/${k.conversationId}`] ?? EMPTY_SESSION_DOC,
        loadConversationDetail: noopAsync,
        getServerNow: opts.serverNowMs !== undefined ? () => opts.serverNowMs! : undefined,
        conversationActivityLine,
        markdown: {
          view: ({ text, className, onLinkClick, conversationId }: MarkdownViewProps) =>
            e('div', { className: className ? `msg-ai-body ${className}` : 'msg-ai-body', ...(conversationId !== undefined ? { 'data-md-conv-id': String(conversationId) } : {}) }, e(MarkdownText, { text, onLinkClick })),
          codeBlock: ({ code }: CodeBlockViewProps) => e('pre', null, code),
        },
      },
      (prop) => (prop.startsWith('subscribe') ? () => noop : prop === 'getConversationDetail' ? () => undefined : undefined),
    )
    const renderKey = ++mountSeq
    await act(async () => {
      sharedRoot!.render(e(PluginClientHostContext.Provider, { value: hostPort }, e(PluginClientContext.Provider, { value: spy as PluginClientContextType }, e(React.Fragment, { key: renderKey }, element))))
    })
    await act(async () => {})
    try { return await fn({ host: sharedHost, spy, subscribedSessionKeys }) }
    finally { if (sharedRoot !== undefined) act(() => sharedRoot?.render(null)) }
  }

  function dispose(): void {
    if (sharedRoot !== undefined) { act(() => sharedRoot?.unmount()); sharedRoot = undefined }
    sharedHost?.remove(); sharedHost = undefined; resetDefaultStubs(); resetHappyDom()
  }

  return { rawModule, components, makeSpyCtx, setStubState, stubBoard, resetDefaultStubs, withMount, dispose }
}

export type SwarmDomHarness = Awaited<ReturnType<typeof createSwarmDomHarness>>
