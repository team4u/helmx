import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import {
  canCollapseForkContext, defaultForkContextCollapsed, isEntryInInheritedForkContext, partitionForkTimelineItems,
} from '../src/conversation/fork-context-model.js'
import { lastEditableHumanInput } from '../src/conversation/timeline-input.js'
import type { TimelineItem } from '../src/conversation/timeline-model.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { actClick, actKey, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation as makeBaseConv } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

const e = React.createElement
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeBaseConv(id, { title: `Conversation ${id}`, cwd: '/root/code/helm', model: 'faux/model', thinkingLevel: 'medium', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000, ...overrides })
const makeHuman = (id: number, text: string, origin: 'human' | 'agent' | 'trigger' = 'human'): ConversationEntry =>
  ({ id: id, kind: 'helmx.input', createdAt: 1_700_000_000_000 + id * 1000, data: { text, origin, createdAt: 1_700_000_000_000 + id * 1000 } })
const makeAi = (id: number, text: string): ConversationEntry =>
  ({ id: id, kind: 'pi.assistant', createdAt: 1_700_000_000_000 + id * 1000, model: [{ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }] })

describe('fork-context-fold', () => {
  test('pure fork-context model partitions inherited vs branch items and guards retry cutoff', () => {
    const items: TimelineItem[] = [
      { kind: 'human', key: 'h:10', entryId: 10, text: 'Parent Q1', origin: 'human', fallback: false },
      { kind: 'assistant', key: 'a:11', entryIds: [11, 12], live: false, segments: [{ kind: 'text', response: { state: 'settled' }, key: 't:12', text: 'Parent A1' }] },
      { kind: 'divider', key: 'd:13', entryId: 13, divider: 'compaction' },
      { kind: 'human', key: 'h:14', entryId: 14, text: 'Branch Q1', origin: 'agent', fallback: false },
      { kind: 'assistant', key: 'a:15', entryIds: [15], live: false, segments: [{ kind: 'text', response: { state: 'settled' }, key: 't:15', text: 'Branch A1' }] },
      { kind: 'human', key: 'q:1', queuedSubmissionId: 1, text: 'Queued follow-up', origin: 'human', queuedMode: 'followUp', fallback: false },
      { kind: 'assistant', key: 'live', entryIds: [12], live: true, segments: [{ kind: 'text', response: { state: 'streaming' }, key: 't:live', text: 'Streaming...' }] },
    ]
    const part = partitionForkTimelineItems(items, { conversationId: 1, entryId: 13 })
    assert.equal(part.anchorEntryId, 13)
    assert.deepEqual(part.inheritedItems.map((i) => i.key), ['h:10', 'a:11', 'd:13'])
    assert.deepEqual(part.branchItems.map((i) => i.key), ['h:14', 'a:15', 'q:1', 'live'])
    assert.ok(isEntryInInheritedForkContext(10, 13) && isEntryInInheritedForkContext(13, 13) && !isEntryInInheritedForkContext(14, 13) && !isEntryInInheritedForkContext(undefined, 13))

    const noAnchor = partitionForkTimelineItems(items, { conversationId: 1 })
    assert.ok(noAnchor.anchorEntryId === undefined && noAnchor.inheritedItems.length === 0 && noAnchor.branchItems === items)
    const freshFork = partitionForkTimelineItems(items.slice(0, 2), { conversationId: 1, entryId: 13 })
    assert.ok(!canCollapseForkContext(freshFork, { isWorking: false, sendingPending: false }) && canCollapseForkContext(freshFork, { isWorking: true, sendingPending: false }) && canCollapseForkContext(part, { isWorking: false }))
    assert.ok(defaultForkContextCollapsed({ ownedBy: 'helmx' }) && !defaultForkContextCollapsed({ ownedBy: 'human' }) && !defaultForkContextCollapsed(undefined))

    const btwEntries: ConversationEntry[] = [makeHuman(10, 'Parent prompt'), makeAi(11, 'Parent reply'), makeHuman(14, 'Side question', 'agent'), makeAi(15, 'Side answer')]
    assert.equal(lastEditableHumanInput(btwEntries, { afterEntryId: 11 }), undefined)
    assert.equal(lastEditableHumanInput(btwEntries.slice(0, 2), { afterEntryId: 11 }), undefined)
    assert.equal(lastEditableHumanInput(btwEntries.slice(0, 2))?.entryId, 10)
    assert.deepEqual(lastEditableHumanInput([...btwEntries, makeHuman(16, 'Follow-up'), makeAi(17, 'Reply')], { afterEntryId: 11 }), { text: 'Follow-up', entryId: 16 })
  })

  test('non-human fork defaults collapsed, syncs Outline/pagination across promotion, and subagent auto-expands on highlight', async () => {
    const parent = makeConv(10, { title: 'Main Chat' })
    const btwConv = makeConv(20, { title: 'btw: quick question', ownedBy: 'helmx', tags: ['btw'], forkedFrom: { conversationId: 10, entryId: 2 } })
    const entries = [makeHuman(1, 'Parent secret'), makeAi(2, 'Parent reply'), makeHuman(3, 'Quick side question', 'agent'), makeAi(4, 'Concise side answer')]
    const store = makeTestStore({
      conversations: [parent, btwConv],
      conversationDetails: { 20: { ...btwConv, entries, nextCursor: 'cursor-older-page' } },
      primaryTarget: { kind: 'conversation', conversationId: 20 },
    })

    await withMountedRoot(e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: 20 })), async ({ host }) => {
      const boundary = () => host.querySelector<HTMLElement>('.fork-context-boundary')
      const toggleBtn = () => host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')!
      const inheritedQuestionInOutline = async () => {
        const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
        await actClick(trigger)
        const present = [...document.querySelectorAll('.conversation-outline-item')].some((item) => item.textContent?.includes('Parent secret'))
        await actClick(trigger)
        return present
      }
      assert.ok(boundary()?.getAttribute('data-fork-context-state') === 'collapsed' && toggleBtn().getAttribute('aria-expanded') === 'false' && toggleBtn().textContent === 'Inherited context (2+)')
      assert.ok(!host.querySelector('[data-entry-id="1"]') && !host.querySelector('[data-entry-id="2"]') && host.querySelector('[data-entry-id="3"]') && host.querySelector('[data-entry-id="4"]'))
      assert.ok(!host.querySelector('.timeline-load-older-btn') && !host.querySelector('button[aria-label="Regenerate response"]'))
      assert.equal(await inheritedQuestionInOutline(), false)

      await act(async () => store.updateLive((s) => {
        const promoted = { ...btwConv, ownedBy: 'human' as const, tags: [] }
        return { ...s, conversations: s.conversations.map((c) => (c.id === 20 ? promoted : c)), conversationDetails: { ...s.conversationDetails, 20: { ...s.conversationDetails[20]!, ...promoted } } }
      }))
      assert.ok(boundary()?.getAttribute('data-fork-context-state') === 'collapsed' && !host.querySelector('[data-entry-id="1"]'))

      await act(async () => store.setLocale('zh-CN'))
      assert.equal(toggleBtn().textContent, '已折叠继承上下文（2+ 条）')

      await actClick(toggleBtn())
      assert.ok(boundary()?.getAttribute('data-fork-context-state') === 'expanded' && toggleBtn().getAttribute('aria-expanded') === 'true' && toggleBtn().textContent === '收起继承上下文（2+ 条）')
      assert.ok(host.querySelector('[data-entry-id="1"]') && host.querySelector('[data-entry-id="2"]') && host.querySelector('.timeline-load-older-btn'))
      assert.equal(await inheritedQuestionInOutline(), true)

      await actClick(toggleBtn())
      assert.ok(boundary()?.getAttribute('data-fork-context-state') === 'collapsed' && !host.querySelector('[data-entry-id="1"]') && !host.querySelector('.timeline-load-older-btn'))
      assert.equal(await inheritedQuestionInOutline(), false)
    })

    // Forked subagent auto-expands on highlighted inherited entry
    const subagent = makeConv(30, { title: 'Research Subagent', ownedBy: 'helmx', parentConversationId: 10, forkedFrom: { conversationId: 10, entryId: 2 } })
    const subEl = (highlightedEntry?: { conversationId: number; entryId: number }) => {
      const s = makeTestStore({ conversations: [subagent], conversationDetails: { 30: { ...subagent, entries } }, primaryTarget: { kind: 'conversation', conversationId: 30 }, ...(highlightedEntry ? { highlightedEntry } : {}) })
      return e(HostStoreProviders, { value: s }, e(ConversationTimeline, { conversation: subagent, detailEntries: entries, onRequestEdit: () => {} }))
    }
    await withMountedRoot(subEl(), async ({ host, rerender }) => {
      assert.ok(host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state') === 'collapsed' && !host.querySelector('[data-entry-id="1"]'))
      await rerender(subEl({ conversationId: 30, entryId: 1 }))
      assert.ok(host.querySelector('.fork-context-boundary')?.getAttribute('data-fork-context-state') === 'expanded' && host.querySelector('[data-entry-id="1"]')?.classList.contains('entry-highlighted'))
    })

    // Human manual fork: static when fresh, expanded + collapsible once branch has messages
    const freshFork = makeConv(40, { title: 'Fresh Human Fork', ownedBy: 'human', forkedFrom: { conversationId: 10, entryId: 2 } })
    const inheritedOnly = [makeHuman(1, 'Parent Q'), makeAi(2, 'Parent A')]
    const s40 = makeTestStore({ conversations: [freshFork], conversationDetails: { 40: { ...freshFork, entries: inheritedOnly } }, primaryTarget: { kind: 'conversation', conversationId: 40 } })
    await withMountedRoot(e(HostStoreProviders, { value: s40 }, e(ConversationPane, { conversationId: 40 })), async ({ host }) => {
      const b = () => host.querySelector<HTMLElement>('.fork-context-boundary')!
      assert.ok(b().getAttribute('data-fork-context-state') === 'static' && !b().querySelector('button.helmx-timeline-row-body') && host.querySelector('[data-entry-id="1"]'))
      const composer = host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')!
      await actKey(composer, 'ArrowUp')
      assert.equal(composer.value, '')
      assert.ok(!host.querySelector('[data-entry-id="1"] button[aria-label="Edit and resend"]'))

      await act(async () => s40.updateLive((st) => ({
        ...st, conversationDetails: { ...st.conversationDetails, 40: { ...st.conversationDetails[40]!, entries: [...inheritedOnly, makeHuman(3, 'Branch'), makeAi(4, 'Reply')] } },
      })))
      assert.ok(b().getAttribute('data-fork-context-state') === 'expanded' && host.querySelector('[data-entry-id="1"]') && host.querySelector('[data-entry-id="3"]') && host.querySelector('button[aria-label="Regenerate response"]'))

      await actClick(host.querySelector<HTMLButtonElement>('.fork-context-boundary button.helmx-timeline-row-body')!)
      assert.ok(b().getAttribute('data-fork-context-state') === 'collapsed' && !host.querySelector('[data-entry-id="1"]') && host.querySelector('[data-entry-id="3"]'))
    })
  })
})
