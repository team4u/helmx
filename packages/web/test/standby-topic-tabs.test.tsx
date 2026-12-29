import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, Profiler } from 'react'
import { afterEach, test } from 'vitest'
import {
  getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { serializeWorkspaceSceneSnapshot } from '../src/lib/workspace-scene-model.js'
import { actClick, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makePlugin, makeTestStore } from './helpers/fixtures.js'
import { clickAndWait } from './helpers/shell-interactions.js'
import { createViewport } from './helpers/shell-viewport.js'

ensureHappyDom()
const { useScreenTopbarNavigation } = await import('@helmx/ui')
const { withStoreRoot } = await import('./helpers/host-store.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { NewTopicButton } = await import('../src/shell/NewTopicButton.js')
const { TaskView } = await import('../src/shell/TaskView.js')

const viewport = createViewport()
const profiles = [{ id: 'coder', name: 'Coder' }]
const primaryTarget = { kind: 'agent', profileId: 'coder', draftId: '3eb2def8-0293-4eaf-b4e8-fcf4a4b3d4d8' } as const
const rightTarget = { kind: 'agent', profileId: 'writer', draftId: '55c8e5c3-e596-4d22-b31a-d02b1b0cd981' } as const
const credential = 'password=' + 'samplevalue'
const primaryKey = standbyDraftKey({ panel: 'primary', ...primaryTarget })
const splitKey = standbyDraftKey({ panel: 'split', ...rightTarget })
const typeDraft = (key: string, text: string) => act(async () => { updateStandbyDraft(key, { text }) })

afterEach(() => {
  viewport.restore()
  resetStandbyDrafts()
  resetHappyDom()
})

test('desktop and workbench tabs show local excerpts without changing layout or rerendering unrelated panes', async t => {
  viewport.set(1280)
  const requests: string[] = []
  t.onTestFinished(stubFetch(async input => { requests.push(String(input)); throw new Error('Unexpected request') }))
  const store = makeTestStore({ primaryTarget, rightTarget, profiles: [...profiles, { id: 'writer', name: 'Writer' }] })
  let commits = 0
  let paneRenders = 0
  await withStoreRoot(store, <>
    <Profiler id="main-tabs" onRender={() => { commits++ }}><WorkspaceTabBar /></Profiler>
    <RightStageShell inline activeConversationId={undefined} renderTargetPane={() => { paneRenders++; return null }} />
  </>, async ({ host }) => {
    const labels = () => [...host.querySelectorAll('.helmx-tab-strip-label')].map(el => el.textContent)
    assert.deepEqual(labels(), ['New topic', 'New topic'])
    await typeDraft(primaryKey, '  review\n  the plan ')
    await typeDraft(splitKey, 'first')
    assert.deepEqual(labels(), ['Draft · review the plan', 'Draft · first'])
    const before = [commits, paneRenders]
    await typeDraft(splitKey, 'second')
    assert.deepEqual(labels(), ['Draft · review the plan', 'Draft · second'])
    assert.deepEqual([commits, paneRenders], before)
    const workspaceTabs = store.getWorkspaceTabs()
    const scene = serializeWorkspaceSceneSnapshot({
      workspaceTabs, tabRightMemory: new Map(), activePrimaryTarget: store.getPrimaryTarget(),
      activeRightStage: { stage: store.getRightStage(), collapsed: false, maximized: false },
    })
    assert.doesNotMatch(JSON.stringify([workspaceTabs, store.getRightStage(), scene]), /review the plan|second/)
    await typeDraft(primaryKey, 'x'.repeat(60))
    const afterExcerpt = commits
    await typeDraft(primaryKey, 'x'.repeat(61))
    assert.equal(commits, afterExcerpt)
    await typeDraft(primaryKey, `${'x'.repeat(61)} ${credential}`)
    assert.deepEqual(labels(), ['Draft', 'Draft · second'])
    assert.doesNotMatch(host.innerHTML, /xxxx|samplevalue/)
    await act(async () => store.updateLive(live => ({ ...live, plugins: [makePlugin({ id: 'privacy', protectsContent: true })] })))
    assert.deepEqual(labels(), ['Draft', 'Draft'])
    assert.doesNotMatch(host.innerHTML, /second/)
    await typeDraft(primaryKey, '  ')
    assert.deepEqual(labels(), ['New topic', 'Draft'])
    assert.deepEqual(requests, [])
  }, { tooltip: true })
})

test('mobile Open lists drafts from both panels, including attachment-only drafts without filenames', async () => {
  viewport.set(390)
  const store = makeTestStore({ primaryTarget, rightTarget, locale: 'zh-CN', profiles: [...profiles, { id: 'writer', name: 'Writer' }] })
  updateStandbyDraft(primaryKey, { text: '本地正文' })
  const file = new File(['content'], 'private.txt')
  updateStandbyDraft(splitKey, { localFiles: [{ key: 'file', file, name: file.name, size: file.size, mimeType: file.type }] })
  await withStoreRoot(store, <TaskView initialScope="open" inline onClose={() => {}} />, async ({ host }) => {
    const labels = () => [...host.querySelectorAll('.helmx-tab-switcher-label')].map(el => el.textContent)
    assert.deepEqual(labels(), ['草稿 · 本地正文', '草稿'])
    assert.doesNotMatch(host.innerHTML, /private\.txt/)
    await typeDraft(splitKey, '第二份')
    assert.deepEqual(labels(), ['草稿 · 本地正文', '草稿 · 第二份'])
    await typeDraft(primaryKey, '')
    assert.deepEqual(labels(), ['新话题', '草稿 · 第二份'])
  }, { tooltip: true })
})

test('compact workbench switcher refreshes the visible draft and hides sensitive quotes', async () => {
  viewport.set(390)
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, rightTarget, profiles: [{ id: 'writer', name: 'Writer' }] })
  function Header() { return useScreenTopbarNavigation().trailing }
  await withStoreRoot(store, <RightStageShell inline={false} activeConversationId={undefined} renderTargetPane={() => <Header />} />, async () => {
    const label = () => document.querySelector('.helmx-tab-switcher-label')?.textContent
    await clickAndWait(document.querySelector('.right-stage-tab-count-btn')!, () => label() === 'New topic')
    await typeDraft(splitKey, 'workbench')
    assert.equal(label(), 'Draft · workbench')
    await act(async () => {
      updateStandbyDraft(splitKey, { references: [{ provider: 'core:selection', id: 'quote', label: 'Quote', quote: { text: credential } }] })
    })
    assert.equal(label(), 'Draft')
    assert.doesNotMatch(document.querySelector('.helmx-tab-switcher')!.innerHTML, /samplevalue|Draft · workbench/)
  }, { tooltip: true })
})

test('omnibox Tabs shows a restored draft before its editor mounts and follows local edits', async () => {
  const { COMPOSER_DRAFT_KEY, standbyDraftScopeKey } = await import('../src/conversation/composer-persistence.js')
  const store = makeTestStore({ primaryTarget, profiles })
  store.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: standbyDraftScopeKey(primaryKey) },
    { text: 'restored', references: [], updatedAt: Date.now() }, { tier: 'session' })
  await withStoreRoot(store, <OmniboxModal initialScope="tabs" onClose={() => {}} />, async () => {
    const row = () => document.querySelector('[data-omnibox-id^="tab:agent:"]')
    assert.match(row()?.textContent ?? '', /Draft · restored/)
    await typeDraft(primaryKey, 'edited')
    assert.match(row()?.textContent ?? '', /Draft · edited/)
    await typeDraft(primaryKey, credential)
    assert.doesNotMatch(row()!.innerHTML, /samplevalue|edited|restored/)
  }, { tooltip: true })
})

for (const surface of ['picker', 'mobile', 'commands'] as const) {
  test(`${surface} offers a separate blank topic for one profile only while needed`, async () => {
    viewport.set(surface === 'mobile' ? 390 : 1280)
    const store = makeTestStore({ primaryTarget, profiles, locale: 'zh-CN' })
    const entry = surface === 'picker'
      ? <NewTopicButton variant="sidebar" panel="primary" profiles={profiles} candidates={[{ profileId: 'coder', label: 'Coder', order: 0 }]} />
      : surface === 'mobile' ? <MobileBottomNav /> : <OmniboxModal initialScope="commands" onClose={() => {}} />
    await withStoreRoot(store, entry, async ({ host }) => {
      const trigger = () => host.querySelector<HTMLButtonElement>(surface === 'picker' ? '.new-topic-profile-trigger' : '[data-testid="mobile-nav-new"][aria-haspopup="dialog"]')
      const blank = () => [...document.querySelectorAll<HTMLElement>('button, [data-omnibox-id]')].find(el => el.textContent?.includes('另开空白话题'))
      assert.ok(!trigger() && !blank())
      await typeDraft(primaryKey, '保留原稿')
      if (surface !== 'commands') await actClick(trigger())
      assert.ok(blank())
      await typeDraft(primaryKey, '')
      assert.ok(!trigger() && !blank())
      await typeDraft(primaryKey, '保留原稿')
      if (surface !== 'commands') {
        assert.ok(!blank())
        await actClick(trigger())
      }
      await actClick(blank())
      const next = store.getPrimaryTarget()
      assert.ok(next.kind === 'agent' && next.profileId === primaryTarget.profileId && next.draftId && next.draftId !== primaryTarget.draftId)
      assert.equal(getStandbyDraft(primaryKey).text, '保留原稿')
      assert.ok(!trigger() && !blank())
    }, { tooltip: true })
  })
}
