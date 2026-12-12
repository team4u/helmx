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
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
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
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { actClick, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

afterEach(() => resetHappyDom())

const makeSummary = (id: number) =>
  makeConversation({ id, title: `Conv ${id}`, profileId: 'default', cwd: '/workspace', model: 'faux/model' })

describe('viewer-window-pool-model pure state machine', () => {
  test('persists and clamps modal dock ratio safely', () => {
    const mem = new Map<string, string>()
    const reader = { getItem: (k: string) => mem.get(k) ?? null }
    const writer = { setItem: (k: string, v: string) => { mem.set(k, v) } }

    assert.equal(loadModalDockRatio(reader), 0.42)
    assert.equal(saveModalDockRatio(0.95, writer), 0.66)
    assert.equal(loadModalDockRatio(reader), 0.66)
    assert.equal(saveModalDockRatio(0.1, writer), 0.24)
    assert.equal(loadModalDockRatio(reader), 0.24)
  })

  test('retains parked viewers across switches, suspends across transient Mod+K, and evicts oldest parked', () => {
    let pool: ViewerPoolItem[] = []
    const art1 = { kind: 'artifact-preview' as const, artifactId: 'a1', conversationId: 1 }
    const file2 = { kind: 'workspace-file' as const, conversationId: 2, path: 'docs/spec.md' }

    pool = reconcileViewerPoolOnActiveModal(pool, null, art1).pool
    assert.equal(pool.length, 1)
    assert.equal(pool[0]!.parked, false)

    pool = applyViewerWindowModeChange(pool, 'artifact:a1', 'docked')
    assert.equal(pool[0]!.parked, true)

    pool = reconcileViewerPoolOnActiveModal(pool, art1, null).pool
    assert.equal(pool.length, 1, 'docked viewer survives activeModal clearing')

    pool = reconcileViewerPoolOnActiveModal(pool, null, file2).pool
    assert.equal(pool.length, 2)
    assert.equal(pool.find((i) => i.key === 'artifact:a1')?.parked, true)
    assert.equal(pool.find((i) => i.key === 'file:2:docs/spec.md')?.parked, false)

    pool = reconcileViewerPoolOnActiveModal(pool, file2, { kind: 'command-palette' }).pool
    assert.equal(pool.length, 2)
    assert.equal(pool.find((i) => i.key === 'file:2:docs/spec.md')?.suspendedByTransient, true)

    const onPaletteEsc = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, {
      navigatedWhileTransient: false,
    })
    assert.deepEqual(onPaletteEsc.restoreSuspendedSpec, file2)
    pool = onPaletteEsc.pool

    pool = reconcileViewerPoolOnActiveModal(pool, file2, { kind: 'command-palette' }).pool
    const onPaletteNav = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, {
      navigatedWhileTransient: true,
    })
    assert.equal(onPaletteNav.restoreSuspendedSpec, null)
    assert.deepEqual(onPaletteNav.pool.map((i) => i.key), ['artifact:a1'])

    pool = onPaletteNav.pool
    for (let idx = 2; idx <= MAX_VIEWER_POOL_SIZE + 1; idx += 1) {
      const spec = { kind: 'artifact-preview' as const, artifactId: `a${idx}`, conversationId: idx }
      pool = reconcileViewerPoolOnActiveModal(pool, null, spec).pool
      pool = applyViewerWindowModeChange(pool, `artifact:a${idx}`, 'minimized')
    }
    assert.equal(pool.length, MAX_VIEWER_POOL_SIZE)
    assert.equal(pool.some((i) => i.key === 'artifact:a1'), false, 'oldest parked viewer a1 evicted')

    pool = pruneDeletedConversationsFromPool(pool, new Set([3, 5]))
    assert.deepEqual(pool.map((i) => i.key), ['artifact:a3', 'artifact:a5'])

    pool = removeViewerByKey(pool, 'artifact:a3')
    assert.deepEqual(pool.map((i) => i.key), ['artifact:a5'])
  })

  test('tracks skill-preview pool keys, suspends/restores across Mod+K, and prunes conversation-bound skills', () => {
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

    pool = reconcileViewerPoolOnActiveModal(pool, hubSkill, { kind: 'command-palette' }).pool
    assert.equal(pool.find((i) => i.key === 'skill:hub:helmx-cli')?.suspendedByTransient, true)
    const restored = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, {
      navigatedWhileTransient: false,
    })
    assert.deepEqual(restored.restoreSuspendedSpec, hubSkill)
    pool = restored.pool

    pool = pruneDeletedConversationsFromPool(pool, new Set([2]))
    assert.deepEqual(pool.map((i) => i.key), ['skill:hub:helmx-cli'])
  })
})

describe('ViewerWindowStage DOM integration', () => {
  function StubArtifactModal({ artifactId, windowId, onWindowModeChange, onClose }: ArtifactPreviewModalProps) {
    const [viewMode, setViewMode] = useState<'rich' | 'source'>('rich')
    return (
      <ModalDialog
        open dockable windowId={windowId} onWindowModeChange={onWindowModeChange}
        onClose={onClose} size="lg" title={`Artifact ${artifactId}`}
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

  const StubFileModal = ({
    conversationId, path, startLine, windowId, onWindowModeChange, onClose,
  }: WorkspaceFilePreviewModalProps) => (
    <ModalDialog
      open dockable windowId={windowId} onWindowModeChange={onWindowModeChange}
      onClose={onClose} size="lg" title={path}
    >
      <div id={`file-${conversationId}-${path}`}>{`${path}:${startLine ?? 0}`}</div>
    </ModalDialog>
  )

  const StubChangelogModal = ({ from, windowId, onWindowModeChange, onClose }: HubChangelogModalProps) => (
    <ModalDialog
      open dockable windowId={windowId} onWindowModeChange={onWindowModeChange}
      onClose={onClose} size="lg" title={`Changelog ${from ?? 'all'}`}
    >
      <div>changelog</div>
    </ModalDialog>
  )

  const StubSkillModal = ({
    skillId, conversationId, windowId, onWindowModeChange, onClose,
  }: SkillPreviewModalProps) => (
    <ModalDialog
      open dockable windowId={windowId} onWindowModeChange={onWindowModeChange}
      onClose={onClose} size="lg" title={`Skill ${skillId}`}
    >
      <div id={`skill-preview-${conversationId ?? 'hub'}-${skillId}`}>
        {`${skillId}@${conversationId ?? 'hub'}`}
      </div>
    </ModalDialog>
  )

  test('docks artifact without unmount, opens concurrent file modal, updates in place, and prunes deleted conv', async () => {
    const store = makeTestStore({ conversations: [makeSummary(1), makeSummary(2)] })
    const registry = new ModalWindowRegistry({ canDock: true })
    await withMountedRoot(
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
      async () => {
        await act(async () => {
          store.actions.setActiveModal({ kind: 'artifact-preview', artifactId: 'spec-1', conversationId: 1 })
        })
        const toggleBefore = document.getElementById('toggle-spec-1') as HTMLButtonElement | null
        assert.ok(toggleBefore !== null)
        await actClick(toggleBefore)
        assert.equal(toggleBefore.textContent, 'mode:source')

        await act(async () => registry.setMode('artifact:spec-1', 'docked'))
        assert.equal(store.getActiveModal(), null, 'docking clears blocking activeModal')
        assert.ok(document.getElementById('toggle-spec-1') === toggleBefore, 'Artifact 1 was NOT unmounted')
        assert.equal(toggleBefore.textContent, 'mode:source', 'internal state preserved')

        const fileModal = {
          kind: 'workspace-file' as const,
          conversationId: 2,
          path: 'README.md',
          startLine: 10,
        }
        await act(async () => store.actions.setActiveModal(fileModal))
        assert.deepEqual(store.getActiveModal(), fileModal)
        assert.ok(document.getElementById('toggle-spec-1') === toggleBefore)
        assert.equal(document.getElementById('file-2-README.md')?.textContent, 'README.md:10')

        await act(async () => registry.setMode('file:2:README.md', 'docked'))
        assert.equal(store.getActiveModal(), null)
        assert.equal(registry.getEntry('artifact:spec-1')?.mode, 'minimized')
        assert.equal(registry.getEntry('file:2:README.md')?.mode, 'docked')

        await act(async () => store.actions.setActiveModal({ ...fileModal, startLine: 42 }))
        assert.equal(store.getActiveModal(), null)
        assert.equal(document.getElementById('file-2-README.md')?.textContent, 'README.md:42')

        await act(async () => {
          store.actions.setActiveModal({ kind: 'skill-preview', skillId: 'git-commit', conversationId: 1 })
        })
        assert.equal(document.getElementById('skill-preview-1-git-commit')?.textContent, 'git-commit@1')
        await act(async () => registry.setMode('skill:1:git-commit', 'minimized'))
        assert.equal(registry.getEntry('skill:1:git-commit')?.mode, 'minimized')

        await act(async () => {
          store.updateLive((prev) => ({ ...prev, conversations: [makeSummary(2)] }))
        })
        assert.ok(document.getElementById('toggle-spec-1') === null)
        assert.ok(document.getElementById('skill-preview-1-git-commit') === null)
        assert.equal(document.getElementById('file-2-README.md')?.textContent, 'README.md:42')
      },
    )
  })
})
