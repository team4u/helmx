import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import {
  canCollapseForkContext,
  defaultForkContextCollapsed,
  isEntryInInheritedForkContext,
  partitionForkTimelineItems,
} from '../src/conversation/fork-context-model.js'
import { lastEditableHumanInput, type TimelineItem } from '../src/conversation/timeline-model.js'
import { actClick, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation as makeBaseConv } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const e = React.createElement

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeBaseConv(id, {
    title: `Conversation ${id}`,
    cwd: '/root/code/helm',
    model: 'faux/model',
    thinkingLevel: 'medium',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  })
const makeHumanEntry = (
  id: number,
  text: string,
  origin: 'human' | 'agent' | 'trigger' = 'human',
): ConversationEntry => ({
  id: String(id),
  kind: 'helmx.input',
  createdAt: 1_700_000_000_000 + id * 1000,
  data: { text, origin, createdAt: 1_700_000_000_000 + id * 1000 },
})
const makeAssistantEntry = (id: number, text: string): ConversationEntry => ({
  id: String(id),
  kind: 'pi.assistant',
  createdAt: 1_700_000_000_000 + id * 1000,
  model: [{ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }],
})

describe('fork-context-fold', () => {
  test('pure fork-context model partitions inherited vs branch items and guards retry cutoff', () => {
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
    assert.deepEqual(part.inheritedItems.map((i) => i.key), ['h:10', 'a:11', 'd:13'])
    assert.deepEqual(part.branchItems.map((i) => i.key), ['h:14', 'a:15', 'q:1', 'live'])
    assert.equal(isEntryInInheritedForkContext('10', 13), true)
    assert.equal(isEntryInInheritedForkContext('13', 13), true)
    assert.equal(isEntryInInheritedForkContext('14', 13), false)
    assert.equal(isEntryInInheritedForkContext('queued:sub-1', 13), false)

    const noAnchor = partitionForkTimelineItems(items, { conversationId: 1 })
    assert.equal(noAnchor.anchorEntryId, undefined)
    assert.equal(noAnchor.inheritedItems.length, 0)
    assert.equal(noAnchor.branchItems, items)

    const freshFork = partitionForkTimelineItems(items.slice(0, 2), { conversationId: 1, entryId: 13 })
    assert.equal(canCollapseForkContext(freshFork, { isWorking: false, sendingPending: false }), false)
    assert.equal(canCollapseForkContext(freshFork, { isWorking: true, sendingPending: false }), true)
    assert.equal(canCollapseForkContext(part, { isWorking: false }), true)

    assert.equal(defaultForkContextCollapsed({ ownedBy: 'helmx' }), true)
    assert.equal(defaultForkContextCollapsed({ ownedBy: 'human' }), false)
    assert.equal(defaultForkContextCollapsed(undefined), false)

    const btwTurn1Entries: ConversationEntry[] = [
      makeHumanEntry(10, 'Parent human prompt', 'human'),
      makeAssistantEntry(11, 'Parent reply'),
      makeHumanEntry(14, 'Side question via /btw', 'agent'),
      makeAssistantEntry(15, 'Side answer'),
    ]
    assert.equal(lastEditableHumanInput(btwTurn1Entries, { afterEntryId: 11 }), undefined)
    assert.equal(lastEditableHumanInput(btwTurn1Entries)?.entryId, 10)
    assert.deepEqual(
      lastEditableHumanInput([
        ...btwTurn1Entries,
        makeHumanEntry(16, 'Follow-up from human', 'human'),
        makeAssistantEntry(17, 'Follow-up reply'),
      ], {
        afterEntryId: 11,
      }),
      { text: 'Follow-up from human', entryId: 16 },
    )
  })

  test('non-human fork defaults collapsed, syncs Outline & pagination, and stays collapsed across in-place keep promotion', async () => {
    const parent = makeConv(10, { title: 'Main Chat' })
    const btwConv = makeConv(
      20,
      { title: 'btw: quick question', ownedBy: 'helmx', tags: ['btw'], forkedFrom: { conversationId: 10, entryId: 2 } },
    )
    const entries = [
      makeHumanEntry(1, 'Parent secret context message', 'human'),
      makeAssistantEntry(2, 'Parent detailed reply'),
      makeHumanEntry(3, 'Quick side question', 'agent'),
      makeAssistantEntry(4, 'Concise side answer'),
    ]
    const store = makeTestStore({
      conversations: [parent, btwConv],
      conversationDetails: { 20: { ...btwConv, entries, nextCursor: 'cursor-older-page' } },
      primaryTarget: { kind: 'conversation', conversationId: 20 },
    })

    await withMountedRoot(e(
      HostStoreProviders,
      { value: store },
      e(ConversationPane, { conversationId: 20 }),
    ), async ({ host }) => {
      const boundary = () => host.querySelector<HTMLElement>('.fork-context-boundary')
      const toggleBtn = () =>
        host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')!
      assert.equal(boundary()?.getAttribute('data-fork-context-state'), 'collapsed')
      assert.equal(toggleBtn().getAttribute('aria-expanded'), 'false')
      assert.equal(toggleBtn().textContent, 'Inherited context (2+)')
      assert.ok(host.querySelector('[data-entry-id="1"]') === null &&
        host.querySelector('[data-entry-id="2"]') === null)
      assert.ok(host.querySelector('[data-entry-id="3"]') !== null &&
        host.querySelector('[data-entry-id="4"]') !== null)
      assert.ok(host.querySelector('.timeline-load-older-btn') === null)
      assert.equal(host.querySelector('.conversation-outline-trigger .tabular-nums')?.textContent, '1')
      assert.ok(host.querySelector('button[aria-label="Regenerate response"]') === null)

      await act(async () =>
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
        }),
      )
      assert.equal(boundary()?.getAttribute('data-fork-context-state'), 'collapsed')
      assert.ok(host.querySelector('[data-entry-id="1"]') === null)

      await act(async () => store.setLocale('zh-CN'))
      assert.equal(toggleBtn().textContent, '已折叠继承上下文（2+ 条）')

      await actClick(toggleBtn())
      assert.equal(boundary()?.getAttribute('data-fork-context-state'), 'expanded')
      assert.equal(toggleBtn().getAttribute('aria-expanded'), 'true')
      assert.equal(toggleBtn().textContent, '收起继承上下文（2+ 条）')
      assert.ok(host.querySelector('[data-entry-id="1"]') !== null &&
        host.querySelector('[data-entry-id="2"]') !== null)
      assert.ok(host.querySelector('.timeline-load-older-btn') !== null)
      assert.equal(host.querySelector('.conversation-outline-trigger .tabular-nums')?.textContent, '2')

      await actClick(toggleBtn())
      assert.equal(boundary()?.getAttribute('data-fork-context-state'), 'collapsed')
      assert.ok(host.querySelector('[data-entry-id="1"]') === null &&
        host.querySelector('.timeline-load-older-btn') === null)
      assert.equal(host.querySelector('.conversation-outline-trigger .tabular-nums')?.textContent, '1')
    })
  })

  test('forked subagent (parentConversationId + forkedFrom + ownedBy:helmx) auto-expands on highlighted inherited entry', async () => {
    const subagent = makeConv(30, {
      title: 'Research Subagent',
      ownedBy: 'helmx',
      parentConversationId: 10,
      forkedFrom: { conversationId: 10, entryId: 2 },
    })
    const entries = [
      makeHumanEntry(1, 'Inherited parent question', 'human'),
      makeAssistantEntry(2, 'Inherited parent answer'),
      makeHumanEntry(3, 'Subagent task prompt', 'agent'),
      makeAssistantEntry(4, 'Subagent findings'),
    ]
    const makeEl = (highlightedEntry?: { conversationId: number; entryId: string }) => {
      const store = makeTestStore({
        conversations: [subagent],
        conversationDetails: { 30: { ...subagent, entries } },
        primaryTarget: { kind: 'conversation', conversationId: 30 },
        ...(highlightedEntry ? { highlightedEntry } : {}),
      })
      return e(
        HostStoreProviders,
        { value: store },
        e(ConversationTimeline, { conversation: subagent, detailEntries: entries, onRequestEdit: () => {} }),
      )
    }

    await withMountedRoot(makeEl(), async ({ host, rerender }) => {
      assert.equal(host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'), 'collapsed')
      assert.ok(host.querySelector('[data-entry-id="1"]') === null)

      await rerender(makeEl({ conversationId: 30, entryId: '1' }))
      assert.equal(host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state'), 'expanded')
      const row1 = host.querySelector<HTMLElement>('[data-entry-id="1"]')!
      assert.ok(row1 !== null && row1.classList.contains('entry-highlighted'))
    })
  })

  test('human manual fork defaults expanded, allows manual collapse when branch has messages, and stays static when fresh', async () => {
    const freshHumanFork = makeConv(
      40,
      { title: 'Fresh Human Fork', ownedBy: 'human', forkedFrom: { conversationId: 10, entryId: 2 } },
    )
    const inheritedOnlyEntries = [makeHumanEntry(1, 'Parent Q', 'human'), makeAssistantEntry(2, 'Parent A')]
    const store = makeTestStore({
      conversations: [freshHumanFork],
      conversationDetails: { 40: { ...freshHumanFork, entries: inheritedOnlyEntries } },
      primaryTarget: { kind: 'conversation', conversationId: 40 },
    })

    await withMountedRoot(e(
      HostStoreProviders,
      { value: store },
      e(ConversationPane, { conversationId: 40 }),
    ), async ({ host }) => {
      const boundary = () => host.querySelector<HTMLElement>('.fork-context-boundary')!
      assert.equal(boundary().getAttribute('data-fork-context-state'), 'static')
      assert.ok(boundary().querySelector('button.helmx-timeline-row-body') === null)
      assert.ok(host.querySelector('[data-entry-id="1"]') !== null)

      await act(async () =>
        store.updateLive((state) => ({
          ...state,
          conversationDetails: {
            ...state.conversationDetails,
            40: {
              ...state.conversationDetails[40]!,
              entries: [
                ...inheritedOnlyEntries,
                makeHumanEntry(3, 'New branch direction', 'human'),
                makeAssistantEntry(4, 'Branch response'),
              ],
            },
          },
        })),
      )
      assert.equal(boundary().getAttribute('data-fork-context-state'), 'expanded')
      assert.ok(host.querySelector('[data-entry-id="1"]') !== null &&
        host.querySelector('[data-entry-id="3"]') !== null)
      assert.ok(host.querySelector('button[aria-label="Regenerate response"]') !== null)

      await actClick(host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')!)
      assert.equal(boundary().getAttribute('data-fork-context-state'), 'collapsed')
      assert.ok(host.querySelector('[data-entry-id="1"]') === null &&
        host.querySelector('[data-entry-id="3"]') !== null)
    })
  })
})
