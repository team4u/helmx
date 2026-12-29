import './helpers/register-happy-dom.js'
import { afterEach, expect, test } from 'vitest'
import { createViewport } from './helpers/shell-viewport.js'
import { makeConversation } from './helpers/fixtures.js'
import { activateTaskTab, locateActivity } from '../src/shell/task-locations.js'
import { disposeTestStores, makeTestStore } from './helpers/store.js'

afterEach(disposeTestStores)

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
