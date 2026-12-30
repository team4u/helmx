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
const primaryTarget = { kind: 'agent', profileId: 'coder' } as const
const rightTarget = { kind: 'agent', profileId: 'writer' } as const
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
  const store = makeTestStore({ primaryTarget, rightTarget: { kind: 'overview' }, profiles })
  let commits = 0
  let paneRenders = 0
  await withStoreRoot(store, <>
    <Profiler id="main-tabs" onRender={() => { commits++ }}><WorkspaceTabBar /></Profiler>
    <RightStageShell inline activeConversationId={undefined} renderTargetPane={() => { paneRenders++; return null }} />
  </>, async ({ host }) => {
    const labels = () => [...host.querySelectorAll('.helmx-tab-strip-label')].map(el => el.textContent)
    assert.equal(labels()[0], 'New topic')
    await typeDraft(primaryKey, '  review\n  the plan ')
    assert.equal(labels()[0], 'Draft · review the plan')
    const before = paneRenders
    await typeDraft(primaryKey, 'second')
    assert.equal(labels()[0], 'Draft · second')
    assert.equal(paneRenders, before)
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
    assert.equal(labels()[0], 'Draft')
    assert.doesNotMatch(host.innerHTML, /xxxx|samplevalue/)
    await act(async () => store.updateLive(live => ({ ...live, plugins: [makePlugin({ id: 'privacy', protectsContent: true })] })))
    assert.equal(labels()[0], 'Draft')
    assert.doesNotMatch(host.innerHTML, /second/)
    await typeDraft(primaryKey, '  ')
    assert.equal(labels()[0], 'New topic')
    assert.deepEqual(requests, [])
  }, { tooltip: true })
})

test('mobile Open lists attachment-only drafts without filenames', async () => {
  viewport.set(390)
  const store = makeTestStore({ primaryTarget, locale: 'zh-CN', profiles: [...profiles, { id: 'writer', name: 'Writer' }] })
  const file = new File(['content'], 'private.txt')
  updateStandbyDraft(splitKey, { localFiles: [{ key: 'file', file, name: file.name, size: file.size, mimeType: file.type }] })
  await withStoreRoot(store, <TaskView initialScope="open" inline onClose={() => {}} />, async ({ host }) => {
    const labels = () => [...host.querySelectorAll('.helmx-tab-switcher-label')].map(el => el.textContent)
    assert.deepEqual(labels(), ['草稿'])
    assert.doesNotMatch(host.innerHTML, /private\.txt/)
    await typeDraft(splitKey, '第二份')
    assert.deepEqual(labels(), ['草稿 · 第二份'])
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
      updateStandbyDraft(splitKey, { references: [{ provider: 'core:selection', kind: 'text', id: 'quote', label: 'Quote', quote: { text: credential } }] })
    })
    assert.equal(label(), 'Draft')
    assert.doesNotMatch(document.querySelector('.helmx-tab-switcher')!.innerHTML, /samplevalue|Draft · workbench/)
  }, { tooltip: true })
})

test('omnibox Tabs shows the input before its editor mounts and follows local edits', async () => {
  const store = makeTestStore({ primaryTarget, profiles })
  await withStoreRoot(store, <OmniboxModal initialScope="tabs" onClose={() => {}} />, async () => {
    await typeDraft(primaryKey, 'restored')
    const row = () => document.querySelector('[data-omnibox-id^="tab:agent:"]')
    assert.match(row()?.textContent ?? '', /Draft · restored/)
    await typeDraft(primaryKey, 'edited')
    assert.match(row()?.textContent ?? '', /Draft · edited/)
    await typeDraft(primaryKey, credential)
    assert.doesNotMatch(row()!.innerHTML, /samplevalue|edited|restored/)
  }, { tooltip: true })
})

for (const surface of ['picker', 'mobile', 'commands'] as const) {
  test(`${surface} returns directly to the existing input for one profile`, async () => {
    viewport.set(surface === 'mobile' ? 390 : 1280)
    const store = makeTestStore({ primaryTarget, profiles, locale: 'zh-CN' })
    await typeDraft(primaryKey, '保留原稿')
    store.actions.openTarget({ kind: 'overview' })
    const entry = surface === 'picker'
      ? <NewTopicButton variant="sidebar" panel="primary" profiles={profiles} candidates={[{ profileId: 'coder', label: 'Coder', order: 0 }]} />
      : surface === 'mobile' ? <MobileBottomNav /> : <OmniboxModal initialScope="commands" onClose={() => {}} />
    await withStoreRoot(store, entry, async ({ host }) => {
      const trigger = surface === 'commands' ? document.querySelector<HTMLElement>('[data-omnibox-id="builtin:new-conversation"]')
        : host.querySelector<HTMLButtonElement>(surface === 'picker' ? 'button' : '[data-testid="mobile-nav-new"]')
      await actClick(trigger)
      assert.deepEqual(store.getPrimaryTarget(), primaryTarget)
      assert.equal(getStandbyDraft(primaryKey).text, '保留原稿')
    }, { tooltip: true })
  })
}
