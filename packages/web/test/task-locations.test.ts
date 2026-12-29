import './helpers/register-happy-dom.js'
import { afterEach, expect, test } from 'vitest'
import { createViewport } from './helpers/shell-viewport.js'
import { makeConversation } from './helpers/fixtures.js'
import { buildActivityScopeOmniboxItem } from '../src/shell/activity-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { activateTaskTab, locateActivity, openActivityConversation } from '../src/shell/task-locations.js'
import { disposeTestStores, makeTestStore } from './helpers/store.js'

afterEach(disposeTestStores)

for (const split of [false, true]) test(`an activity anchor reveals the selected pane and preserves preview mode, split=${split}`, t => {
  const viewport = createViewport()
  t.onTestFinished(viewport.restore)
  viewport.set(split ? 390 : 1480)
  const conv = makeConversation(2, { status: 'done', unread: true, lastEntryId: 77 })
  const store = makeTestStore({ conversations: [makeConversation(1), conv] })
  const target = { kind: 'conversation', conversationId: 2 } as const
  if (!split) {
    store.actions.openTarget(target, { tabMode: 'pinned' })
    store.actions.openRightWorkbench({ conversationId: 2 })
    store.actions.setRightMaximized(true)
    expect(store.getNavSlice().rightMaximized).toBe(true)
  }
  store.actions.openTarget('conversation:1', { tabMode: 'pinned' })
  if (split) {
    store.actions.openTarget(target, { split, tabMode: 'preview' })
    store.actions.collapseRightStage()
  }
  const item = buildActivityScopeOmniboxItem({ id: 'conv:2', sourceKind: 'conversation', title: 'Result', icon: 'message-square',
    statusLabel: 'Done', statusTone: 'done', sourceLabel: 'Agent', target, bucket: 'unread_done', tabKey: 'c/2',
    openTabKey: split ? null : 'c/2', isViewed: false, previewConversation: conv,
  }, { t: createWebTranslator('en'), workspaceTabs: store.getWorkspaceTabs() })
  openActivityConversation(store, item, split ? undefined : false)
  expect(store.getNavSlice().highlightedEntry).toEqual({ conversationId: 2, entryId: 77 })
  expect(store.getNavSlice().rightMaximized).toBe(false)
  expect(store.getFocusedPanel()).toBe(split ? 'split' : 'primary')
  if (split) expect(store.getRightStage().previewKey).toBe('c:2')
})

test('a selected workbench tab reopens in place with its original file anchor', () => {
  const store = makeTestStore()
  store.actions.openFilePreview({ conversationId: 1, path: 'draft.md', startLine: 12, mode: 'pinned' })
  store.actions.openRightWorkbench({ conversationId: 1, tab: 'artifacts' })
  const tabs = store.getRightStage().tabs
  store.actions.collapseRightStage()
  activateTaskTab(store, 'file:1:draft.md', 'split')
  expect(store.getRightOpen()).toBe(true)
  expect(store.getRightStage().activeKey).toBe('file:1:draft.md')
  expect(store.getFocusedPanel()).toBe('split')
  expect(store.getRightStage().tabs).toEqual(tabs)
})

test('activity reuses an open document and preserves distinct page links', () => {
  const store = makeTestStore({ uiContributions: [{
    pluginId: 'notes', surface: 'screen', spec: {
      id: 'library', label: 'Notes', client: { module: 'client.js', export: 'NotesScreen' },
      workspaceTabs: { keyParams: ['note'] },
    },
  }] })
  const doc = (note: string, section: string) => ({ kind: 'screen' as const, pluginId: 'notes', screenId: 'library', params: { note, section } })
  store.actions.openTarget(doc('a', 'draft'), { tabMode: 'pinned' })
  store.actions.openTarget({ kind: 'overview' })
  locateActivity(store, { type: 'navigate', target: doc('a', 'new') })
  expect(store.getPrimaryTarget()).toEqual(doc('a', 'draft'))
  const page = (section: string) => ({ kind: 'screen' as const, pluginId: 'notes', screenId: 'library', params: { section } })
  store.actions.openTarget(page('first'))
  locateActivity(store, { type: 'navigate', target: page('second') })
  expect(store.getPrimaryTarget()).toEqual(page('second'))
  store.actions.openTarget(page('first'), { split: true })
  store.actions.closeTarget(page('first'))
  expect(store.getRightOpen()).toBe(false)
  expect(store.getPrimaryTarget()).toEqual(page('second'))
  store.actions.closeTarget(doc('a', 'different selection'))
  expect(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key)).not.toContain('screen:notes/library?note=a')
})

test('prefer the current split to a standalone conversation unless the user selects that tab', () => {
  const store = makeTestStore({ conversations: [makeConversation(1), makeConversation(2)] })
  const task = { kind: 'conversation', conversationId: 2 } as const
  store.actions.openTarget(task, { tabMode: 'pinned' })
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
  store.actions.openRightConversation(2)
  locateActivity(store, { type: 'navigate', target: task })
  expect(store.getNavSlice().focusedPanel).toBe('split')
  expect(store.getState().workspaceTabs.strip.activeKey).toBe('c/1')
  store.actions.setRightMaximized(true)
  locateActivity(store, { type: 'activate-tab', tabKey: 'c/2' })
  expect(store.getNavSlice().rightMaximized).toBe(false)
  expect(store.getState().workspaceTabs.strip.activeKey).toBe('c/2')
  expect(store.getNavSlice().focusedPanel).toBe('primary')
})

test('selecting the current main tab from mobile activity reveals it without closing the workbench', t => {
  const viewport = createViewport()
  t.onTestFinished(viewport.restore)
  viewport.set(390)
  const store = makeTestStore({ conversations: [makeConversation(1), makeConversation(2)] })
  store.actions.openTarget('conversation:1')
  store.actions.openRightConversation(2)
  locateActivity(store, { type: 'navigate', target: { kind: 'conversation', conversationId: 1 } })
  expect(store.getRightOpen()).toBe(false)
  expect(store.getRightStage().activeKey).toBe('c:2')
  expect(store.getFocusedPanel()).toBe('primary')
})
