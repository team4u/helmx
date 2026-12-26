import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ArtifactMetadata, ConversationSummary, PluginUiContribution } from '@helmx/protocol'
import type { TimelineItem } from '../src/conversation/timeline-model.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mockMatchMedia,
  mountDomRoot,
  setNativeControlValue,
  waitForCondition,
  withMockClipboard,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { deferred, jsonResponse, makeConversation as makeBaseConv, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { resetSessionDocSubscriptions } from '../src/lib/session-docs.js'
import { resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import type { NormalizedComposerInsertPayload } from '../src/conversation/conversation-stores.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { TimelineFixture: ConversationTimeline } = await import('./helpers/timeline-fixture.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { BoundWorkbenchPane, RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { clearPendingComposerInserts, registerComposerInsertTarget } = await import('../src/conversation/conversation-stores.js')
const { HELMX_ARTIFACT_DRAG_MIME } = await import('../src/conversation/composer-drag-drop.js')

const e = React.createElement
const origCreateObjectUrl = URL.createObjectURL
const origRevokeObjectUrl = URL.revokeObjectURL
const mountedRoots: MountedDomRoot[] = []

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeBaseConv(id, {
    title: `测试会话 ${id}`,
    cwd: '/root/code/helm',
    model: 'faux/model',
    thinkingLevel: 'medium',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  })

const makeArtifact = (id: string, kind: ArtifactMetadata['kind'], name: string, mimeType = 'text/plain', size = 128, conversationId = 1): ArtifactMetadata => ({
  id, conversationId, kind, name, path: `artifacts/${conversationId}/${name}`, mimeType, size, createdAt: 1_700_000_000_000,
})

const detailsMap = (convs: ConversationSummary[]) => Object.fromEntries(convs.map((c) => [c.id, { ...c, entries: [] }]))

const openPickerMenu = async (btn: HTMLButtonElement) => {
  await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
  return [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
}

const closePickerMenu = async (el: HTMLElement | null | undefined) => {
  await actKey(el, 'Escape')
  await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
}

const makeTimelineWithProcessTurns = (p: string): TimelineItem[] => [
  {
    kind: 'assistant', key: `${p}:turn:1`, entryIds: [1], live: false,
    segments: [
      {
        kind: 'step-group', key: `${p}:steps:1`, stepCount: 2,
        steps: [
          { kind: 'thinking', thinking: { key: `${p}:think:1`, text: `${p}-早期思考内容` } },
          { kind: 'tool', tool: { key: `${p}:tool:1`, callId: `${p}:call-1`, toolName: 'read_file', input: { path: 'README.md' }, status: 'done', isError: false, resultText: 'README' } },
        ],
      },
      { kind: 'text', key: `${p}:txt:1`, text: `${p} 第一轮答复` },
    ],
  },
  {
    kind: 'assistant', key: `${p}:turn:2`, entryIds: [2], live: false,
    segments: [
      {
        kind: 'step-group', key: `${p}:steps:2`, stepCount: 2,
        steps: [
          { kind: 'thinking', thinking: { key: `${p}:think:2`, text: `${p}-最新思考推理详情` } },
          { kind: 'tool', tool: { key: `${p}:tool:2`, callId: `${p}:call-2`, toolName: 'bash', input: { command: 'pnpm test' }, status: 'done', isError: false, resultText: 'pass' } },
        ],
      },
      { kind: 'text', key: `${p}:txt:2`, text: `${p} 最新一轮答复` },
    ],
  },
  { kind: 'assistant', key: `${p}:turn:3-plain`, entryIds: [3], live: false, segments: [{ kind: 'text', key: `${p}:txt:3`, text: `${p} 纯文本无过程步骤答复` }] },
]

function mountNode() {
  let cur: MountedDomRoot | undefined
  return {
    get host() { return cur!.host },
    render: async (store: HelmxExternalStore, node: React.ReactNode) => {
      const el = e(HostStoreProviders, { value: store }, node)
      if (!cur) {
        cur = await mountDomRoot(el)
        mountedRoots.push(cur)
      } else {
        await cur.rerender(el)
      }
    },
  }
}

describe('timeline-workbench-ux', () => {
  afterEach(() => {
    for (const m of mountedRoots.splice(0)) m.unmount()
    document.body.innerHTML = ''
    URL.createObjectURL = origCreateObjectUrl
    URL.revokeObjectURL = origRevokeObjectUrl
    localStorage.removeItem('helmx:locale')
    resetSessionDocSubscriptions()
    resetPluginClientCache()
    resetStandbyDrafts()
  })

  test('ConversationTimeline Ctrl+O 仅作用于目标面板最新含过程回合且与手动点击不冲突', async () => {
    const [convPrimary, convSplit, convDrawer] = [makeConv(1), makeConv(2), makeConv(3)]
    const drawerItems: TimelineItem[] = [{
      kind: 'assistant', key: 'drawer:turn:only-think', entryIds: [1], live: false,
      segments: [{ kind: 'step-group', key: 'drawer:steps:1', stepCount: 1, steps: [{ kind: 'thinking', thinking: { key: 'drawer:think:1', text: '抽屉内单条思考' } }] }],
    }]
    const store = makeTestStore({ conversations: [convPrimary, convSplit, convDrawer], conversationDetails: detailsMap([convPrimary, convSplit, convDrawer]) })
    const ui = mountNode()
    await ui.render(store, e('div', null,
      e('div', { 'data-helmx-panel': 'primary', id: 'panel-primary' },
        e(ConversationTimeline, { conversation: convPrimary, detailEntries: [], timelineItems: makeTimelineWithProcessTurns('primary'), onRequestEdit: () => {} }),
        e('div', { className: 'conversation-drawer', id: 'panel-drawer' },
          e(ConversationTimeline, { conversation: convDrawer, detailEntries: [], timelineItems: drawerItems, onRequestEdit: () => {} })),
      ),
      e('div', { 'data-helmx-panel': 'split', id: 'panel-split' },
        e(ConversationTimeline, { conversation: convSplit, detailEntries: [], timelineItems: makeTimelineWithProcessTurns('split'), onRequestEdit: () => {} })),
    ))

    const primaryRoot = ui.host.querySelector('#panel-primary > .timeline-container')!
    const drawerRoot = ui.host.querySelector('#panel-drawer > .timeline-container')!
    const splitRoot = ui.host.querySelector('#panel-split > .timeline-container')!
    const primaryToggles = [...primaryRoot.querySelectorAll<HTMLButtonElement>('[data-process-toggle="root"]')]
    assert.equal(primaryToggles.length, 2)
    const p1 = primaryToggles[0]!
    const p2 = primaryRoot.querySelector<HTMLButtonElement>('[data-latest-process-turn="true"] [data-process-toggle="root"]')!
    const s2 = splitRoot.querySelector<HTMLButtonElement>('[data-latest-process-turn="true"] [data-process-toggle="root"]')!
    const d1 = drawerRoot.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
    const states = () => [p1, p2, s2, d1].map((b) => b.getAttribute('aria-expanded'))
    const fireCtrlO = (panel: 'primary' | 'split') =>
      act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel } })) })

    assert.deepEqual(states(), ['false', 'false', 'false', 'false'])
    await fireCtrlO('primary')
    assert.deepEqual(states(), ['false', 'true', 'false', 'false'])
    assert.ok(primaryRoot.querySelector('[data-latest-process-turn="true"] .trace-group-steps button[aria-haspopup="dialog"]'))
    assert.ok(!document.querySelector('.helmx-timeline-detail'))
    await fireCtrlO('primary')
    assert.equal(p2.getAttribute('aria-expanded'), 'false')
    const latestShell = primaryRoot.querySelector<HTMLButtonElement>('[data-latest-process-turn="true"] [data-process-toggle="shell"]')!
    await actClick(latestShell)
    await actClick(p2)
    assert.equal(p2.getAttribute('aria-expanded'), 'true')
    await fireCtrlO('primary')
    assert.equal(p2.getAttribute('aria-expanded'), 'false')
    await actClick(latestShell)
    await actClick(p2)
    await actClick(p2)
    assert.equal(p2.getAttribute('aria-expanded'), 'false')
    await fireCtrlO('primary')
    assert.equal(p2.getAttribute('aria-expanded'), 'true')
    await fireCtrlO('split')
    assert.equal(s2.getAttribute('aria-expanded'), 'true')

    await ui.render(store, e('div', { 'data-helmx-panel': 'primary' },
      e(ConversationTimeline, { conversation: convPrimary, detailEntries: [], timelineItems: drawerItems, onRequestEdit: () => {} })))
    const soloShell = ui.host.querySelector('[data-process-toggle="shell"]')!
    assert.equal(soloShell.getAttribute('aria-expanded'), 'false')
    await fireCtrlO('primary')
    assert.equal(soloShell.getAttribute('aria-expanded'), 'true')
    assert.ok(ui.host.querySelector('button[aria-haspopup="dialog"]') && !document.querySelector('.helmx-timeline-detail'))
    await fireCtrlO('primary')
    assert.equal(soloShell.getAttribute('aria-expanded'), 'false')
    await fireCtrlO('primary')
    assert.equal(soloShell.getAttribute('aria-expanded'), 'true')
  })

  test('ConversationPane 顶栏、标题 Popover、分屏按钮顺序，以及父会话/分叉（含已删除源）/右侧舞台血缘导航', async () => {
    const conv = makeConv(42, { title: '端到端联调主会话', profileId: 'coder', nodeId: 'gpu-box-1', cwd: '/srv/projects/.helmx-worktrees/helm-12345678', ownedBy: 'helmx' })
    const baseStore = makeTestStore({
      profiles: [{ id: 'coder', name: 'Build Assistant', tags: [] }],
      conversations: [conv],
      conversationDetails: detailsMap([conv]),
      conversationArtifacts: { 42: [makeArtifact('spill-only', 'spill', 'tool-out.txt')] },
    })
    const ui = mountNode()
    await ui.render(baseStore, e(ConversationPane, { conversationId: 42 }))
    // New topic never becomes a second top bar button (it is a `···` menu item sharing the tab bar `+` commit);
    // the conversation top bar keeps only the workbench toggle.
    assert.ok(ui.host.querySelector('button[aria-label^="New topic"]') === null && ui.host.querySelector('.conv-new-topic-btn') === null)
    const workbenchBtn = ui.host.querySelector<HTMLButtonElement>('button[aria-label="Workbench"]')!
    assert.equal(workbenchBtn.querySelector('.pane-action-label')?.textContent, 'Workbench')
    assert.equal(workbenchBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(workbenchBtn.getAttribute('data-badge-tone'), null)

    const titleButton = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')!
    assert.match(ui.host.querySelector('.env-subtitle-full')?.textContent ?? '', /^Build Assistant · @gpu-box-1:/)
    await actClick(titleButton)
    const popover = document.body.querySelector('.conversation-title-popover')!
    assert.equal(popover.querySelector('.conversation-preview-id')?.textContent, '#42')
    assert.equal(popover.querySelector('.conversation-preview-facts')?.textContent, 'Build Assistant · @gpu-box-1')
    assert.equal(popover.querySelector('.conversation-title-directory-leaf')?.textContent, '/helm-12345678')
    assert.match(popover.querySelector('.conversation-title-footer')?.textContent ?? '', /Ownership Helmx/)
    await withMockClipboard(async (clipboard) => {
      const copy = popover.querySelector<HTMLButtonElement>('button[aria-label="Copy working directory"]')!
      await actClick(copy)
      assert.equal(clipboard.lastText(), conv.cwd)
      assert.equal(copy.getAttribute('data-copied'), 'true')
    })

    await actClick(workbenchBtn)
    assert.equal(baseStore.getRightOpen(), true)
    assert.ok(workbenchBtn.classList.contains('btn-primary') && workbenchBtn.getAttribute('aria-pressed') === 'true')
    await actClick(workbenchBtn)
    assert.equal(baseStore.getRightOpen(), false)
    assert.equal(baseStore.zustand.getState().locationTargets.rightCollapsed, true)
    assert.ok(baseStore.getRightStage().tabs.length > 0)

    await ui.render(baseStore, e(ConversationPane, { conversationId: 42, isSplit: true }))
    assert.ok(ui.host.querySelector('.right-conv-surface-bar') === null && ui.host.querySelector('.split-close-btn') === null)
    const actionsEl = ui.host.querySelector('.pane-actions')!
    assert.ok([...actionsEl.querySelectorAll('button[aria-label]')].every((b) => b.getAttribute('aria-label') !== 'Workbench'))

    // 父会话回退；分叉来源只保留在标题浮层（含 en/zh-CN、已删除源有无 entryId）
    const parent = makeConv(41, { title: '原始探索' })
    const child = makeConv(42, { title: '子任务', parentConversationId: 41 })
    const forked = makeConv(48, { title: '分叉实验', forkedFrom: { conversationId: 41, entryId: 12 } })
    const storeRel = makeTestStore({
      conversations: [parent, child, forked],
      conversationDetails: detailsMap([child, forked]),
      primaryTarget: { kind: 'conversation', conversationId: 48 },
    })
    await ui.render(storeRel, e(ConversationPane, { key: 'child', conversationId: 42 }))
    const parentBtn = ui.host.querySelector<HTMLButtonElement>('.pane-parent-link')!
    assert.ok(parentBtn.textContent?.includes('原始探索'))
    await actClick(parentBtn)
    assert.deepEqual(storeRel.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })

    await ui.render(storeRel, e(ConversationPane, { key: 'forked', conversationId: 48 }))
    assert.ok(ui.host.querySelector('.pane-fork-link, .pane-fork-deleted') === null)
    await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
    assert.match(document.body.querySelector('.pane-title-popover')!.textContent ?? '', /Forked from.*#41 · entry #12/s)
    await act(async () => { storeRel.setLocale('zh-CN') })
    assert.match(document.body.querySelector('.pane-title-popover')!.textContent ?? '', /分叉自.*#41 · 条目 #12/s)
    await actClick(document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link.mono')!)
    assert.deepEqual(storeRel.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })

    // 已删除分叉源（有/无 entryId）
    const orphanWithEntry = makeConv(43, { title: '孤立分叉', profileId: 'unlisted-agent', forkedFrom: { conversationId: 41, entryId: 9 } })
    const orphanNoEntry = makeConv(45, { title: '无锚点孤立分叉', forkedFrom: { conversationId: 41 } })
    const orphanStore = makeTestStore({
      conversations: [orphanWithEntry, orphanNoEntry],
      conversationDetails: detailsMap([orphanWithEntry, orphanNoEntry]),
      primaryTarget: { kind: 'conversation', conversationId: 43 },
    })
    await ui.render(orphanStore, e(ConversationPane, { key: 'orphan-43', conversationId: 43 }))
    assert.ok(ui.host.querySelector('.pane-fork-link, .pane-fork-deleted') === null)
    const tBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')!
    await actClick(tBtn)
    assert.match(ui.host.querySelector('.env-subtitle-full')?.textContent ?? '', /^unlisted-agent · /)
    assert.equal(document.body.querySelector('.pane-title-popover .conversation-preview-facts')?.textContent, 'unlisted-agent · @local')
    assert.match(document.body.querySelector('.pane-title-popover')!.textContent ?? '', /#41 · entry #9 \(deleted\)/)
    await act(async () => { orphanStore.setLocale('zh-CN') })
    assert.match(document.body.querySelector('.pane-title-popover')!.textContent ?? '', /#41 · 条目 #9（已删除）/)
    assert.ok(document.body.querySelector('.pane-title-popover button.pane-title-meta-link.mono') === null)
    await actClick(tBtn)

    await act(async () => { orphanStore.setLocale('en') })
    await ui.render(orphanStore, e(ConversationPane, { key: 'orphan-45', conversationId: 45 }))
    await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
    const pop2 = document.body.querySelector('.pane-title-popover')!.textContent ?? ''
    assert.match(pop2, /#41 \(deleted\)/)
    assert.doesNotMatch(pop2, /entry #/)
    await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))

    // 右侧舞台隐藏父会话返回芯片、血缘归入可点击标题浮层；分叉来源在主/右舞台都不占顶栏
    const allConvs = [
      makeConv(1, { title: '根主会话' }),
      makeConv(12, { title: '中间子代理', parentConversationId: 1 }),
      makeConv(15, { title: '孙子代理', parentConversationId: 12 }),
      makeConv(40, { title: '父会话' }),
      makeConv(41, { title: '源会话' }),
      makeConv(42, { title: '右屏分叉', forkedFrom: { conversationId: 41, entryId: 5 } }),
      makeConv(47, { title: '孤立右屏分叉', forkedFrom: { conversationId: 999, entryId: 3 } }),
      makeConv(46, { title: '直属子代理', parentConversationId: 41 }),
      makeConv(44, { title: '子会话且带分叉源', parentConversationId: 40, forkedFrom: { conversationId: 41, entryId: 7 } }),
    ]
    const convById = new Map(allConvs.map((c) => [c.id, c]))
    await withFetchStub(async (input) => {
      const m = /\/api\/conversations\/(\d+)/.exec(String(input))
      const found = m ? convById.get(Number(m[1])) : undefined
      return jsonResponse(found ? { ...found, entries: [] } : {})
    }, async () => {
      const store = makeTestStore({
        conversations: allConvs,
        conversationDetails: detailsMap(allConvs),
        primaryTarget: { kind: 'conversation', conversationId: 41 },
      })
      await ui.render(store, e(ConversationPane, { key: 'rs-46', conversationId: 46, isSplit: true }))
      assert.ok(ui.host.querySelector('.pane-parent-link') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      const pLink = document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link')!
      assert.match(pLink.textContent ?? '', /#41 · 源会话/)
      await actClick(pLink)
      assert.ok(document.body.querySelector('.pane-title-popover') === null)
      assert.equal(store.getRightStage().tabs.some((f) => f.kind === 'conversation' && f.conversationId === 41), false)

      await ui.render(store, e(ConversationPane, { key: 'rs-42', conversationId: 42, isSplit: true }))
      assert.ok(ui.host.querySelector('.pane-parent-link, .pane-fork-link, .pane-fork-deleted') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      assert.match(document.body.querySelector('.pane-title-popover')?.textContent ?? '', /#41 · entry #5/)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))

      await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
      for (const [cid, expectedText, expectedRight] of [[15, /#12 · 中间子代理/, 12], [42, /#41 · entry #5/, 41]] as const) {
        await ui.render(store, e(ConversationPane, { key: `rs-${cid}-nav`, conversationId: cid, isSplit: true }))
        assert.ok(ui.host.querySelector('.pane-parent-link') === null && ui.host.querySelector('.pane-fork-link') === null)
        await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
        const link = document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link')!
        assert.match(link.textContent ?? '', expectedText)
        await actClick(link)
        assert.ok(document.body.querySelector('.pane-title-popover') === null)
        assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: expectedRight })
      }

      await ui.render(store, e(ConversationPane, { key: 'rs-47', conversationId: 47, isSplit: true }))
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      const delPop = document.body.querySelector('.pane-title-popover')!
      assert.match(delPop.textContent ?? '', /#999 · entry #3 \(deleted\)/)
      assert.ok(delPop.querySelector('button.pane-title-meta-link') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))

      await ui.render(store, e(ConversationPane, { key: 'primary-fork', conversationId: 42 }))
      assert.ok(ui.host.querySelector('.pane-fork-link, .pane-fork-deleted') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      assert.match(document.body.querySelector('.pane-title-popover button.pane-title-meta-link.mono')?.textContent ?? '', /#41 · entry #5/)
      await actClick(document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link.mono')!)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })

      await ui.render(store, e(ConversationPane, { key: 'primary-child-forked', conversationId: 44 }))
      const primaryParentBtn = ui.host.querySelector<HTMLButtonElement>('.pane-parent-link')!
      assert.ok(primaryParentBtn !== null && ui.host.querySelector('.pane-fork-link') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      const childPop = document.body.querySelector('.pane-title-popover')!.textContent ?? ''
      assert.match(childPop, /#40 · 父会话/)
      assert.match(childPop, /#41 · entry #7/)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      await actClick(primaryParentBtn)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 40 })
    })
  })

  test('会话顶栏 ··· 菜单「新建话题」与 /new 同一提交点：沿用会话角色落到默认环境，顶掉另一环境的待命草稿时给出回跳提示', async () => {
    const conv = makeConv(42, { title: '主会话', profileId: 'coder', nodeId: 'gpu-box-1', cwd: '/srv/app/repo' })
    const store = makeTestStore({ locale: 'en', profiles: [{ id: 'coder', name: 'Coder', tags: [] }], conversations: [conv], conversationDetails: detailsMap([conv]) })
    // The same role keeps an open standby on another environment with an unsent draft; the conversation is the active tab.
    const envStandby = { kind: 'agent' as const, profileId: 'coder', nodeId: 'gpu-box-1', cwd: '/srv/draft' }
    store.actions.openTarget(envStandby)
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'coder', nodeId: 'gpu-box-1', cwd: '/srv/draft' }), { text: 'unsent' })
    store.actions.openTarget({ kind: 'conversation', conversationId: 42 })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 42 }))
    await act(async () => { ui.host.querySelector<HTMLButtonElement>('.pane-more-menu button')!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    const items = [...document.body.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    assert.equal(items[0]?.textContent, 'New topic (/new)')
    assert.ok(ui.host.querySelector('.pane-actions button[aria-label="New topic"]') === null)

    // Neither gpu-box-1 nor /srv/draft is lent; the displaced draft is reported exactly like the tab bar `+` does.
    const noticeCountBefore = store.getNotices().length
    await actClick(items[0]!)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    const notice = store.getNotices().at(-1)
    assert.deepEqual([store.getNotices().length, notice?.level, notice?.title, notice?.body], [
      noticeCountBefore + 1, 'warning', 'Unsent draft on the previous standby page',
      'coder still has an unsent draft on the standby page for gpu-box-1 · /srv/draft. It was not brought into this new topic.',
    ])
    assert.deepEqual(notice?.action?.label, 'Open that draft')
  })

  test('RightStage 通用防套娃不变量：全 5 类主目标正反向切换与窄屏/放大/桌面内联行为', () => {
    const origMatchMedia = window.matchMedia
    const origInnerWidth = window.innerWidth
    const setWidth = (width: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
      window.matchMedia = ((query: string): MediaQueryList => {
        const minM = /\(min-width:\s*(\d+)px\)/.exec(query)
        const maxM = /\(max-width:\s*(\d+)px\)/.exec(query)
        const matches = minM ? width >= Number(minM[1]) : maxM ? width <= Number(maxM[1]) : false
        return { matches, media: query, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false } as MediaQueryList
      }) as typeof window.matchMedia
    }

    try {
      const convs = [makeConv(1, { title: '主会话' }), makeConv(11, { title: '子会话', parentConversationId: 1 })]
      const mk = (primaryTarget: ResolvedTarget) => makeTestStore({ conversations: convs, primaryTarget })
      const onlyChild = [{ kind: 'conversation', conversationId: 11 }]

      for (const invoke of [
        (s: HelmxExternalStore) => s.actions.openRightConversation(1),
        (s: HelmxExternalStore) => s.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true }),
      ]) {
        for (const mode of ['narrow', 'maximized', 'inline'] as const) {
          setWidth(mode === 'narrow' ? 768 : 1280)
          const s = mk({ kind: 'conversation', conversationId: 1 })
          s.actions.openRightConversation(11)
          if (mode === 'maximized') s.actions.setRightMaximized(true)
          invoke(s)
          assert.deepEqual(s.getRightStage().tabs, onlyChild)
          assert.equal(s.getRightOpen(), mode === 'inline')
          assert.equal(s.zustand.getState().locationTargets.rightCollapsed, mode !== 'inline')
          assert.equal(s.getRightMaximized(), false)
          assert.equal(s.getNavSlice().focusedPanel, 'primary')
        }
      }

      setWidth(1280)
      const noFocus = mk({ kind: 'conversation', conversationId: 1 })
      noFocus.actions.openRightConversation(11)
      noFocus.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true, focus: false })
      assert.deepEqual(noFocus.getRightStage().tabs, onlyChild)
      assert.equal(noFocus.getRightOpen(), true)
      assert.equal(noFocus.getNavSlice().focusedPanel, 'split')

      const noteA = { kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } }
      const noteB = { kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library', params: { note: 'b.md' } }
      const cases: Array<[ResolvedTarget, ResolvedTarget | null, number?]> = [
        [{ kind: 'plugins' }, { kind: 'plugins', pluginId: 'builtin:changes' }],
        [{ kind: 'overview' }, { kind: 'overview', params: { bucket: 'running' } }, 768],
        [noteA, noteB],
        [{ kind: 'agent', profileId: 'coder' }, null],
      ]
      for (const [primary, alt, narrowW] of cases) {
        setWidth(narrowW ?? 1280)
        const s = mk(primary)
        s.actions.openRightConversation(11)
        s.actions.openTarget(primary, { split: true })
        assert.deepEqual(s.getRightStage().tabs, onlyChild)
        assert.equal(s.getNavSlice().focusedPanel, 'primary')
        if (narrowW) assert.equal(s.getRightOpen(), false)
        if (alt) {
          setWidth(1280)
          s.actions.openTarget(alt, { split: true })
          assert.equal(s.getRightStage().tabs.length, 2)
          if (primary.kind !== 'overview') {
            s.actions.openTarget(alt)
            assert.deepEqual(s.getRightStage().tabs, onlyChild)
          }
        }
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth })
      window.matchMedia = origMatchMedia
    }
  })

  test('ArtifactsTab 分离正式产物与 spill、预览下载、插件工作台与中英双语本地化', async () => {
    const reg = makeArtifact('art-reg', 'registered', 'summary-report.md', 'text/markdown', 2048)
    const up = makeArtifact('art-up', 'upload', 'diagram.png', 'image/png', 4096)
    const spill1 = makeArtifact('art-spill-1', 'spill', 'bash-stdout-001.log', 'text/plain', 65_536)
    const spill2 = makeArtifact('art-spill-2', 'spill', 'bash-stdout-002.log', 'text/plain', 32_768)
    const fetchedUrls: string[] = []
    let failDownload = false
    URL.createObjectURL = (() => 'blob:mock-artifact-url') as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL

    await withFetchStub(async (input) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes('/api/artifacts/') && !url.includes('inline=1') && failDownload) return new Response('download err', { status: 500 })
      if (url.includes('/api/artifacts/')) return new Response(new Blob(['hello-artifact'], { type: 'text/plain' }), { status: 200 })
      return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
    }, async () => {
      const conv = makeConv(1)
      const plugin = makePlugin({ id: 'builtin:workflow', name: '工作流', version: '1' })
      const wfPanel: PluginUiContribution = {
        pluginId: 'builtin:workflow', surface: 'workbench.panel',
        spec: { id: 'tasks', label: '任务图谱', icon: 'git-branch', order: 10, client: { module: 'index.tsx', export: 'TasksPanel' } },
      }
      const store = makeTestStore({
        conversations: [conv], plugins: [plugin], uiContributions: [wfPanel],
        workbenchOpen: true, workbenchTab: 'artifacts', conversationArtifacts: { 1: [reg, up, spill1, spill2] },
      })
      const ui = mountNode()
      await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)

      assert.ok(ui.host.querySelector('.helmx-workbench-view .tabs-bar') === null && ui.host.querySelector('.right-stage-wb-header') === null)
      const tabTexts = [...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].map((el) => el.textContent?.trim())
      assert.ok(tabTexts.some((t) => t?.includes('Artifacts')) && !tabTexts.some((t) => /MEMORY/i.test(t ?? '')))
      assert.ok(ui.host.querySelector('.right-stage-tab-trailing .right-stage-collapse-btn') !== null)

      const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-bar .right-stage-wb-picker-btn')!
      assert.ok(!pickerBtn.querySelector('.right-stage-wb-picker-label') && !pickerBtn.querySelector('svg.lucide-chevron-down') && pickerBtn.querySelector('svg.lucide-plus') !== null)
      assert.equal(pickerBtn.getAttribute('aria-label'), 'Add to right panel')
      assert.equal(pickerBtn.getAttribute('data-badge-tone'), null)
      assert.ok(ui.host.querySelector('.right-stage-tab-bar [role="tab"] svg.lucide-paperclip') !== null)

      const pickerItems = await openPickerMenu(pickerBtn)
      const artItem = pickerItems.find((el) => el.textContent?.includes('Artifacts'))!
      const wfItem = pickerItems.find((el) => el.textContent?.includes('任务图谱'))!
      assert.equal(artItem.getAttribute('data-checked'), 'true')
      assert.ok(artItem.querySelector('.helmx-dropdown-item-icon svg.lucide-paperclip') !== null && artItem.querySelector('.helmx-dropdown-item-trailing .badge') !== null)
      assert.ok(wfItem.querySelector('.helmx-dropdown-item-icon svg.lucide-git-branch') !== null)
      await closePickerMenu(artItem)

      // 分类语义一致：区块可见标题、列表可访问名称与计数都与筛选 pills 同义——正式产物（registered）与上传附件分列，注册产物带强调徽章
      const sectionMeta = () => [...ui.host.querySelectorAll('.workbench-artifacts-body .artifact-section')].map((sec) => [sec.getAttribute('aria-label'), sec.querySelector('.artifact-section-title')?.textContent ?? '', sec.querySelector('.artifact-section-head .badge')?.textContent ?? ''])
      assert.deepEqual(sectionMeta(), [['Deliverables', 'Deliverables', '1'], ['Uploads', 'Uploads', '1']])
      const [deliverables, uploads] = [...ui.host.querySelectorAll<HTMLElement>('.workbench-artifacts-body .artifact-section')]
      assert.ok(deliverables!.querySelector('[data-artifact-id="art-reg"] .badge-accent')?.textContent === 'Deliverable', '注册产物带强调徽章')
      assert.ok(deliverables!.querySelector('[data-artifact-id="art-up"]') === null, '上传附件不混入正式产物区')
      assert.ok(uploads!.querySelector('.badge-accent') === null && /Upload/.test(uploads!.textContent ?? ''), '上传区为中性 Upload 徽章')
      const bodyText = ui.host.querySelector('.workbench-artifacts-body')?.textContent ?? ''
      for (const pat of [/summary-report\.md/, /diagram\.png/]) assert.match(bodyText, pat)
      assert.doesNotMatch(bodyText, /bash-stdout-001\.log/)
      assert.ok(ui.host.querySelectorAll('.workbench-artifacts-body .helmx-list.helmx-list-compact').length === 2 && ui.host.querySelectorAll('.artifact-format').length >= 2)
      const mimes = [...ui.host.querySelectorAll('.artifact-mime')].map((el) => el.textContent ?? '')
      assert.ok(!mimes.includes('image/png') && !mimes.includes('text/markdown'))

      const spillToggle = ui.host.querySelector<HTMLButtonElement>('.artifact-spill-toggle')!
      assert.equal(spillToggle.getAttribute('aria-expanded'), 'false')
      assert.match(spillToggle.textContent ?? '', /Oversized tool output snapshot.*2/s)
      assert.doesNotMatch(spillToggle.textContent ?? '', /Click to expand/, '折叠箭头已表达可展开，不再附加提示文案')
      assert.doesNotMatch(ui.host.textContent ?? '', /bash-stdout-001\.log/)
      await actClick(spillToggle)
      assert.equal(spillToggle.getAttribute('aria-expanded'), 'true')
      const spillList = ui.host.querySelector('.artifact-spill-list')!
      assert.match(spillList.textContent ?? '', /bash-stdout-001\.log.*bash-stdout-002\.log/s)

      await actClick(spillList.querySelector<HTMLButtonElement>('[data-artifact-id="art-spill-1"] button'))
      assert.equal(store.getRightStage().previewKey, 'artifact:art-spill-1')
      assert.ok(store.getRightStage().tabs.some((f) => f.kind === 'artifact' && f.artifactId === 'art-spill-1'))

      failDownload = true
      const dlBtn = ui.host.querySelector<HTMLButtonElement>('button[aria-label="Download summary-report.md"]')!
      await actClick(dlBtn)
      await waitForCondition(() => store.getNotices().length === 1)
      assert.ok(fetchedUrls.includes('/api/artifacts/art-up/content?inline=1') && fetchedUrls.includes('/api/artifacts/art-reg/content'))
      failDownload = false
      const beforeOk = fetchedUrls.length
      await actClick(dlBtn)
      await waitForCondition(() => fetchedUrls.length > beforeOk)
      await flushMicrotasks()
      assert.equal(store.getNotices().length, 1)

      // 仅含 spill 时空状态与无 badge
      const spillOnlyStore = makeTestStore({
        conversations: [conv, makeConv(2)], workbenchOpen: true, workbenchTab: 'artifacts',
        conversationArtifacts: { 1: [reg, up, spill1, spill2], 2: [spill1] },
      })
      await ui.render(spillOnlyStore, e(RightStageShell, { activeConversationId: 2, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)
      assert.equal(ui.host.querySelector('.right-stage-tab-bar [role="tab"]')?.textContent?.trim(), 'Artifacts')
      assert.match(ui.host.textContent ?? '', /No deliverables in this conversation yet/)
      assert.equal(ui.host.querySelector('.artifact-spill-toggle')?.getAttribute('aria-expanded'), 'false')
      const spillItems = await openPickerMenu(ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!)
      const spillArtItem = spillItems.find((el) => el.textContent?.includes('Artifacts'))!
      assert.ok(spillArtItem.querySelector('.badge') === null)
      await closePickerMenu(spillArtItem)
      await flushMacrotask(0)

      // 插件工作台页签
      const wfStore = makeTestStore({
        conversations: [conv], plugins: [plugin], uiContributions: [wfPanel],
        workbenchOpen: true, workbenchTab: 'plugin:builtin:workflow/tasks', conversationArtifacts: { 1: [reg, up, spill1, spill2] },
      })
      seedPluginClientModule('builtin:workflow', 'index.tsx', {
        TasksPanel: ({ conversation }: { conversation?: { id?: number } }) => e('div', null, `工作流任务树面板 #${conversation?.id ?? 0}`),
      })
      await ui.render(wfStore, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => (ui.host.textContent ?? '').includes('工作流任务树面板 #1'))
      assert.ok(ui.host.querySelector('.right-stage-tab-bar [role="tab"] svg.lucide-git-branch') !== null)
      const wfPickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
      assert.equal(wfPickerBtn.getAttribute('data-badge-tone'), 'accent')
      const wfItems = await openPickerMenu(wfPickerBtn)
      const inactiveArt = wfItems.find((el) => el.textContent?.includes('Artifacts'))!
      assert.equal(inactiveArt.querySelector('.helmx-dropdown-item-trailing .badge')?.textContent?.trim(), '2')
      await closePickerMenu(inactiveArt)

      // 中英文切换
      const storeZh = makeTestStore({
        locale: 'zh-CN', conversations: [conv], workbenchOpen: true, workbenchTab: 'artifacts',
        conversationArtifacts: { 1: [makeArtifact('art-zh-reg', 'registered', 'report.md', 'text/markdown', 512)] },
      })
      await ui.render(storeZh, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => ui.host.querySelector('[aria-label="工作台面板"]') !== null)
      for (const sel of ['[aria-label="工作台面板"]', '[aria-label="收起右侧面板"]', '[aria-label="正式产物"]']) assert.ok(ui.host.querySelector(sel) !== null)
      assert.ok([...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].some((el) => el.textContent?.includes('产物')))
      for (const pat of [/正式产物/, /report.md/, /下载/]) assert.match(ui.host.textContent ?? '', pat)
      await act(async () => { storeZh.setLocale('en') })
      await ui.render(storeZh, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      assert.ok(ui.host.querySelector('[aria-label="Workbench panel"]') !== null && ui.host.querySelector('[aria-label="Collapse right panel"]') !== null)
      assert.ok([...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].some((el) => el.textContent?.includes('Artifacts')))
      assert.match(ui.host.textContent ?? '', /Deliverable/)
    })
  })

  test.each([
    ['加载失败分屏', { loadErrors: { 'conversation:42': '500 内部错误' } }, true, ['failed to load', '500 内部错误', 'Retry']],
    ['加载中分屏', {}, true, ['Loading conversation']],
    ['非分屏早退', {}, false, []],
  ] as const)('ConversationPane SSR %s 分支不渲染重复分屏关闭入口', (_label, storeOpts, isSplit, expected) => {
    const html = renderToString(e(HostStoreProviders, { value: makeTestStore(storeOpts) }, e(ConversationPane, { conversationId: 42, isSplit })))
    for (const text of expected) assert.ok(html.includes(text))
    assert.ok(!html.includes('split-close-btn'))
  })

  test('工作台深链等候 visibleFor 文档，失败可重试，确认无归属才重置且普通会话不列出面板', async () => {
    const pending = deferred<Response>()
    let attempts = 0
    const tab = 'plugin:sample/roster'
    seedPluginClientModule('sample', 'roster.tsx', { Roster: () => e('div', null, 'Member data') }, 'h1')
    const conv = makeConv(1)
    const store = makeTestStore({
      conversations: [conv], conversationDetails: detailsMap([conv]), workbenchOpen: true, workbenchTab: tab,
      plugins: [makePlugin({ id: 'sample', clientHashes: { 'roster.tsx': 'h1' } })],
      uiContributions: [{ pluginId: 'sample', surface: 'workbench.panel', spec: {
        id: 'roster', label: 'Team membership', visibleFor: { doc: 'teams', byConversationField: 'members' },
        client: { module: 'roster.tsx', export: 'Roster' },
      } }],
    })
    const ui = mountNode()
    await withFetchStub(async (input) => {
      if (String(input) !== '/api/plugins/sample/docs/teams') return jsonResponse({})
      if (++attempts === 1) return pending.promise
      return jsonResponse({ key: 'teams', value: { members: { 1: 'alpha' } } })
    }, async () => {
      await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      const body = () => ui.host.querySelector('.workbench-body')!
      assert.ok(body().querySelector('[role="status"]'))
      assert.equal(body().getAttribute('aria-label'), 'Team membership')
      assert.equal(store.getSnapshot().workbenchTab, tab)
      await act(async () => pending.resolve(new Response('offline', { status: 503 })))
      await waitForCondition(() => !!body().textContent?.includes('Retry'))
      assert.equal(store.getSnapshot().workbenchTab, tab)
      await actClick(buttonByText(body(), 'Retry'))
      await waitForCondition(() => !!body().textContent?.includes('Member data'))
      assert.equal(attempts, 2)
      assert.equal(store.getSnapshot().workbenchTab, tab)
      await act(async () => store.updateLive((prev) => ({ ...prev, pluginDocs: { 'sample/teams': { members: { 2: 'alpha' } } } })))
      assert.equal(store.getSnapshot().workbenchTab, 'artifacts')
      assert.ok(!ui.host.textContent?.includes('Member data'))
      const items = await openPickerMenu(ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!)
      assert.ok(items.every((item) => !item.textContent?.includes('Team membership')))
      await closePickerMenu(items[0])
    })
  })

  test('动态工作台 scope/order/badge/首帧深链回退，以及 openRightWorkbench params 透传与清理', async () => {
    const requested = 'plugin:sample/queue'
    const selections: string[] = []
    const panels: PluginUiContribution[] = [
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'late', label: '后置面板', order: 30, json: { root: 'text', elements: { text: { type: 'Text', props: { text: '后置内容' } } } } } },
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'hidden', label: '其他档案', order: 0, scope: { profileIds: ['other'] }, badge: { doc: 'hidden', countField: 'count' }, json: {} } },
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'queue', label: '动态队列', order: 10, badge: { doc: 'stats', byConversationField: 'byConversation' }, json: { root: 'text', elements: { text: { type: 'Text', props: { text: '队列内容' } } } } } },
    ]
    const docFetchUrls: string[] = []
    const conv = makeConv(1, { profileId: 'coder' })

    await withFetchStub(async (input) => {
      const url = String(input)
      docFetchUrls.push(url)
      if (url === '/api/plugins/sample/docs/stats') return jsonResponse({ key: 'stub', value: { byConversation: { '1': { count: 3, tone: 'warn', footerText: '3 项待处理' } } } })
      if (url.startsWith('/api/conversations/1') && !url.includes('/input')) return jsonResponse({ ...conv, entries: [] })
      return jsonResponse({})
    }, async () => {
      const store = makeTestStore({ sseConnected: false, workbenchOpen: true, workbenchTab: requested, plugins: [makePlugin({ id: 'sample', name: 'Sample' })] })
      const realSetTab = store.actions.setWorkbenchTab
      stubStoreActions(store, { setWorkbenchTab: (tab) => { selections.push(tab); realSetTab(tab) } })
      const ui = mountNode()
      const rightEl = e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [])

      await act(async () => {
        store.setSseConnected(true)
        store.updateLive((prev) => ({ ...prev, conversations: [conv], uiContributions: panels }))
      })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [])
      await waitForCondition(() => (ui.host.textContent ?? '').includes('3 项待处理'))

      const items = await openPickerMenu(ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!)
      assert.deepEqual(items.map((el) => el.textContent?.trim()), ['动态队列3', 'Artifacts', '后置面板', 'Tasks overview', 'Search & open in right panel…'])
      await closePickerMenu(items[0])
      assert.match(ui.host.textContent!, /3 项待处理/)
      assert.doesNotMatch(ui.host.textContent!, /其他档案/)
      assert.ok(!docFetchUrls.some((url) => url.includes('/docs/hidden')))

      await ui.render(store, e(ConversationPane, { conversationId: 1 }))
      const workbench = buttonByText(ui.host, 'Workbench')
      assert.equal(workbench.getAttribute('data-badge-tone'), null)
      assert.doesNotMatch(workbench.textContent!, /\d/)
      assert.ok(workbench.querySelector('.badge') === null)
      assert.equal(workbench.getAttribute('aria-label'), 'Workbench: 动态队列 3')
      assert.match(workbench.getAttribute('title') ?? '', /动态队列 3/)

      await act(async () => { realSetTab('plugin:sample/removed') })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [requested])
      assert.match(ui.host.querySelector('.right-stage-tab-bar [role="tab"][aria-selected="true"]')?.textContent ?? '', /动态队列/)
      await act(async () => { store.updateLive((prev) => ({ ...prev, uiContributions: [] })) })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [requested, 'artifacts'])
      assert.doesNotMatch(ui.host.textContent!, /动态队列|3 项待处理/)

      // openRightWorkbench params 透传、更新与切页清理
      const receivedParams: Array<Readonly<Record<string, unknown>> | undefined> = []
      seedPluginClientModule('sample', 'index.tsx', {
        FocusPanel: (props: { params?: Readonly<Record<string, unknown>> }) => {
          receivedParams.push(props.params)
          return e('div', { 'data-testid': 'focus-panel' }, String(props.params?.['runId'] ?? 'none'))
        },
      }, 'h1')
      const pStore = makeTestStore({
        conversations: [conv],
        plugins: [makePlugin({ id: 'sample', name: 'Sample', clientHashes: { 'index.tsx': 'h1' } })],
        uiContributions: [{ pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'tasks', label: 'Tasks', order: 10, client: { module: 'index.tsx', export: 'FocusPanel' } } }],
      })
      pStore.actions.openRightWorkbench({ tab: 'plugin:sample/tasks', conversationId: 1, params: { runId: 'wf_first' } })
      await ui.render(pStore, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => ui.host.querySelector('[data-testid="focus-panel"]')?.textContent === 'wf_first')
      assert.deepEqual(receivedParams.at(-1), { runId: 'wf_first' })
      await act(async () => { pStore.actions.openRightWorkbench({ tab: 'plugin:sample/tasks', conversationId: 1, params: { runId: 'wf_second' } }) })
      assert.equal(ui.host.querySelector('[data-testid="focus-panel"]')?.textContent, 'wf_second')
      assert.deepEqual(receivedParams.at(-1), { runId: 'wf_second' })
      await act(async () => { pStore.actions.setWorkbenchTab('artifacts') })
      assert.equal(pStore.zustand.getState().workbench.workbenchParams, null)
      await act(async () => { pStore.actions.setWorkbenchTab('plugin:sample/tasks') })
      assert.equal(ui.host.querySelector('[data-testid="focus-panel"]')?.textContent, 'none')
    })
  })

  test('RightStageTabBar 永不折叠为紧凑切换器，未打开面板经分屏打开器直达并在 popstate/hashchange/收起时自动关闭', async () => {
    const [conv1, conv11] = [makeConv(1, { title: '主会话' }), makeConv(11, { title: '子代理排查', parentConversationId: 1 })]
    const panels: PluginUiContribution[] = [
      { pluginId: 'builtin:changes', surface: 'workbench.panel', spec: { id: 'changes', label: 'Changes', icon: 'file-diff', order: 10, badge: { doc: 'summary', byConversationField: 'byConversation' }, json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Changes Body' } } } } } },
      { pluginId: 'builtin:workflow', surface: 'workbench.panel', spec: { id: 'tasks', label: 'Tasks', icon: 'git-branch', order: 30, badge: { doc: 'tasks', byConversationField: 'byConversation' }, json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Tasks Body' } } } } } },
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'plain', label: 'Plain Panel', order: 40, json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Plain Body' } } } } } },
    ]
    await withFetchStub(async (input) => {
      const url = decodeURIComponent(String(input))
      if (url === '/api/plugins/builtin:changes/docs/summary') return jsonResponse({ key: 'summary', value: { byConversation: { '1': { count: 4, tone: 'warn' } } } })
      if (url === '/api/plugins/builtin:workflow/docs/tasks') return jsonResponse({ key: 'tasks', value: { byConversation: { '1': { count: 2, tone: 'accent' } } } })
      if (url.startsWith('/api/conversations/11')) return jsonResponse({ ...conv11, entries: [] })
      if (url.startsWith('/api/conversations/1')) return jsonResponse({ ...conv1, entries: [] })
      return jsonResponse({})
    }, async () => {
      const store = makeTestStore({
        conversations: [conv1, conv11], conversationDetails: detailsMap([conv1, conv11]),
        plugins: [makePlugin({ id: 'builtin:changes', name: '变更', version: '1' }), makePlugin({ id: 'builtin:workflow', name: '工作流', version: '1' }), makePlugin({ id: 'sample', name: 'Sample', version: '1' })],
        uiContributions: panels, workbenchOpen: true, workbenchTab: 'artifacts',
        conversationArtifacts: { 1: [makeArtifact('art-compact-1', 'registered', 'report.md', 'text/markdown', 1024)] },
      })
      store.actions.openRightConversation(11)
      store.actions.activateRightTab('wb:primary:artifacts')

      const ui = mountNode()
      await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => ui.host.querySelector('.right-stage-wb-picker-btn')?.getAttribute('data-badge-tone') === 'warn')
      const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
      assert.ok(!pickerBtn.querySelector('.right-stage-wb-picker-label') && !pickerBtn.querySelector('svg.lucide-chevron-down'))
      assert.equal(pickerBtn.getAttribute('aria-label'), 'Add to right panel')
      assert.equal(pickerBtn.getAttribute('data-badge-tone'), 'warn')

      // 标签条永不折叠为紧凑切换器（collapse="never"）：未打开的工作台面板经分屏打开器直达，图标与计数徽标保持
      const strip = ui.host.querySelector<HTMLElement>('.right-stage-tab-bar')!
      assert.equal(strip.getAttribute('data-collapse'), 'never')
      assert.ok(strip.querySelector('.helmx-tab-strip-compact-trigger') === null)
      const labelText = (el: HTMLElement) => (el.textContent ?? '').trim()
      const pickerItems = await openPickerMenu(pickerBtn)
      for (const [label, icon, badge] of [
        ['Changes', 'svg.lucide-file-diff', '4'],
        ['Tasks', 'svg.lucide-git-branch', '2'],
        ['Plain Panel', 'svg.lucide-layers', null],
      ] as const) {
        const item = pickerItems.find((el) => labelText(el).startsWith(label))!
        assert.ok(item.querySelector(`.helmx-dropdown-item-icon ${icon}`) !== null && item.getAttribute('data-checked') === 'false')
        assert.equal(item.querySelector('.helmx-dropdown-item-trailing .badge')?.textContent?.trim() ?? null, badge)
      }
      await actClick(pickerItems.find((el) => labelText(el).startsWith('Changes'))!)
      assert.ok(document.querySelector('.pane-more-popover [role="menuitem"]') === null)
      assert.equal(store.getRightStage().activeKey, 'wb:1:plugin:builtin:changes/changes')
      assert.ok(strip.querySelector('[role="tab"][aria-selected="true"] svg.lucide-file-diff') !== null)
      assert.equal(pickerBtn.getAttribute('data-badge-tone'), 'accent')

      // popstate / hashchange / collapseRightStage 自动关闭分屏打开器菜单
      const dismissTriggers = [
        () => window.dispatchEvent(new Event('popstate')),
        () => window.dispatchEvent(new Event('hashchange')),
        () => store.actions.collapseRightStage(),
      ]
      for (const fire of dismissTriggers) {
        await openPickerMenu(pickerBtn)
        await act(async () => { fire() })
        await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
        await flushMacrotask(0)
      }
      await act(async () => { store.actions.expandRightStage() })
      assert.ok(document.querySelector('.pane-more-popover [role="menuitem"]') === null)
    })
  })

  test('收起保留工作台面板及参数，点叉关闭最后面板后工作台默认打开产物', async () => {
    const conv = makeConv(1)
    const store = makeTestStore({
      conversations: [conv], conversationDetails: detailsMap([conv]), plugins: [makePlugin({ id: 'sample' })],
      uiContributions: [{ pluginId: 'sample', surface: 'workbench.panel', spec: {
        id: 'queue', label: 'Queue', order: 10, json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Queue' } } } },
      } }],
    })
    const frame = { kind: 'workbench' as const, conversationId: 1, tab: 'plugin:sample/queue', params: { item: '42' } }
    store.actions.openRightWorkbench(frame)
    const ui = mountNode()
    await ui.render(store, <><ConversationPane conversationId={1}/><RightStageShell activeConversationId={1} inline renderTargetPane={() => null}/></>)
    const trigger = ui.host.querySelector<HTMLButtonElement>('.conv-workbench-btn')!
    await actClick(trigger)
    assert.ok(store.getNavSlice().rightCollapsed)
    await actClick(trigger)
    assert.deepEqual(store.getLocationState().rightFrame, frame)
    await actClick(ui.host.querySelector('.right-stage-tab-bar .helmx-tab-strip-close'))
    assert.equal(store.getRightStage().tabs.length, 0)
    await actClick(trigger)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'workbench', conversationId: 1, tab: 'artifacts' }])
  })

  test('会话工作台从其他分屏页打开，第二次点击恢复原页，组内按钮只调用传入的回调', async () => {
    const convs = [makeConv(1), makeConv(2)]
    const store = makeTestStore({ conversations: convs, conversationDetails: detailsMap(convs) })
    store.actions.openRightConversation(2)
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 1 }))
    const trigger = ui.host.querySelector<HTMLButtonElement>('.conv-workbench-btn')!
    assert.equal(trigger.getAttribute('aria-pressed'), 'false')
    assert.doesNotMatch(trigger.title, /\bJ\b/)
    await actClick(trigger)
    const openStage = store.getRightStage()
    assert.equal(openStage.activeKey, 'wb:1:artifacts')
    assert.deepEqual(openStage.tabs, [{ kind: 'conversation', conversationId: 2 }, { kind: 'workbench', conversationId: 1, tab: 'artifacts' }])
    assert.equal(trigger.getAttribute('aria-pressed'), 'true')
    await actClick(trigger)
    assert.deepEqual(store.getRightStage().tabs, openStage.tabs)
    assert.equal(store.getRightStage().activeKey, 'c:2')

    let openedInGroup = 0
    await ui.render(store, e(ConversationPane, { conversationId: 1, isSplit: true, onOpenPaneWorkbench: () => { openedInGroup++ } }))
    await actClick(ui.host.querySelector<HTMLButtonElement>('.conv-workbench-btn'))
    assert.equal(openedInGroup, 1)
    assert.equal(store.getRightStage().activeKey, 'c:2')

    await act(async () => store.actions.closeRightTab('c:2'))
    await ui.render(store, e(ConversationPane, { conversationId: 1 }))
    const mainTrigger = ui.host.querySelector<HTMLButtonElement>('.conv-workbench-btn')!
    await actClick(mainTrigger)
    assert.equal(store.getNavSlice().rightCollapsed, true)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'workbench', conversationId: 1, tab: 'artifacts' }])
    await actClick(mainTrigger)
    assert.equal(store.getNavSlice().rightOpen, true)
  })

  test('BoundWorkbenchPane 将插件参数写回所属组面板并报告脏态', async () => {
    const { usePluginContext, useScreenParams } = await import('@helmx/plugin-client')
    const panel = 'plugin:sample/bound'
    seedPluginClientModule('sample', 'index.tsx', {
      BoundPanel: (props: { params?: Record<string, string>; onDirtyChange?: (dirty: boolean) => void }) => {
        const scope = useScreenParams()
        const ctx = usePluginContext()
        return e('button', { onClick: () => { scope?.setParams({ file: 'updated.md' }); props.onDirtyChange?.(true) } }, `#${ctx.conversationId} ${props.params?.file}`)
      },
    }, 'h1')
    const convs = [makeConv(1), makeConv(2)]
    const store = makeTestStore({
      conversations: convs, conversationDetails: detailsMap(convs),
      plugins: [makePlugin({ id: 'sample', clientHashes: { 'index.tsx': 'h1' } })],
      uiContributions: [{ pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'bound', label: 'Bound', client: { module: 'index.tsx', export: 'BoundPanel' } } }],
    })
    store.actions.openRightConversation(2)
    const patches: Array<Record<string, string | undefined>> = []
    const dirty: boolean[] = []
    const ui = mountNode()
    await ui.render(store, e(BoundWorkbenchPane, {
      conversationId: 2, tab: panel, params: { file: 'initial.md' }, visible: true,
      onPaneParams: (patch) => patches.push(patch), onDirtyChange: (value) => dirty.push(value),
    }))
    await waitForCondition(() => ui.host.textContent?.includes('#2 initial.md') === true)
    await actClick(buttonByText(ui.host, '#2 initial.md'))
    assert.deepEqual(patches, [{ file: 'updated.md' }])
    assert.deepEqual(dirty, [true])
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 2 }])
  })

  test('ArtifactsTab 分类筛选/搜索、关联回合跳转、引用回填/拖放与父子任务关联分组（含未授权跨会话回退）', async t => {
    t.onTestFinished(mockMatchMedia(q => q.includes('min-width: 1024px')).restore)
    clearPendingComposerInserts()
    const delivered: NormalizedComposerInsertPayload[] = []
    const unregister = registerComposerInsertTarget({
      conversationId: 1, panel: 'primary', isActive: () => true, apply: (payload) => delivered.push(payload),
    })
    try {
      const [parentConv, childConv, unrelatedConv] = [
        makeConv(1, { title: 'Root Conv' }),
        makeConv(2, { title: 'Subtask Two', parentConversationId: 1 }),
        makeConv(3, { title: 'Unrelated Conv' }),
      ]
      const arts1 = [
        makeArtifact('art-r1', 'registered', 'report-alpha.md', 'text/markdown', 100),
        makeArtifact('art-r2', 'registered', 'report-beta.md', 'text/markdown', 120),
        makeArtifact('art-r3', 'registered', 'notes.txt', 'text/plain', 80),
        makeArtifact('art-u1', 'upload', 'input-spec.txt', 'text/plain', 50),
        makeArtifact('art-u2', 'upload', 'patch.diff', 'text/plain', 60),
        makeArtifact('art-s1', 'spill', 'bash-log.txt', 'text/plain', 500),
      ]
      const detail1 = {
        ...parentConv,
        entries: [
          { id: 10, createdAt: 1000, kind: 'helmx.input' as const, data: { text: 'analyze', attachments: [{ artifactId: 'art-u1', name: 'input-spec.txt' }] }, model: [] },
          { id: 11, createdAt: 1001, kind: 'pi.assistant' as const, data: {}, model: [{ role: 'assistant', content: [{ type: 'text', text: 'saved artifact://art-r1' }] }] },
        ],
      }
      const store = makeTestStore({
        conversations: [parentConv, childConv, unrelatedConv],
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversationDetails: { 1: detail1, 2: { ...childConv, entries: [
          { id: 31, kind: 'helmx.input', data: { text: 'review' } },
          { id: 32, kind: 'pi.assistant', model: [{ role: 'assistant', content: '[Review](artifact:art-child)' }] },
        ] } },
        conversationArtifacts: { 1: arts1, 2: [makeArtifact('art-child', 'registered', 'sub-result.md', 'text/markdown', 90, 2)] },
        workbenchOpen: true, workbenchTab: 'artifacts',
      })
      const ui = mountNode()
      await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
      await waitForCondition(() => ui.host.querySelector('.workbench-artifacts-controls') !== null)

      const searchInput = ui.host.querySelector<HTMLInputElement>('.workbench-artifacts-controls input')!
      await act(async () => { setNativeControlValue(searchInput, 'alpha') })
      await waitForCondition(() => ui.host.querySelectorAll('[data-artifact-id]').length === 1)
      assert.ok(ui.host.querySelector('[data-artifact-id="art-r1"]') !== null)

      await act(async () => { setNativeControlValue(searchInput, '') })
      await waitForCondition(() => ui.host.querySelector('[data-artifact-id="art-u1"]') !== null)

      // 筛选后标题、可访问名称与计数跟随同一分类：Uploads 只列上传附件，Deliverables 只列注册产物，All 两区分列
      const sectionMeta = () => [...ui.host.querySelectorAll('.workbench-artifacts-body .artifact-section')].map((sec) => [sec.getAttribute('aria-label'), sec.querySelector('.artifact-section-title')?.textContent ?? '', sec.querySelector('.artifact-section-head .badge')?.textContent ?? '', String(sec.querySelectorAll('[data-artifact-id]').length)])
      assert.deepEqual(sectionMeta(), [['Deliverables', 'Deliverables', '3', '3'], ['Uploads', 'Uploads', '2', '2']])
      await actClick(buttonByText(ui.host, 'Uploads'))
      await waitForCondition(() => ui.host.querySelectorAll('[data-artifact-id]').length === 2)
      assert.deepEqual(sectionMeta(), [['Uploads', 'Uploads', '2', '2']])
      await actClick(buttonByText(ui.host, 'Deliverables'))
      await waitForCondition(() => ui.host.querySelectorAll('[data-artifact-id]').length === 3)
      assert.deepEqual(sectionMeta(), [['Deliverables', 'Deliverables', '3', '3']])
      await actClick(buttonByText(ui.host, 'All'))
      await waitForCondition(() => ui.host.querySelector('[data-artifact-id="art-u1"]') !== null)

      const rowReg1 = ui.host.querySelector<HTMLElement>('[data-artifact-id="art-r1"]')!
      assert.match(rowReg1.textContent ?? '', /Turn #1/)
      await actClick(rowReg1.querySelector<HTMLButtonElement>('button[aria-label="Locate in conversation"]'))
      assert.deepEqual(store.zustand.getState().nav.highlightedEntry, { conversationId: 1, entryId: 11 })
      assert.equal(store.getFocusedPanel(), 'primary')
      assert.ok(!ui.host.querySelector('[data-artifact-id="art-r2"] button[aria-label="Locate in conversation"]'))

      await actClick(rowReg1.querySelector<HTMLButtonElement>('button[aria-label="Reference in composer"]'))
      assert.equal(delivered.length, 1)
      assert.equal(delivered[0]!.attachments[0]?.artifactId, 'art-r1')

      const dragMap = new Map<string, string>()
      await act(async () => {
        const ev = new Event('dragstart', { bubbles: true, cancelable: true }) as unknown as DragEvent
        Object.defineProperty(ev, 'dataTransfer', { value: { effectAllowed: '', setData: (k: string, v: string) => dragMap.set(k, v) } })
        rowReg1.dispatchEvent(ev)
      })
      assert.match(dragMap.get(HELMX_ARTIFACT_DRAG_MIME) ?? '', /"artifactId":"art-r1"/)

      const relatedToggle = ui.host.querySelector<HTMLButtonElement>('.artifact-related-section .artifact-spill-toggle')!
      assert.match(relatedToggle.textContent ?? '', /Subtask artifacts1/)
      await actClick(relatedToggle)
      await waitForCondition(() => ui.host.querySelector('[data-artifact-id="art-child"]') !== null)
      // 关联分组的跳转按钮与列表标签带真实会话号，不残留 #{id} 占位
      const openSourceBtn = buttonByText(ui.host.querySelector('.artifact-related-group')!, 'Open #2')
      assert.ok(openSourceBtn.textContent === 'Open #2', '跳转按钮带真实会话号')
      assert.ok(ui.host.querySelector('.artifact-related-group .helmx-list')?.getAttribute('aria-label') === 'Subtask Two', '关联列表标签为来源会话标题')
      await actClick(ui.host.querySelector<HTMLButtonElement>('[data-artifact-id="art-child"] button[aria-label="Reference in composer"]'))
      assert.equal(delivered.length, 2)
      assert.equal(delivered[1]!.attachments.length, 0)
      assert.match(delivered[1]!.insertText ?? '', /artifact:art-child/)

      await actClick(ui.host.querySelector<HTMLButtonElement>('[data-artifact-id="art-child"] button[aria-label="Locate in conversation"]'))
      assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 32 })
      assert.deepEqual(store.getLocationState().rightFrame, { kind: 'conversation', conversationId: 2, entryId: 32 })
      assert.equal(store.getFocusedPanel(), 'split')
      assert.equal(store.getRightStage().tabs.length, 2)

      // 子会话工作台从父会话产物列表引用时，目标是子会话，血缘授权仍生效。
      const childInserts: NormalizedComposerInsertPayload[] = []
      const unregisterChild = registerComposerInsertTarget({ conversationId: 2, panel: 'split', isActive: () => true, apply: (payload) => childInserts.push(payload) })
      try {
        await act(async () => store.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 2 }))
        await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
        const parentToggle = () => ui.host.querySelector<HTMLButtonElement>('[data-right-frame-visible="true"] .artifact-related-section .artifact-spill-toggle')
        await waitForCondition(() => Boolean(parentToggle()?.textContent?.includes('Parent conversation #1 artifacts')))
        assert.match(parentToggle()?.textContent ?? '', /Parent conversation #1 artifacts6/)
        await actClick(parentToggle()!)
        await actClick(ui.host.querySelector<HTMLButtonElement>('[data-right-frame-visible="true"] [data-artifact-id="art-r1"] button[aria-label="Reference in composer"]'))
        assert.equal(childInserts[0]?.attachments[0]?.artifactId, 'art-r1')
        assert.equal(delivered.length, 2)
      } finally {
        unregisterChild()
      }
    } finally {
      unregister()
      clearPendingComposerInserts()
    }
  })
})
