import { expect, test } from 'vitest'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { rightStageFrameKey, type RightStageFrame } from '../src/lib/right-stage-model.js'
import { buildActivityScopeOmniboxItem } from '../src/shell/activity-model.js'
import { buildActivitySections, buildOpenSections } from '../src/shell/use-task-sections.js'
import { createEmptyWorkspaceTabsState, targetToWorkspaceTabKey } from '../src/shell/workspace-tabs-model.js'

const conversation = { kind: 'conversation', conversationId: 1 } as const
const file = { kind: 'file', path: 'report.md', conversationId: 1 } as const
const labels = { open: 'Tabs', right: 'Workbench' }

function model(...keys: string[]) {
  const workspaceTabs = createEmptyWorkspaceTabsState()
  workspaceTabs.strip = { activeKey: keys[0] ?? '', mru: keys, tabs: keys.map((key) => ({ key, label: `Tab ${key}` })) }
  return workspaceTabs
}

test('activity follows bucket order and filtered item order, carrying original read actions and deep links', () => {
  const workspaceTabs = model('c/1')
  workspaceTabs.targetByKey = { 'c/1': conversation }
  const item = (id: string, done: boolean) => buildActivityScopeOmniboxItem({
    id, title: id, icon: 'message-square', sourceKind: 'conversation', sourceLabel: 'Agent',
    bucket: done ? 'unread_done' : 'running', statusTone: done ? 'done' : 'working', statusLabel: done ? 'Done' : 'Working',
    target: done ? conversation : { ...conversation, conversationId: 2, entryId: 9 },
    openTabKey: done ? 'c/1' : null, tabKey: done ? 'c/1' : 'c/2', isViewed: false,
  }, { workspaceTabs, conversations: [], t: createWebTranslator('en') })
  const done = item('Review', true)
  expect(done.intent.type).toBe('activate-tab')
  const running = item('Build', false)
  const sections = buildActivitySections([running, done, item('Test', false)], [
    { bucket: 'needs_attention', label: 'Attention' }, { bucket: 'unread_done', label: 'Done' }, { bucket: 'running', label: 'Running' },
  ])
  expect(sections.groups.map(group => group.label)).toEqual(['Done', 'Running'])
  expect(sections.items.map(item => item.label)).toEqual(['Review', 'Build', 'Test'])
  expect(sections.items[0]).toMatchObject({ key: done.id, statusTone: 'done', statusLabel: 'Done', fixed: true })
  expect(sections.items[0]?.activityItem).toBe(done)
  expect(sections.items[1]?.activityItem?.intent).toEqual({ type: 'navigate', target: { ...conversation, conversationId: 2, entryId: 9 } })
})

function right(tabs: RightStageFrame[]) {
  const activeKey = rightStageFrameKey(tabs[0]!)
  const items = tabs.map(frame => ({ key: rightStageFrameKey(frame), label: frame.kind }))
  return [{ tabs, activeKey, mru: [activeKey] }, items] as const
}

test('open tabs preserve primary order and keep original keys for closing workbench tabs', () => {
  const workspace = model('c/1', 'settings:plugins', 'c/2')
  const sections = buildOpenSections(workspace, [], ...right([conversation, file, { kind: 'workbench', tab: 'artifacts' }]), [], labels)
  expect(sections.items.map(item => item.key)).toEqual(['c/1', 'settings:plugins', 'c/2', 'right:file:1:report.md', 'right:wb:primary:artifacts'])
  expect(sections.items.at(-1)?.rightTabKey).toBe('wb:primary:artifacts')
  expect(sections.groups.map(group => group.label)).toEqual(['Tabs', 'Workbench'])
})

test('document identity ignores selection changes while independent page parameters remain distinct', () => {
  const screen = { kind: 'screen', pluginId: 'p', screenId: 'page' } as const
  const doc = { ...screen, params: { id: '1', selection: 'a' } }
  const page = { ...screen, params: { filter: 'a' } }
  const screens = [{ pluginId: 'p', spec: { id: 'page', label: 'Page', workspaceTabs: { keyParams: ['id'] } } }]
  const docKey = targetToWorkspaceTabKey(doc, screens)
  const pageKey = targetToWorkspaceTabKey(page, screens)
  const input = model(docKey, pageKey)
  input.targetByKey = { [docKey]: doc, [pageKey]: page }
  const other = { ...screen, params: { filter: 'b' } }
  const sections = buildOpenSections(input, [], ...right([{ ...screen, params: { id: '1', selection: 'b' } }, other]), screens, labels)
  expect(sections.items.map(item => item.key)).toEqual([docKey, pageKey, 'right:views:p/page'])
})
