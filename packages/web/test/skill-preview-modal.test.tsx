import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMicrotasks, mountDomRoot, resetHappyDom, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSkill, stubStoreActions } from './helpers/fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, shouldOpenCenterInRightSplit } from '../src/lib/types.js'
import type { ScopedSkillTransport } from '../src/skills/skill-scope-api.js'

ensureHappyDom()

const { ModalDockStageSlot, ModalWindowProvider, ModalWindowRegistry } = await import('@helmx/ui')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SkillPreviewModal } = await import('../src/skills/SkillPreviewModal.js')

const e = React.createElement
const mountedRoots: MountedDomRoot[] = []

async function mountModal(props: React.ComponentProps<typeof SkillPreviewModal>, overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({ locale: 'en', assetsLoaded: true, sseConnected: true, ...overrides })
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(SkillPreviewModal, props)))
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

async function chooseSkillFile(host: HTMLElement, optionText: string): Promise<void> {
  const trigger = host.querySelector<HTMLElement>('.skill-file-select .helmx-select-trigger')
  assert.ok(trigger !== null)
  await actKey(trigger, 'Enter')
  const target = [...host.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes(optionText))
  assert.ok(target !== undefined, `option ${optionText}`)
  await actKey(target, 'Enter')
}

describe('SkillPreviewModal & right-split navigation helpers', () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) root.unmount()
    resetHappyDom()
  })

  it('renders Hub skill content, switches reference files, and loads conversation-scoped node skill', async () => {
    const readCalls: Array<{ id: string; path?: string | undefined; opts?: unknown }> = []
    const hubSkill = makeSkill({ id: 'helmx-cli', name: 'Helmx CLI', references: ['references/guide.md'], managedByPlugin: 'builtin:workflow' })
    const { host } = await mountModal(
      {
        skillId: 'helmx-cli', inline: true, onClose: () => {},
        readTransport: {
          readFile: async (id, path) => {
            readCalls.push({ id, path })
            return { text: path === 'references/guide.md' ? '# Guide\n\nDetailed steps.' : '# Main Skill\n\nOverview.' }
          },
        },
      },
      { skills: [hubSkill] },
    )

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Main Skill')))
    assert.deepEqual(readCalls, [{ id: 'helmx-cli', path: undefined }])
    assert.ok(host.textContent?.includes('Helmx CLI') && host.textContent?.includes('Open in Skills Center'))

    await chooseSkillFile(host, 'guide.md')
    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Detailed steps.')))
    assert.deepEqual(readCalls[1], { id: 'helmx-cli', path: 'references/guide.md' })

    // Conversation-scoped merged catalog & node skill read
    const conv = makeConversation(12, { nodeId: 'gpu-node', cwd: '/srv/project' })
    const catalogCalls: Array<{ conversationId?: number }> = []
    const scopedReads: Array<{ id: string; path?: string | undefined; opts?: unknown }> = []
    const scoped = await mountModal(
      {
        skillId: 'repo-local-skill', conversationId: 12, inline: true, onClose: () => {},
        catalogTransport: {
          listCatalog: async (scope) => {
            catalogCalls.push(scope)
            return { nodeId: 'gpu-node', cwd: '/srv/project', skills: [makeSkill({ id: 'repo-local-skill', name: 'Repo Local Skill', source: 'node', sourceRoot: '/srv/project/.agents/skills' })], shadowedNodeSkillIds: [] }
          },
        },
        readTransport: {
          readFile: async (id, path, opts) => {
            scopedReads.push({ id, path, opts })
            return { text: '# Workspace Skill\n\nFrom gpu-node repo.' }
          },
        },
      },
      { conversations: [conv] },
    )
    await waitForCondition(() => Boolean(scoped.host.querySelector('.skill-reader-doc')?.textContent?.includes('From gpu-node repo.')))
    assert.deepEqual([...catalogCalls], [{ conversationId: 12 }])
    assert.deepEqual(scopedReads, [{ id: 'repo-local-skill', path: undefined, opts: { conversationId: 12 } }])
    assert.ok(scoped.host.querySelector('.skill-preview-modal-provenance')?.textContent?.includes('gpu-node · /srv/project/.agents/skills'))
    assert.ok(!scoped.host.textContent?.includes('Open in Skills Center'))

    const local = await mountModal({
      skillId: 'helmx-cli', conversationId: 13, inline: true, onClose: () => {},
      catalogTransport: {
        listCatalog: async (scope) => {
          catalogCalls.push(scope)
          return { nodeId: 'local', skills: [], shadowedNodeSkillIds: [] }
        },
      },
    }, { conversations: [makeConversation(13, { cwd: '' })], skills: [hubSkill] })
    await waitForCondition(() => Boolean(local.host.querySelector('[role="alert"]')?.textContent?.includes('helmx-cli')))
    assert.deepEqual(catalogCalls.at(-1), { conversationId: 13 })
  })

  it('renders honest error Callout when skill or conversation is missing (no silent fallback)', async () => {
    const missingSkill = await mountModal({ skillId: 'missing-skill', inline: true, onClose: () => {} }, { skills: [] })
    assert.ok(missingSkill.host.querySelector('[role="alert"]')?.textContent?.includes('missing-skill'))

    const missingConv = await mountModal(
      { skillId: 'git-commit', conversationId: 999, inline: true, onClose: () => {} },
      { conversations: [makeConversation(1)], skills: [makeSkill({ id: 'git-commit', source: 'agents' })] },
    )
    assert.ok(missingConv.host.querySelector('[role="alert"]')?.textContent?.includes('#999'))
  })

  it('closes foreground modal before opening SkillCenter, while docked viewer stays open', async () => {
    const events: string[] = []
    const skill = makeSkill({ id: 'git-commit', name: 'Git Commit', source: 'agents' })
    const readTransport: Pick<ScopedSkillTransport, 'readFile'> = { readFile: async () => ({ text: '# Git Commit' }) }
    const recordTarget = (target: Parameters<ReturnType<typeof makeTestStore>['actions']['openTarget']>[0]) => {
      events.push(typeof target === 'string' ? `open:${target}` : `open:${target.kind}:${target.kind === 'skills' ? (target.skillId ?? '') : ''}`)
    }

    const { store, host } = await mountModal({ skillId: 'git-commit', inline: true, onClose: () => { events.push('close') }, readTransport }, { skills: [skill] })
    const origOpen = store.actions.openTarget
    stubStoreActions(store, { openTarget: (t, opts) => { recordTarget(t); origOpen(t, opts) } })

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Git Commit')))
    await actClick(buttonByText(host, 'Open in Skills Center')!)
    assert.deepEqual(events, ['close', 'open:skills:git-commit'])
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'skills', skillId: 'git-commit' })

    // Docked mode keeps viewer open when jumping to SkillCenter
    events.length = 0
    const registry = new ModalWindowRegistry({ canDock: true })
    const dockedStore = makeTestStore({ locale: 'en', assetsLoaded: true, sseConnected: true, skills: [skill] })
    stubStoreActions(dockedStore, { openTarget: (t) => recordTarget(t) })
    const dockedMounted = await mountDomRoot(e(
      HostStoreProviders, { value: dockedStore },
      e(ModalWindowProvider, {
        registry, canDock: true,
        children: e(React.Fragment, null, e(ModalDockStageSlot), e(SkillPreviewModal, { skillId: 'git-commit', windowId: 'skill:hub:git-commit', onClose: () => { events.push('close') }, readTransport })),
      }),
    ))
    mountedRoots.push(dockedMounted)
    await flushMicrotasks()
    await act(async () => { registry.setMode('skill:hub:git-commit', 'docked') })
    await waitForCondition(() => Boolean(document.body.querySelector('.helmx-modal-docked .skill-reader-doc')?.textContent?.includes('Git Commit')))
    await actClick(buttonByText(document.body.querySelector('.helmx-modal-docked')!, 'Open in Skills Center')!)
    assert.deepEqual(events, ['open:skills:git-commit'])
  })

  it('shouldOpenCenterInRightSplit handles wide/narrow & empty/occupied right stage boundaries', () => {
    const origMatchMedia = window.matchMedia
    let viewportWidth = RIGHT_STAGE_INLINE_MIN_WIDTH
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes(`${RIGHT_STAGE_INLINE_MIN_WIDTH}px`) ? viewportWidth >= RIGHT_STAGE_INLINE_MIN_WIDTH : false,
        media: query, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      }),
    })
    try {
      viewportWidth = 1280
      assert.deepEqual([shouldOpenCenterInRightSplit(undefined, 0), shouldOpenCenterInRightSplit(false, 0), shouldOpenCenterInRightSplit(undefined, 1)], [true, true, false])
      viewportWidth = 900
      assert.deepEqual([shouldOpenCenterInRightSplit(undefined, 0), shouldOpenCenterInRightSplit(true, 1), shouldOpenCenterInRightSplit(true, 0)], [false, true, true])
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia })
    }
  })
})
