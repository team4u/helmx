import { expect, test } from 'vitest'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { RightStageFrame } from '../src/lib/right-stage-model.js'
import { buildActivityScopeOmniboxItem } from '../src/shell/activity-model.js'
import { buildActivitySections, buildOpenSections } from '../src/shell/use-task-sections.js'
import { createEmptyWorkspaceTabsState, targetToWorkspaceTabKey } from '../src/shell/workspace-tabs-model.js'

const conversation = { kind: 'conversation', conversationId: 1 } as const
const file = { kind: 'file', path: 'report.md', conversationId: 1 } as const
const labels = { open: 'Tabs', right: 'Right', floating: 'Floating', minimized: 'Minimized', reading: 'Reading', split: 'Split' }

function model(...keys: string[]): Parameters<typeof buildOpenSections>[0] {
  const workspaceTabs = createEmptyWorkspaceTabsState()
  workspaceTabs.strip = { activeKey: keys[0] ?? '', mru: keys, tabs: keys.map((key) => ({ key, label: `Tab ${key}` })) }
  return {
    workspaceTabs, labels, screens: [], right: [], splitGroups: {}, floatingPages: [], readingPaneTarget: null,
    describe: (frames) => frames.map((frame) => ({
      key: frame.kind, label: frame.kind === 'artifact' ? frame.artifactId : frame.kind,
      ...(frame.kind === 'file' ? { statusTone: 'failed', statusLabel: 'Failed', title: frame.path } : {}),
    })),
  }
}

test('activity follows bucket order and filtered item order, carrying original read actions and deep links', () => {
  const workspaceTabs = model('c/1').workspaceTabs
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
  expect(sections.map((s) => [s.label, s.cards.map((c) => c.title)])).toEqual([['Done', ['Review']], ['Running', ['Build', 'Test']]])
  expect(sections[0]?.cards[0]).toMatchObject({ key: done.id, tone: 'done', status: 'Done', tabKey: 'c/1', target: conversation })
  expect(sections[0]?.cards[0]?.activityItem).toBe(done)
  expect(sections[1]?.cards[0]?.target).toEqual({ ...conversation, conversationId: 2, entryId: 9 })
  expect(sections[1]?.cards[0]?.tabKey).toBeUndefined()
})

test('small strips keep strip order, larger ones follow supplied groups and retain non-pane tab controls', () => {
  const groups = [{ id: 'settings', label: 'Settings', itemKeys: ['settings:plugins'] }, { id: 'chat', label: 'Chat', itemKeys: ['c/2', 'c/1'] }]
  const small = buildOpenSections(model('c/1', 'settings:plugins', 'c/2'), groups)
  expect(small).toHaveLength(1)
  expect(small[0]?.cards.map((c) => c.tabKey)).toEqual(['c/1', 'settings:plugins', 'c/2'])
  const large = buildOpenSections(model('c/1', 'settings:plugins', 'c/2', 'overview'), groups)
  expect(large.map((s) => s.cards.map((c) => c.tabKey))).toEqual([['settings:plugins'], ['c/2', 'c/1'], ['overview']])
  expect(large[0]?.group).toBe(groups[0])
  expect(large[0]?.cards[0]?.target).toBeUndefined()
})

test('one split card covers all members, including those outside the four visible previews', () => {
  const targets: RightStageFrame[] = [conversation, file, ...['A', 'B', 'Last'].map((artifactId) => ({ kind: 'artifact' as const, artifactId }))]
  const sections = buildOpenSections({
    ...model('c/1', 'group:g'), right: targets,
    splitGroups: { g: { id: 'g', title: 'Review', mode: 'tiled', layout: 'auto', focusedId: '0', panes: targets.map((target, index) => ({ id: String(index), target })) } },
  }, [])
  const cards = sections.flatMap((section) => section.cards)
  expect(cards).toHaveLength(1)
  expect(cards[0]).toMatchObject({ tabKey: 'group:g', tone: 'failed', status: 'Failed' })
  expect(cards[0]?.target).toBeUndefined()
  expect(cards[0]?.members).toHaveLength(4)
  expect(cards[0]?.members?.[1]).toMatchObject({ tone: 'failed', detail: 'Failed' })
  expect(cards[0]?.search).toContain('last')
})

test('include every right tab and window location, merging shared objects and retaining file anchors', () => {
  const sections = buildOpenSections({
    ...model('c/1'), right: [conversation, { ...file, startLine: 12 }, { kind: 'overview' }],
    floatingPages: [
      { id: '1', mode: 'floating', target: conversation },
      { id: '2', mode: 'minimized', target: { kind: 'artifact', artifactId: 'notes' } },
    ], readingPaneTarget: conversation,
  }, [])
  expect(sections.map((s) => s.label)).toEqual(['Tabs', 'Right', 'Minimized'])
  expect(sections[0]?.cards[0]?.source).toBe('Right · Floating · Reading')
  expect(sections[1]?.cards.map((entry) => entry.target)).toEqual([{ ...file, startLine: 12 }, { kind: 'overview' }])
  expect(sections[2]?.cards[0]?.title).toBe('notes')
})

test('document identity ignores selection changes while independent page parameters remain distinct', () => {
  const screen = { kind: 'screen', pluginId: 'p', screenId: 'page' } as const
  const doc = { ...screen, params: { id: '1', selection: 'a' } }
  const page = { ...screen, params: { filter: 'a' } }
  const screens = [{ pluginId: 'p', spec: { id: 'page', label: 'Page', workspaceTabs: { keyParams: ['id'] } } }]
  const docKey = targetToWorkspaceTabKey(doc, screens)
  const pageKey = targetToWorkspaceTabKey(page, screens)
  const input = model(docKey, pageKey)
  input.workspaceTabs.targetByKey = { [docKey]: doc, [pageKey]: page }
  const other = { ...screen, params: { filter: 'b' } }
  const sections = buildOpenSections({ ...input, screens, right: [{ ...screen, params: { id: '1', selection: 'b' } }, other] }, [])
  expect(sections.flatMap((s) => s.cards.map((c) => c.target))).toEqual([doc, page, other])
})

test('independent pages in floating and reading locations keep their parameters across split ownership', () => {
  const page = { kind: 'screen', pluginId: 'p', screenId: 'view' } as const
  const first = { ...page, params: { filter: 'first' } }
  const second = { ...page, params: { filter: 'second' } }
  const third = { ...page, params: { filter: 'third' } }
  const sections = buildOpenSections({
    ...model('group:g'), right: [first, second],
    splitGroups: { g: { id: 'g', title: 'G', mode: 'tiled', layout: 'auto', focusedId: '1', panes: [{ id: '1', target: first }] } },
    floatingPages: [{ id: '2', mode: 'floating', target: second }], readingPaneTarget: third,
  }, [])
  expect(sections.map((s) => s.label)).toEqual(['Tabs', 'Right', 'Reading'])
  expect(sections[1]?.cards[0]).toMatchObject({ source: 'Right · Floating', target: second })
  expect(sections[2]?.cards[0]?.target).toEqual(third)
})
