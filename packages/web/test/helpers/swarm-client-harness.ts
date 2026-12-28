import { afterAll, afterEach } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import assert from 'node:assert/strict'
import type { ConversationLive, ConversationSummary, TimelineRendererProps, ToolDetailProps } from '@helmx/protocol'
import type { PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { importBuiltinClientModule } from './builtin-clients.js'
import { createSessionDocHost } from './plugin-session-doc.js'
import { actClick, actKey, flushMacrotask, resetHappyDom } from './dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides, type SpyPluginClientContext } from './fixtures.js'
import { makeGroup, makePost, boardViewFixture as fixedBoard } from './swarm-board.js'
export { T0, makeMember as makeBoardMember } from './swarm-board.js'
export interface SwarmClientComponents {
  SwarmToolDetail: (p: ToolDetailProps) => React.ReactElement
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
  convSummary(52, 'verifier 审阅', { tags: ['swarm-worker'], model: 'anthropic/claude-sonnet-4-5' }),
]

// DOM scenarios use relative age and wider post intervals than the fixed-clock model cases.
export const makeBoardGroup = (o: Record<string, unknown> = {}): Record<string, unknown> =>
  makeGroup({ createdAt: Date.now() - 3 * 60_000, updatedAt: 2000, ...o })
export const makeBoardPost = (seq: number, o: Record<string, unknown> = {}): Record<string, unknown> =>
  makePost(seq, { createdAt: 1000 + seq * 1000, ...o })
export const makeReceiptEntry = (id: number, meta: Record<string, unknown>, extraData: Record<string, unknown> = {}) => ({
  id, kind: 'helmx.input', data: { ...extraData, meta: { renderer: 'swarm:board-report', groupId: 'grp-live', ...meta } },
})
export const coordinatorIndexFixture = (): Record<string, unknown> => ({
  workers: [
    { conversationId: 51, coordinatorConversationId: 50, profileId: 'coder', groupId: 'grp-live', name: 'author', createdAt: 1000 },
    { conversationId: 52, coordinatorConversationId: 50, profileId: 'reviewer', groupId: 'grp-live', name: 'verifier', createdAt: 1000 },
  ],
  groups: [{ id: 'grp-live', title: '协同审改组', coordinatorConversationId: 50, status: 'active', activeWorkerCount: 2, headSeq: 3, createdAt: 1000, updatedAt: 2000 }],
})
export const boardViewFixture = (o: Record<string, unknown> = {}) => fixedBoard({ group: makeBoardGroup(), ...o })
function digestPostBody(body: string, maxChars = 90): string {
  const first = body.split(/\r?\n/).map((l) => l.replaceAll(/\s+/g, ' ').trim()).find(Boolean) ?? ''
  return first.length <= maxChars ? first : `${first.slice(0, maxChars - 1)}…`
}

function toBoardStateDoc(board: Record<string, unknown>): Record<string, unknown> {
  const { posts: rawPosts, ...rest } = board
  const posts = Array.isArray(rawPosts) ? (rawPosts as Array<Record<string, unknown>>) : []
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
  return { ...rest, members }
}
export function boardStatusFixture({ posts: _posts, ...status }: Record<string, unknown>) { return status }
export function boardReadFixture(board: Record<string, unknown>) {
  const { id, headSeq } = board['group'] as { id: string; headSeq: number }
  return { groupId: id, headSeq, posts: board['posts'] }
}
export const makeClosedBoard = (groupOverrides: Record<string, unknown>, o: Record<string, unknown> = {}): Record<string, unknown> =>
  boardViewFixture({
    group: makeBoardGroup({ status: 'closed', activeWorkerCount: 0, ...groupOverrides }),
    headline: { text: 'Swarm group closed', tone: 'ok', kind: 'closed' },
    members: [], activeWorkingMembers: [], ...o,
  })
export const toolDetailProps = (o: Partial<ToolDetailProps> = {}): ToolDetailProps => ({ onClose: () => {}, callId: 'call-1', toolName: 'swarm_board_post', status: 'done', conversationId: 50, ...o })

export async function selectSwarmGroupOption(host: HTMLElement, predicate: (el: HTMLElement) => boolean, flush = false): Promise<HTMLElement[]> {
  await actKey(host.querySelector<HTMLButtonElement>('.sw-panel-switcher .helmx-select-trigger')!, 'Enter')
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  await actClick(options.find(predicate)!)
  if (flush) await flushMacrotask(0)
  return options
}

export type SwarmStubOptions = { docs?: Record<string, unknown>; sessionDocs?: Record<string, unknown>; conversationLives?: Record<number, ConversationLive> }
export type SwarmMountOptions = { spy?: SpyPluginClientContext; ctx?: SpyHostOverrides; conversations?: ConversationSummary[]; serverNowMs?: number }
export type SwarmMountHandle = { previews: number[][]; host: HTMLElement; spy: SpyPluginClientContext; subscribedSessionKeys: PluginSessionDocKey[] }

export async function createSwarmDomHarness() {
  const rawModule = await importBuiltinClientModule('builtin:swarm', 'index.tsx')
  const components = rawModule as unknown as SwarmClientComponents
  let docs: Record<string, unknown> = {}
  let conversationLives: Record<number, ConversationLive> = {}
  let sessionDocs: Record<string, PluginSessionDocState> = {}
  let stubbedPostsByGroup = new Map<string, Array<Record<string, unknown>>>()
  const sessions = new Set<ReturnType<typeof createSessionDocHost>>()

  function setStubState(o: SwarmStubOptions): void {
    if (o.docs !== undefined) docs = o.docs
    if (o.conversationLives !== undefined) conversationLives = o.conversationLives
    for (const { store } of sessions) {
      const pluginDocs = Object.fromEntries(Object.entries(docs).map(([key, value]) => [`builtin:swarm/${key}`, value]))
      store.updateLive(live => ({ ...live, pluginDocs, conversationLives }))
    }
    if (o.sessionDocs !== undefined) {
      const previous = sessionDocs
      sessionDocs = Object.fromEntries(Object.entries(o.sessionDocs).filter(([, v]) => v !== undefined)
        .map(([key, value]) => [key, { value, hasValue: true, deleted: false, connected: true }]))
      for (const key of new Set([...Object.keys(previous), ...Object.keys(sessionDocs)])) {
        for (const session of sessions) session.setSessionState(key, sessionDocs[key])
      }
    }
  }
  function interruptBoardSubscription(conversationId: number): void {
    const key = `builtin:swarm/board-state/${conversationId}`
    const current = sessionDocs[key]
    if (!current) throw new Error(`No board subscription fixture for conversation ${conversationId}`)
    const interrupted = { ...current, connected: false, error: 'Subscription interrupted' }
    sessionDocs[key] = interrupted
    for (const session of sessions) session.setSessionState(key, interrupted)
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
    const spy = opts.spy ?? makeSpyCtx(opts.ctx)
    const session = createSessionDocHost('builtin:swarm', 'board-state', sessionDocs, {
      conversations: opts.conversations ?? DEFAULT_SWARM_CONVERSATIONS, docs, conversationLives,
    })
    session.hostPort.getAuthenticated = () => false
    if (opts.serverNowMs !== undefined) session.hostPort.getServerNow = () => opts.serverNowMs!
    sessions.add(session)
    try {
      return await session.withRoot(spy, element, async ({ host }) => {
        await act(async () => {})
        return fn({ host, spy, previews: session.previews, subscribedSessionKeys: session.subscribedKeys })
      })
    } finally {
      sessions.delete(session)
      session.store.dispose()
    }
  }

  afterEach(resetDefaultStubs)
  afterAll(() => {
    resetDefaultStubs()
    resetHappyDom()
  })
  return { rawModule, components, makeSpyCtx, setStubState, stubBoard, interruptBoardSubscription, resetDefaultStubs, withMount }
}
