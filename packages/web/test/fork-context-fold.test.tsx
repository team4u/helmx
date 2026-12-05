import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import {
  canCollapseForkContext,
  defaultForkContextCollapsed,
  isEntryInInheritedForkContext,
  partitionForkTimelineItems,
} from '../src/conversation/fork-context-model.js'
import { lastEditableHumanInput, type TimelineItem } from '../src/conversation/timeline-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')

const e = React.createElement
const roots: Array<{ root: Root; host: HTMLElement }> = []

function makeConversation(
  id: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    title: `Conversation ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    nodeId: 'local',
    cwd: '/root/code/helm',
    model: 'faux/model',
    thinkingLevel: 'medium',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  }
}

function makeHumanEntry(
  id: number,
  text: string,
  origin: 'human' | 'agent' | 'trigger' = 'human',
): ConversationEntry {
  return {
    id: String(id),
    kind: 'helmx.input',
    createdAt: 1_700_000_000_000 + id * 1000,
    data: {
      text,
      origin,
      createdAt: 1_700_000_000_000 + id * 1000,
    },
  }
}

function makeAssistantEntry(id: number, text: string): ConversationEntry {
  return {
    id: String(id),
    kind: 'pi.assistant',
    createdAt: 1_700_000_000_000 + id * 1000,
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text }],
        stopReason: 'stop',
      },
    ],
  }
}

describe('fork-context-fold', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const item = roots.pop()!
      await act(async () => {
        item.root.unmount()
      })
      item.host.remove()
    }
    document.body.innerHTML = ''
  }, { timeout: 60_000 })

  function mountNode() {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push({ root, host })
    return {
      host,
      render: async (store: HelmxExternalStore, node: React.ReactNode) => {
        await act(async () => {
          root.render(e(HostStoreProviders, { value: store }, node))
        })
      },
    }
  }

  test('pure fork-context model partitions inherited vs branch items and guards retry cutoff', { timeout: 60_000 }, () => {
    const items: TimelineItem[] = [
      { kind: 'human', key: 'h:10', entryId: '10', text: 'Parent Q1', origin: 'human', fallback: false },
      {
        kind: 'assistant',
        key: 'a:11',
        entryIds: ['11', '12'],
        live: false,
        segments: [{ kind: 'text', key: 't:12', text: 'Parent A1' }],
      },
      { kind: 'divider', key: 'd:13', entryId: '13', divider: 'compaction' },
      { kind: 'human', key: 'h:14', entryId: '14', text: 'Branch Q1', origin: 'agent', fallback: false },
      {
        kind: 'assistant',
        key: 'a:15',
        entryIds: ['15'],
        live: false,
        segments: [{ kind: 'text', key: 't:15', text: 'Branch A1' }],
      },
      {
        kind: 'human',
        key: 'q:1',
        entryId: 'queued:sub-1',
        text: 'Queued follow-up',
        origin: 'human',
        queuedMode: 'followUp',
        fallback: false,
      },
      {
        kind: 'assistant',
        key: 'live',
        entryIds: ['12'],
        live: true,
        segments: [{ kind: 'text', key: 't:live', text: 'Streaming...' }],
      },
    ]

    const part = partitionForkTimelineItems(items, { conversationId: 1, entryId: 13 })
    assert.equal(part.anchorEntryId, 13)
    assert.deepEqual(
      part.inheritedItems.map((i) => i.key),
      ['h:10', 'a:11', 'd:13'],
    )
    assert.deepEqual(
      part.branchItems.map((i) => i.key),
      ['h:14', 'a:15', 'q:1', 'live'],
    )
    assert.equal(isEntryInInheritedForkContext('10', 13), true)
    assert.equal(isEntryInInheritedForkContext('13', 13), true)
    assert.equal(isEntryInInheritedForkContext('14', 13), false)
    assert.equal(isEntryInInheritedForkContext('queued:sub-1', 13), false)

    // No usable anchor preserves exact reference
    const noAnchor = partitionForkTimelineItems(items, { conversationId: 1 })
    assert.equal(noAnchor.anchorEntryId, undefined)
    assert.equal(noAnchor.inheritedItems.length, 0)
    assert.equal(noAnchor.branchItems, items)

    // Fresh fork (only inherited items, idle) must NOT collapse to blank
    const freshFork = partitionForkTimelineItems(items.slice(0, 2), { conversationId: 1, entryId: 13 })
    assert.equal(canCollapseForkContext(freshFork, { isWorking: false, sendingPending: false }), false)
    assert.equal(canCollapseForkContext(freshFork, { isWorking: true, sendingPending: false }), true)
    assert.equal(canCollapseForkContext(part, { isWorking: false }), true)

    // Default collapse policy: non-human forks only
    assert.equal(defaultForkContextCollapsed({ ownedBy: 'helmx' }), true)
    assert.equal(defaultForkContextCollapsed({ ownedBy: 'human' }), false)
    assert.equal(defaultForkContextCollapsed(undefined), false)

    // lastEditableHumanInput cutoff: never crosses fork anchor into parent history
    const btwTurn1Entries: ConversationEntry[] = [
      makeHumanEntry(10, 'Parent human prompt', 'human'),
      makeAssistantEntry(11, 'Parent reply'),
      makeHumanEntry(14, 'Side question via /btw', 'agent'),
      makeAssistantEntry(15, 'Side answer'),
    ]
    assert.equal(lastEditableHumanInput(btwTurn1Entries, { afterEntryId: 11 }), undefined)
    // Without cutoff (unforked), parent human input is found
    assert.equal(lastEditableHumanInput(btwTurn1Entries)?.entryId, 10)
    // Once a post-fork human follow-up exists, cutoff allows targeting it
    const btwTurn2Entries: ConversationEntry[] = [
      ...btwTurn1Entries,
      makeHumanEntry(16, 'Follow-up from human', 'human'),
      makeAssistantEntry(17, 'Follow-up reply'),
    ]
    assert.deepEqual(lastEditableHumanInput(btwTurn2Entries, { afterEntryId: 11 }), {
      text: 'Follow-up from human',
      entryId: 16,
    })
  })

  test('non-human fork defaults collapsed, syncs Outline & pagination, and stays collapsed across in-place keep promotion', { timeout: 60_000 }, async () => {
    const parent = makeConversation(10, { title: 'Main Chat' })
    const btwConv = makeConversation(20, {
      title: 'btw: quick question',
      ownedBy: 'helmx',
      tags: ['btw'],
      forkedFrom: { conversationId: 10, entryId: 2 },
    })
    const entries: ConversationEntry[] = [
      makeHumanEntry(1, 'Parent secret context message', 'human'),
      makeAssistantEntry(2, 'Parent detailed reply'),
      makeHumanEntry(3, 'Quick side question', 'agent'),
      makeAssistantEntry(4, 'Concise side answer'),
    ]
    const store = makeTestStore({
      conversations: [parent, btwConv],
      conversationDetails: {
        20: { ...btwConv, entries, nextCursor: 'cursor-older-page' },
      },
      primaryTarget: { kind: 'conversation', conversationId: 20 },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 20 }))

    // 1) Collapsed by default for ownedBy: 'helmx'
    const boundary = ui.host.querySelector<HTMLElement>('.fork-context-boundary')
    assert.ok(boundary !== null, 'should render fork context boundary')
    assert.equal(boundary.getAttribute('data-fork-context-state'), 'collapsed')
    const toggleBtn = boundary.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(toggleBtn !== null)
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(toggleBtn.textContent, 'Inherited context (2+)')

    // Inherited messages are NOT mounted in DOM; branch messages ARE visible
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') === null)
    assert.ok(ui.host.querySelector('[data-entry-id="2"]') === null)
    assert.ok(ui.host.querySelector('[data-entry-id="3"]') !== null)
    assert.ok(ui.host.querySelector('[data-entry-id="4"]') !== null)

    // Top "Load earlier messages" button is hidden while inherited context is collapsed
    assert.ok(ui.host.querySelector('.timeline-load-older-btn') === null)

    // Outline badge reflects ONLY the branch (1 turn instead of 2)
    const outlineBadge = ui.host.querySelector<HTMLElement>('.conversation-outline-trigger .tabular-nums')
    assert.ok(outlineBadge !== null)
    assert.equal(outlineBadge.textContent, '1')

    // Regenerate button MUST NOT appear on branch turn 1 (whose input has origin:'agent')
    assert.ok(ui.host.querySelector('button[aria-label="Regenerate response"]') === null)

    // 2) Simulate in-place /btw "Save as chat" (`ownedBy: 'helmx' -> 'human'` on same conversationId):
    // must NOT explode inherited history open!
    await act(async () => {
      store.updateLive((state) => {
        const promoted = { ...btwConv, ownedBy: 'human' as const, tags: [] }
        return {
          ...state,
          conversations: state.conversations.map((c) => (c.id === 20 ? promoted : c)),
          conversationDetails: {
            ...state.conversationDetails,
            20: { ...state.conversationDetails[20]!, ...promoted },
          },
        }
      })
    })
    assert.equal(
      ui.host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'),
      'collapsed',
      'in-place ownership promotion must preserve collapsed state',
    )
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') === null)

    // 3) Switching to Chinese locale updates bilingual copy cleanly
    await act(async () => {
      store.setLocale('zh-CN')
    })
    assert.equal(
      ui.host.querySelector('.fork-context-boundary button.helmx-timeline-row-body')?.textContent,
      '已折叠继承上下文（2+ 条）',
    )

    // 4) Clicking toggle expands inherited messages, reveals "Load earlier", and updates Outline count to 2
    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')?.click()
    })
    assert.equal(
      ui.host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'),
      'expanded',
    )
    assert.equal(
      ui.host.querySelector('.fork-context-boundary button.helmx-timeline-row-body')?.getAttribute('aria-expanded'),
      'true',
    )
    assert.equal(
      ui.host.querySelector('.fork-context-boundary button.helmx-timeline-row-body')?.textContent,
      '收起继承上下文（2+ 条）',
    )
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') !== null)
    assert.ok(ui.host.querySelector('[data-entry-id="2"]') !== null)
    assert.ok(ui.host.querySelector('.timeline-load-older-btn') !== null)
    assert.equal(ui.host.querySelector('.conversation-outline-trigger .tabular-nums')?.textContent, '2')

    // 5) Clicking again collapses cleanly
    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')?.click()
    })
    assert.equal(
      ui.host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'),
      'collapsed',
    )
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') === null)
    assert.ok(ui.host.querySelector('.timeline-load-older-btn') === null)
    assert.equal(ui.host.querySelector('.conversation-outline-trigger .tabular-nums')?.textContent, '1')
  })

  test('forked subagent (parentConversationId + forkedFrom + ownedBy:helmx) auto-expands on highlighted inherited entry', { timeout: 60_000 }, async () => {
    const subagent = makeConversation(30, {
      title: 'Research Subagent',
      ownedBy: 'helmx',
      parentConversationId: 10,
      forkedFrom: { conversationId: 10, entryId: 2 },
    })
    const entries: ConversationEntry[] = [
      makeHumanEntry(1, 'Inherited parent question', 'human'),
      makeAssistantEntry(2, 'Inherited parent answer'),
      makeHumanEntry(3, 'Subagent task prompt', 'agent'),
      makeAssistantEntry(4, 'Subagent findings'),
    ]
    const store = makeTestStore({
      conversations: [subagent],
      conversationDetails: { 30: { ...subagent, entries } },
      primaryTarget: { kind: 'conversation', conversationId: 30 },
    })
    const ui = mountNode()
    await ui.render(
      store,
      e(ConversationTimeline, {
        conversation: subagent,
        detailEntries: entries,
        onRequestEdit: () => {},
      }),
    )

    assert.equal(
      ui.host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'),
      'collapsed',
    )
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') === null)

    // Global search highlights inherited entry #1 -> must auto-expand and highlight row #1
    const highlightedStore = makeTestStore({
      conversations: [subagent],
      conversationDetails: { 30: { ...subagent, entries } },
      primaryTarget: { kind: 'conversation', conversationId: 30 },
      highlightedEntry: { conversationId: 30, entryId: '1' },
    })
    await ui.render(
      highlightedStore,
      e(ConversationTimeline, {
        conversation: subagent,
        detailEntries: entries,
        onRequestEdit: () => {},
      }),
    )
    assert.equal(
      ui.host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'),
      'expanded',
    )
    const row1 = ui.host.querySelector<HTMLElement>('[data-entry-id="1"]')
    assert.ok(row1 !== null)
    assert.ok(row1.classList.contains('entry-highlighted'))
  })

  test('human manual fork defaults expanded, allows manual collapse when branch has messages, and stays static when fresh', { timeout: 60_000 }, async () => {
    const freshHumanFork = makeConversation(40, {
      title: 'Fresh Human Fork',
      ownedBy: 'human',
      forkedFrom: { conversationId: 10, entryId: 2 },
    })
    const inheritedOnlyEntries: ConversationEntry[] = [
      makeHumanEntry(1, 'Parent Q', 'human'),
      makeAssistantEntry(2, 'Parent A'),
    ]
    const store = makeTestStore({
      conversations: [freshHumanFork],
      conversationDetails: { 40: { ...freshHumanFork, entries: inheritedOnlyEntries } },
      primaryTarget: { kind: 'conversation', conversationId: 40 },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 40 }))

    // Fresh human fork with no branch items yet: static boundary, no collapse button, inherited visible
    const staticBoundary = ui.host.querySelector<HTMLElement>('.fork-context-boundary')
    assert.ok(staticBoundary !== null)
    assert.equal(staticBoundary.getAttribute('data-fork-context-state'), 'static')
    assert.ok(staticBoundary.querySelector('.fork-context-boundary button.helmx-timeline-row-body') === null)
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') !== null)

    // Once user sends a message in the branch: defaults expanded, toggle button appears and works
    const withBranchEntries: ConversationEntry[] = [
      ...inheritedOnlyEntries,
      makeHumanEntry(3, 'New branch direction', 'human'),
      makeAssistantEntry(4, 'Branch response'),
    ]
    await act(async () => {
      store.updateLive((state) => ({
        ...state,
        conversationDetails: {
          ...state.conversationDetails,
          40: { ...state.conversationDetails[40]!, entries: withBranchEntries },
        },
      }))
    })
    const expandedBoundary = ui.host.querySelector<HTMLElement>('.fork-context-boundary')
    assert.equal(expandedBoundary?.getAttribute('data-fork-context-state'), 'expanded')
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') !== null)
    assert.ok(ui.host.querySelector('[data-entry-id="3"]') !== null)
    // Branch human turn IS eligible for regenerate
    assert.ok(ui.host.querySelector('button[aria-label="Regenerate response"]') !== null)

    // User can manually collapse inherited context on human fork
    await act(async () => {
      ui.host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')?.click()
    })
    assert.equal(
      ui.host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'),
      'collapsed',
    )
    assert.ok(ui.host.querySelector('[data-entry-id="1"]') === null)
    assert.ok(ui.host.querySelector('[data-entry-id="3"]') !== null)
  })
})
