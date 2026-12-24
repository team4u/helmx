import './helpers/register-happy-dom.js'
import { ModalWindowRegistry } from '@helmx/ui'
import { afterEach, expect, test } from 'vitest'
import { makeConversation } from './helpers/fixtures.js'
import { locateTask } from '../src/shell/task-locations.js'
import { disposeTestStores, makeTestStore } from './helpers/store.js'

afterEach(disposeTestStores)

const file = { kind: 'file', conversationId: 1, path: 'draft.md', startLine: 12 } as const
const artifact = { kind: 'artifact', artifactId: 'report' } as const
const workbench = { kind: 'workbench', conversationId: 1, tab: 'artifacts' } as const

test('restore a minimized owner before focusing the current group', () => {
  const store = makeTestStore()
  store.actions.createSplitGroup([artifact, file])
  const registry = new ModalWindowRegistry()
  registry.register('win', { title: 'Draft', titleText: 'Draft', onClose: () => {} }, 'floating')
  registry.setMode('win', 'minimized')
  store.commitInternal({ floatingPages: [{ id: 'win', target: file, mode: 'minimized' }] })
  const before = store.getState().splitGroups
  locateTask(store, registry, file)
  expect(registry.getSnapshot().entries[0]?.mode).toBe('floating')
  expect(store.getState().splitGroups).toBe(before)
})

test('focus an existing group pane, revealing it without replacing its position', () => {
  const store = makeTestStore()
  store.actions.createSplitGroup([artifact, file])
  const group = Object.values(store.getState().splitGroups)[0]!
  store.actions.updateSplitGroup({ ...group, maximizedId: group.panes[0]!.id })
  locateTask(store, null, { ...file, startLine: 98 })
  const next = store.getState().splitGroups[group.id]!
  expect(next.maximizedId).toBeUndefined()
  expect(next.focusedId).toBe(group.panes[1]!.id)
  expect(next.panes).toEqual(group.panes)
  store.actions.openTarget({ kind: 'overview' })
  locateTask(store, null, artifact)
  expect(store.getNavSlice().primaryTarget).toEqual({ kind: 'group', groupId: group.id })
  expect(store.getState().splitGroups[group.id]?.focusedId).toBe(group.panes[0]!.id)
})

test('reuse collapsed right tabs and preserve preview state across task kinds', () => {
  const store = makeTestStore()
  locateTask(store, null, workbench)
  locateTask(store, null, file)
  locateTask(store, null, artifact)
  const tabs = store.getNavSlice().rightStage.tabs
  expect(tabs).toHaveLength(3)
  store.actions.collapseRightStage()
  locateTask(store, null, { ...file, startLine: 30 })
  expect(store.getNavSlice().rightStage.activeKey).toBe('file:1:draft.md')
  expect(store.getNavSlice().focusedPanel).toBe('split')
  locateTask(store, null, workbench)
  expect(store.getNavSlice().rightStage.activeKey).toBe('wb:1:artifacts')
  expect(store.getNavSlice().rightStage.tabs).toEqual(tabs)
})

test('prefer the standalone plugin document over another group and honor a matching group key', () => {
  const store = makeTestStore({ uiContributions: [{
    pluginId: 'notes', surface: 'screen', spec: {
      id: 'library', label: 'Notes', client: { module: 'client.js', export: 'NotesScreen' },
      workspaceTabs: { keyParams: ['note'] },
    },
  }] })
  const doc = (note: string, section: string) => ({ kind: 'screen' as const, pluginId: 'notes', screenId: 'library', params: { note, section } })
  store.actions.openTarget(doc('a', 'draft'), { tabMode: 'pinned' })
  const standalone = store.getState().workspaceTabs.strip.activeKey
  store.actions.createSplitGroup([doc('b', 'intro'), doc('a', 'body')])
  const groupKey = store.getState().workspaceTabs.strip.activeKey
  store.actions.openTarget({ kind: 'overview' })
  locateTask(store, null, doc('a', 'new'))
  expect(store.getNavSlice().primaryTarget).toEqual(doc('a', 'draft'))
  locateTask(store, null, doc('a', 'new'), groupKey)
  expect(store.getState().workspaceTabs.strip.activeKey).toBe(groupKey)
  const group = Object.values(store.getState().splitGroups)[0]!
  expect(group.focusedId).toBe(group.panes[1]!.id)
  locateTask(store, null, doc('a', 'new'), standalone)
  expect(store.getState().workspaceTabs.strip.activeKey).toBe(standalone)
})

test('prefer the current split to a standalone conversation unless the user selects that tab', () => {
  const store = makeTestStore({ conversations: [makeConversation(1), makeConversation(2)] })
  const task = { kind: 'conversation', conversationId: 2 } as const
  store.actions.openTarget(task, { tabMode: 'pinned' })
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
  store.actions.openRightConversation(2)
  locateTask(store, null, task, 'group:closed')
  expect(store.getNavSlice().focusedPanel).toBe('split')
  expect(store.getState().workspaceTabs.strip.activeKey).toBe('c/1')
  store.actions.setRightMaximized(true)
  locateTask(store, null, task, 'c/2')
  expect(store.getNavSlice().rightMaximized).toBe(false)
  expect(store.getState().workspaceTabs.strip.activeKey).toBe('c/2')
  expect(store.getNavSlice().focusedPanel).toBe('primary')
})
