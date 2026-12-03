/**
 * Host viewer window pool unit & DOM integration tests:
 * - Pure pool transitions: docking/minimizing keeps viewers alive across `activeModal = null`
 *   and concurrent modal previews, `Mod+K` / `Mod+/` transient suspend/restore, LRU eviction,
 *   and deleted-conversation pruning;
 * - Live DOM integration (`ViewerWindowStage` + `ModalWindowProvider`): docking an artifact
 *   clears blocking `activeModal` while keeping the same React subtree mounted, opening a
 *   second workspace file renders as a modal alongside the docked artifact, and conversation
 *   deletion tears down only viewers bound to the deleted conversation.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ModalDialog,
  ModalDockStageSlot,
  ModalMinimizedBar,
  ModalWindowProvider,
  ModalWindowRegistry,
} from '@helmx/ui'
import {
  MAX_VIEWER_POOL_SIZE,
  applyViewerWindowModeChange,
  loadModalDockRatio,
  pruneDeletedConversationsFromPool,
  reconcileViewerPoolOnActiveModal,
  removeViewerByKey,
  saveModalDockRatio,
  type ViewerPoolItem,
} from '../src/shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from '../src/shell/ViewerWindowStage.js'
import type { ArtifactPreviewModalProps } from '../src/conversation/ArtifactPreviewModal.js'
import type { WorkspaceFilePreviewModalProps } from '../src/conversation/WorkspaceFilePreviewModal.js'
import type { HubChangelogModalProps } from '../src/modals/HubChangelogModal.js'
import type { SkillPreviewModalProps } from '../src/skills/SkillPreviewModal.js'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { resetHappyDom } from './helpers/dom-harness.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

function makeSummary(id: number): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    profileId: 'default',
    tags: [],
    ownedBy: 'human',
    cwd: '/workspace',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id,
    updatedAt: id,
  }
}

afterEach(() => {
  resetHappyDom()
}, { timeout: 60_000 })

describe('viewer-window-pool-model pure state machine', { timeout: 60_000 }, () => {
  test('persists and clamps modal dock ratio safely', { timeout: 60_000 }, () => {
    const mem = new Map<string, string>()
    const reader = { getItem: (k: string) => mem.get(k) ?? null }
    const writer = { setItem: (k: string, v: string) => { mem.set(k, v) } }

    assert.equal(loadModalDockRatio(reader), 0.42)
    assert.equal(saveModalDockRatio(0.95, writer), 0.66)
    assert.equal(loadModalDockRatio(reader), 0.66)
    assert.equal(saveModalDockRatio(0.1, writer), 0.24)
    assert.equal(loadModalDockRatio(reader), 0.24)
  })

  test('retains parked viewers across activeModal switches, suspends/restores across transient Mod+K, and evicts oldest parked beyond capacity', { timeout: 60_000 }, () => {
    let pool: ViewerPoolItem[] = []
    const art1 = { kind: 'artifact-preview' as const, artifactId: 'a1', conversationId: 1 }
    const file2 = { kind: 'workspace-file' as const, conversationId: 2, path: 'docs/spec.md' }

    // Open art1 as modal -> park it (docked) -> clear activeModal
    pool = reconcileViewerPoolOnActiveModal(pool, null, art1).pool
    assert.equal(pool.length, 1)
    assert.equal(pool[0]!.parked, false)

    pool = applyViewerWindowModeChange(pool, 'artifact:a1', 'docked')
    assert.equal(pool[0]!.parked, true)

    pool = reconcileViewerPoolOnActiveModal(pool, art1, null).pool
    assert.equal(pool.length, 1, 'docked viewer survives activeModal clearing')

    // Open file2 as modal alongside parked art1
    pool = reconcileViewerPoolOnActiveModal(pool, null, file2).pool
    assert.equal(pool.length, 2)
    assert.equal(pool.find((i) => i.key === 'artifact:a1')?.parked, true)
    assert.equal(pool.find((i) => i.key === 'file:2:docs/spec.md')?.parked, false)

    // Press Mod+K (`command-palette`) -> file2 suspends rather than unmounting
    const onPaletteOpen = reconcileViewerPoolOnActiveModal(pool, file2, { kind: 'command-palette' })
    pool = onPaletteOpen.pool
    assert.equal(pool.length, 2)
    assert.equal(pool.find((i) => i.key === 'file:2:docs/spec.md')?.suspendedByTransient, true)

    // Escape closes command-palette without navigation -> restores file2 to activeModal
    const onPaletteEsc = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, {
      navigatedWhileTransient: false,
    })
    assert.deepEqual(onPaletteEsc.restoreSuspendedSpec, file2)
    pool = onPaletteEsc.pool

    // Re-open command-palette and navigate away -> drops unparked file2, keeps parked art1
    pool = reconcileViewerPoolOnActiveModal(pool, file2, { kind: 'command-palette' }).pool
    const onPaletteNav = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, {
      navigatedWhileTransient: true,
    })
    assert.equal(onPaletteNav.restoreSuspendedSpec, null)
    assert.deepEqual(onPaletteNav.pool.map((i) => i.key), ['artifact:a1'])

    // Fill parked pool past MAX_VIEWER_POOL_SIZE -> oldest parked entry evicted
    pool = onPaletteNav.pool
    for (let idx = 2; idx <= MAX_VIEWER_POOL_SIZE + 1; idx += 1) {
      const spec = { kind: 'artifact-preview' as const, artifactId: `a${idx}`, conversationId: idx }
      pool = reconcileViewerPoolOnActiveModal(pool, null, spec).pool
      pool = applyViewerWindowModeChange(pool, `artifact:a${idx}`, 'minimized')
    }
    assert.equal(pool.length, MAX_VIEWER_POOL_SIZE)
    assert.equal(pool.some((i) => i.key === 'artifact:a1'), false, 'oldest parked viewer a1 evicted')

    // Prune deleted conversations
    pool = pruneDeletedConversationsFromPool(pool, new Set([3, 5]))
    assert.deepEqual(pool.map((i) => i.key), ['artifact:a3', 'artifact:a5'])

    pool = removeViewerByKey(pool, 'artifact:a3')
    assert.deepEqual(pool.map((i) => i.key), ['artifact:a5'])
  })

  test('tracks skill-preview pool keys, suspends/restores across transient Mod+K, and prunes only conversation-bound skill previews', { timeout: 60_000 }, () => {
    let pool: ViewerPoolItem[] = []
    const convSkill = { kind: 'skill-preview' as const, skillId: 'git-commit', conversationId: 1 }
    const hubSkill = { kind: 'skill-preview' as const, skillId: 'helmx-cli' }

    pool = reconcileViewerPoolOnActiveModal(pool, null, convSkill).pool
    assert.equal(pool[0]?.key, 'skill:1:git-commit')
    pool = applyViewerWindowModeChange(pool, 'skill:1:git-commit', 'minimized')
    assert.equal(pool[0]?.parked, true)

    pool = reconcileViewerPoolOnActiveModal(pool, convSkill, hubSkill).pool
    assert.equal(pool.length, 2)
    assert.equal(pool.find((i) => i.key === 'skill:hub:helmx-cli')?.parked, false)

    // Mod+K suspends unparked hubSkill -> Esc restores it
    pool = reconcileViewerPoolOnActiveModal(pool, hubSkill, { kind: 'command-palette' }).pool
    assert.equal(pool.find((i) => i.key === 'skill:hub:helmx-cli')?.suspendedByTransient, true)
    const restored = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, {
      navigatedWhileTransient: false,
    })
    assert.deepEqual(restored.restoreSuspendedSpec, hubSkill)
    pool = restored.pool

    // Deleting conversation 1 prunes skill:1:git-commit while keeping skill:hub:helmx-cli alive
    pool = pruneDeletedConversationsFromPool(pool, new Set([2]))
    assert.deepEqual(pool.map((i) => i.key), ['skill:hub:helmx-cli'])
  })
})

describe('ViewerWindowStage DOM integration', { timeout: 60_000 }, () => {
  function StubArtifactModal({ artifactId, windowId, onWindowModeChange, onClose }: ArtifactPreviewModalProps) {
    const [viewMode, setViewMode] = useState<'rich' | 'source'>('rich')
    return (
      <ModalDialog
        open
        dockable
        windowId={windowId}
        onWindowModeChange={onWindowModeChange}
        onClose={onClose}
        size="lg"
        title={`Artifact ${artifactId}`}
      >
        <button
          type="button"
          id={`toggle-${artifactId}`}
          onClick={() => setViewMode((m) => (m === 'rich' ? 'source' : 'rich'))}
        >
          {`mode:${viewMode}`}
        </button>
      </ModalDialog>
    )
  }

  function StubFileModal({ conversationId, path, startLine, windowId, onWindowModeChange, onClose }: WorkspaceFilePreviewModalProps) {
    return (
      <ModalDialog
        open
        dockable
        windowId={windowId}
        onWindowModeChange={onWindowModeChange}
        onClose={onClose}
        size="lg"
        title={path}
      >
        <div id={`file-${conversationId}-${path}`}>{`${path}:${startLine ?? 0}`}</div>
      </ModalDialog>
    )
  }

  function StubChangelogModal({ from, windowId, onWindowModeChange, onClose }: HubChangelogModalProps) {
    return (
      <ModalDialog
        open
        dockable
        windowId={windowId}
        onWindowModeChange={onWindowModeChange}
        onClose={onClose}
        size="lg"
        title={`Changelog ${from ?? 'all'}`}
      >
        <div>changelog</div>
      </ModalDialog>
    )
  }

  function StubSkillModal({ skillId, conversationId, windowId, onWindowModeChange, onClose }: SkillPreviewModalProps) {
    return (
      <ModalDialog
        open
        dockable
        windowId={windowId}
        onWindowModeChange={onWindowModeChange}
        onClose={onClose}
        size="lg"
        title={`Skill ${skillId}`}
      >
        <div id={`skill-preview-${conversationId ?? 'hub'}-${skillId}`}>{`${skillId}@${conversationId ?? 'hub'}`}</div>
      </ModalDialog>
    )
  }

  test('docks artifact without unmount, opens second file modal concurrently, updates docked line range in place, and prunes deleted conversation viewers', { timeout: 60_000 }, async () => {
    const store = makeTestStore({
      conversations: [makeSummary(1), makeSummary(2)],
    })
    const registry = new ModalWindowRegistry({ canDock: true })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          <HelmxExternalStoreContext.Provider value={store}>
            <ModalWindowProvider registry={registry} canDock>
              <ModalMinimizedBar />
              <ModalDockStageSlot />
              <ViewerWindowStage
                ArtifactPreviewModal={StubArtifactModal}
                WorkspaceFilePreviewModal={StubFileModal}
                HubChangelogModal={StubChangelogModal}
                SkillPreviewModal={StubSkillModal}
              />
            </ModalWindowProvider>
          </HelmxExternalStoreContext.Provider>,
        )
      })

      // 1. Open Artifact 1 (conv 1) in default modal mode and flip internal state to 'source'
      await act(async () => {
        store.actions.setActiveModal({ kind: 'artifact-preview', artifactId: 'spec-1', conversationId: 1 })
      })
      const toggleBefore = document.getElementById('toggle-spec-1') as HTMLButtonElement | null
      assert.ok(toggleBefore !== null)
      await act(async () => {
        toggleBefore.click()
      })
      assert.equal(toggleBefore.textContent, 'mode:source')

      // 2. Dock Artifact 1 -> activeModal becomes null, instance stays mounted with 'mode:source'
      await act(async () => {
        registry.setMode('artifact:spec-1', 'docked')
      })
      assert.equal(store.getActiveModal(), null, 'docking clears blocking activeModal')
      assert.ok(document.getElementById('toggle-spec-1') === toggleBefore, 'Artifact 1 was NOT unmounted')
      assert.equal(toggleBefore.textContent, 'mode:source', 'internal state preserved')

      // 3. Open File in Conv 2 -> opens as centered modal while Artifact 1 stays docked!
      await act(async () => {
        store.actions.setActiveModal({ kind: 'workspace-file', conversationId: 2, path: 'README.md', startLine: 10 })
      })
      assert.deepEqual(store.getActiveModal(), { kind: 'workspace-file', conversationId: 2, path: 'README.md', startLine: 10 })
      assert.ok(document.getElementById('toggle-spec-1') === toggleBefore, 'docked Artifact 1 unaffected by new modal')
      assert.equal(document.getElementById('file-2-README.md')?.textContent, 'README.md:10')

      // 4. Dock File in Conv 2 -> Artifact 1 parks in Minimized Bar, File 2 takes dock; clicking new line link updates File 2 in place
      await act(async () => {
        registry.setMode('file:2:README.md', 'docked')
      })
      assert.equal(store.getActiveModal(), null)
      assert.equal(registry.getEntry('artifact:spec-1')?.mode, 'minimized')
      assert.equal(registry.getEntry('file:2:README.md')?.mode, 'docked')

      await act(async () => {
        store.actions.setActiveModal({ kind: 'workspace-file', conversationId: 2, path: 'README.md', startLine: 42 })
      })
      assert.equal(store.getActiveModal(), null, 'updating already-docked file clears modal overlay immediately')
      assert.equal(document.getElementById('file-2-README.md')?.textContent, 'README.md:42')

      // 5. Open docked skill preview for Conv 1 -> Delete Conv 1 -> Conv 1 viewers pruned while Conv 2's docked README.md stays alive!
      await act(async () => {
        store.actions.setActiveModal({ kind: 'skill-preview', skillId: 'git-commit', conversationId: 1 })
      })
      assert.equal(document.getElementById('skill-preview-1-git-commit')?.textContent, 'git-commit@1')
      await act(async () => {
        registry.setMode('skill:1:git-commit', 'minimized')
      })
      assert.equal(registry.getEntry('skill:1:git-commit')?.mode, 'minimized')

      await act(async () => {
        store.updateLive((prev) => ({
          ...prev,
          conversations: [makeSummary(2)],
        }))
      })
      assert.ok(document.getElementById('toggle-spec-1') === null, 'deleted conversation viewer pruned')
      assert.ok(document.getElementById('skill-preview-1-git-commit') === null, 'deleted conversation skill viewer pruned')
      assert.equal(document.getElementById('file-2-README.md')?.textContent, 'README.md:42', 'surviving conversation viewer stays docked')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })
})
