/**
 * SkillPreviewModal & right-split management shortcut tests:
 * - Hub skill rendering and reference file switching;
 * - Conversation-scoped `(nodeId, cwd)` merged catalog & node skill file reading;
 * - Honest error callouts for missing skill / missing conversation (no silent fallback);
 * - Foreground modal closes before navigating to SkillCenter; docked stays alive;
 * - `shouldOpenCenterInRightSplit` across wide/narrow & empty/occupied right stage.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, SkillSummary } from '@helmx/protocol/browser'
import {
  ensureHappyDom,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, shouldOpenCenterInRightSplit } from '../src/lib/types.js'
import type { ScopedSkillTransport } from '../src/skills/skill-scope-api.js'

ensureHappyDom()

const { ModalDockStageSlot, ModalWindowProvider, ModalWindowRegistry } = await import('@helmx/ui')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SkillPreviewModal } = await import('../src/skills/SkillPreviewModal.js')

const e = React.createElement
const mountedRoots: MountedDomRoot[] = []

function makeConversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 1,
    title: 'Conv 1',
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    nodeId: 'local',
    cwd: '',
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  }
}

function makeSkill(overrides: Partial<SkillSummary> & { id: string }): SkillSummary {
  return {
    name: overrides.id,
    description: 'Test skill',
    references: [],
    ...overrides,
  }
}

async function mountModal(
  props: React.ComponentProps<typeof SkillPreviewModal>,
  overrides: TestStoreOverrides = {},
) {
  const store = makeTestStore({
    locale: 'en',
    assetsLoaded: true,
    sseConnected: true,
    ...overrides,
  })
  const mounted = await mountDomRoot(
    e(HostStoreProviders, { value: store }, e(SkillPreviewModal, props)),
  )
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

async function chooseSkillFile(host: HTMLElement, optionText: string): Promise<void> {
  const trigger = host.querySelector('.skill-file-select .helmx-select-trigger') as HTMLElement | null
  assert.ok(trigger !== null, 'file picker trigger rendered')
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  const options = Array.from(host.querySelectorAll('[role="option"]')) as HTMLElement[]
  const target = options.find((el) => el.textContent?.includes(optionText))
  assert.ok(target !== undefined, `option ${optionText} exists`)
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
}

describe('SkillPreviewModal & right-split navigation helpers', { timeout: 60_000 }, () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) {
      root.unmount()
    }
    resetHappyDom()
  }, { timeout: 60_000 })

  it('renders Hub skill content and switches reference files', { timeout: 60_000 }, async () => {
    const readCalls: Array<{ id: string; path?: string }> = []
    const readTransport: Pick<ScopedSkillTransport, 'readFile'> = {
      readFile: async (id, path) => {
        readCalls.push({ id, path })
        return {
          text: path === 'references/guide.md' ? '# Guide\n\nDetailed steps.' : '# Main Skill\n\nOverview.',
        }
      },
    }
    const skill = makeSkill({
      id: 'helmx-cli',
      name: 'Helmx CLI',
      references: ['references/guide.md'],
      managedByPlugin: 'builtin:workflow',
    })

    const { host } = await mountModal(
      {
        skillId: 'helmx-cli',
        inline: true,
        onClose: () => {},
        readTransport,
      },
      { skills: [skill] },
    )

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Main Skill')))
    assert.deepEqual(readCalls, [{ id: 'helmx-cli', path: undefined }])
    assert.ok(host.textContent?.includes('Helmx CLI'))
    assert.ok(host.textContent?.includes('Open in Skills Center'))

    await chooseSkillFile(host, 'guide.md')
    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Detailed steps.')))
    assert.deepEqual(readCalls[1], { id: 'helmx-cli', path: 'references/guide.md' })
  })

  it('loads merged catalog for conversation (nodeId, cwd) and reads node-sourced skill file', { timeout: 60_000 }, async () => {
    const conv = makeConversation({ id: 12, nodeId: 'gpu-node', cwd: '/srv/project' })
    const catalogCalls: Array<{ nodeId: string; cwd?: string }> = []
    const readCalls: Array<{ id: string; path?: string; opts?: { nodeId?: string; cwd?: string } }> = []

    const catalogTransport: Pick<ScopedSkillTransport, 'listCatalog'> = {
      listCatalog: async (scope) => {
        catalogCalls.push(scope)
        return {
          nodeId: 'gpu-node',
          cwd: '/srv/project',
          skills: [
            makeSkill({
              id: 'repo-local-skill',
              name: 'Repo Local Skill',
              source: 'node',
              references: [],
            }),
          ],
          shadowedNodeSkillIds: [],
        }
      },
    }
    const readTransport: Pick<ScopedSkillTransport, 'readFile'> = {
      readFile: async (id, path, opts) => {
        readCalls.push({ id, path, opts })
        return { text: '# Workspace Skill\n\nFrom gpu-node repo.' }
      },
    }

    const { host } = await mountModal(
      {
        skillId: 'repo-local-skill',
        conversationId: 12,
        inline: true,
        onClose: () => {},
        catalogTransport,
        readTransport,
      },
      { conversations: [conv] },
    )

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('From gpu-node repo.')))
    assert.deepEqual(catalogCalls, [{ nodeId: 'gpu-node', cwd: '/srv/project' }])
    assert.deepEqual(readCalls, [{ id: 'repo-local-skill', path: undefined, opts: { nodeId: 'gpu-node', cwd: '/srv/project' } }])
    assert.ok(host.querySelector('.skill-preview-modal-provenance')?.textContent?.includes('gpu-node'))
    assert.ok(!host.textContent?.includes('Open in Skills Center'), 'workspace-cwd node skill omits Skills Center jump')
  })

  it('renders honest error Callout when skill or conversation is missing (no silent fallback)', { timeout: 60_000 }, async () => {
    const missingSkill = await mountModal(
      {
        skillId: 'missing-skill',
        inline: true,
        onClose: () => {},
      },
      { skills: [] },
    )
    const skillErrAlert = missingSkill.host.querySelector('[role="alert"]')
    assert.ok(skillErrAlert !== null)
    assert.ok(skillErrAlert.textContent?.includes('missing-skill'))

    const missingConv = await mountModal(
      {
        skillId: 'git-commit',
        conversationId: 999,
        inline: true,
        onClose: () => {},
      },
      {
        conversations: [makeConversation({ id: 1 })],
        skills: [makeSkill({ id: 'git-commit', source: 'agents' })],
      },
    )
    const convErrAlert = missingConv.host.querySelector('[role="alert"]')
    assert.ok(convErrAlert !== null)
    assert.ok(convErrAlert.textContent?.includes('#999'))
  })

  it('closes foreground modal before opening SkillCenter, while docked viewer stays open', { timeout: 60_000 }, async () => {
    const events: string[] = []
    const skill = makeSkill({ id: 'git-commit', name: 'Git Commit', source: 'agents' })
    const readTransport: Pick<ScopedSkillTransport, 'readFile'> = {
      readFile: async () => ({ text: '# Git Commit' }),
    }
    const { store, host } = await mountModal(
      {
        skillId: 'git-commit',
        inline: true,
        onClose: () => { events.push('close') },
        readTransport,
      },
      { skills: [skill] },
    )
    const origOpenTarget = store.actions.openTarget
    store.actions.openTarget = ((target, opts) => {
      if (typeof target === 'string') {
        events.push(`open:${target}`)
      } else {
        events.push(`open:${target.kind}:${target.kind === 'skills' ? (target.skillId ?? '') : ''}`)
      }
      origOpenTarget(target, opts)
    }) as typeof store.actions.openTarget

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Git Commit')))
    const openCenterBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open in Skills Center'),
    ) as HTMLButtonElement | undefined
    assert.ok(openCenterBtn !== undefined)

    await act(async () => {
      openCenterBtn.click()
    })
    assert.deepEqual(events, ['close', 'open:skills:git-commit'])
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'skills', skillId: 'git-commit' })

    // Docked mode keeps viewer open when jumping to SkillCenter
    events.length = 0
    const registry = new ModalWindowRegistry({ canDock: true })
    const dockedStore = makeTestStore({
      locale: 'en',
      assetsLoaded: true,
      sseConnected: true,
      skills: [skill],
    })
    dockedStore.actions.openTarget = ((target) => {
      if (typeof target === 'string') {
        events.push(`open:${target}`)
      } else {
        events.push(`open:${target.kind}:${target.kind === 'skills' ? (target.skillId ?? '') : ''}`)
      }
    }) as typeof dockedStore.actions.openTarget

    const dockedMounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: dockedStore },
        e(ModalWindowProvider, {
          registry,
          canDock: true,
          children: e(
            React.Fragment,
            null,
            e(ModalDockStageSlot),
            e(SkillPreviewModal, {
              skillId: 'git-commit',
              windowId: 'skill:hub:git-commit',
              onClose: () => { events.push('close') },
              readTransport,
            }),
          ),
        }),
      ),
    )
    mountedRoots.push(dockedMounted)
    await flushMicrotasks()

    await act(async () => {
      registry.setMode('skill:hub:git-commit', 'docked')
    })
    await waitForCondition(() =>
      Boolean(document.body.querySelector('.helmx-modal-docked .skill-reader-doc')?.textContent?.includes('Git Commit')),
    )
    const dockedModal = document.body.querySelector('.helmx-modal-docked')
    assert.ok(dockedModal !== null)
    const dockedOpenBtn = Array.from(dockedModal.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open in Skills Center'),
    ) as HTMLButtonElement | undefined
    assert.ok(dockedOpenBtn !== undefined)

    await act(async () => {
      dockedOpenBtn.click()
    })
    assert.deepEqual(events, ['open:skills:git-commit'], 'docked mode navigates without closing preview')
  })

  it('shouldOpenCenterInRightSplit handles wide/narrow & empty/occupied right stage boundaries', { timeout: 60_000 }, () => {
    const origMatchMedia = window.matchMedia
    let viewportWidth = RIGHT_STAGE_INLINE_MIN_WIDTH
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes(`${RIGHT_STAGE_INLINE_MIN_WIDTH}px`) ? viewportWidth >= RIGHT_STAGE_INLINE_MIN_WIDTH : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    })

    try {
      // 1. Wide viewport + empty right stage -> true
      viewportWidth = 1280
      assert.equal(shouldOpenCenterInRightSplit(undefined, 0), true)
      assert.equal(shouldOpenCenterInRightSplit(false, 0), true)

      // 2. Wide viewport + occupied right stage -> false (unless already in split)
      assert.equal(shouldOpenCenterInRightSplit(undefined, 1), false)

      // 3. Narrow viewport (< 1024px) + empty right stage -> false
      viewportWidth = 900
      assert.equal(shouldOpenCenterInRightSplit(undefined, 0), false)

      // 4. Already inside split pane -> always true regardless of stack depth or viewport width
      assert.equal(shouldOpenCenterInRightSplit(true, 1), true)
      assert.equal(shouldOpenCenterInRightSplit(true, 0), true)
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia })
    }
  })
})
