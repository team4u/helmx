/**
 * Switching execution nodes pre-fills the target node's home directory.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import type { NodeDirectoryListing } from '@helmx/protocol/browser'
import { actClick, actType, buttonByText, ensureHappyDom, mockMatchMedia, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { getStandbyDraft, resetStandbyDrafts, useStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'

ensureHappyDom()

const { withStoreRoot } = await import('./helpers/host-store.js')
const { SessionEnvBar } = await import('../src/conversation/SessionEnvBar.js')
const { StandbyEnvBar } = await import('../src/conversation/StandbyControls.js')
const { useEnvNodeHome } = await import('../src/conversation/use-env-node-home.js')

const e = React.createElement
const makeListing = (nodeId: string, path: string, home: string): NodeDirectoryListing =>
  ({ nodeId, path, home, parent: null, entries: [], truncated: false })

const stubHomes = (extra: Record<string, Response> = {}) => stubFetch((input) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
  if (extra[url.pathname] !== undefined) return Promise.resolve(extra[url.pathname]!)
  if (url.pathname === '/api/nodes/local/dirs') return Promise.resolve(jsonOk(makeListing('local', '/root', '/root')))
  if (url.pathname === '/api/nodes/gpu-1/dirs') return Promise.resolve(jsonOk(makeListing('gpu-1', '/home/dev', '/home/dev')))
  return Promise.resolve(jsonOk({ error: { code: 'not_found', message: 'unknown node' } }, 404))
})

afterEach(() => {
  resetStandbyDrafts()
  resetHappyDom()
})

describe('env node home', () => {
  test('useEnvNodeHome resolves the target node home, clears stale cwd, and reports offline failures', async () => {
    const restore = stubHomes({
      '/api/nodes/gpu-off/dirs': jsonOk({ error: { code: 'node_offline', message: 'node gpu-off is offline' } }, 409),
    })
    try {
      const updates: Array<{ nodeId: string; cwd: string }> = []
      const Harness = () => {
        const [nodeId, setNodeId] = React.useState('local')
        const { resolving, error, onNodeChange } = useEnvNodeHome((next) => updates.push(next))
        return e('div', null,
          e('span', { className: 'state' }, `${nodeId}:${resolving ? 'resolving' : 'idle'}`),
          e('button', { className: 'to-gpu', onClick: () => { onNodeChange({ nodeId, cwd: '/root/old' }, 'gpu-1'); setNodeId('gpu-1') } }),
          e('button', { className: 'to-off', onClick: () => { onNodeChange({ nodeId, cwd: '' }, 'gpu-off'); setNodeId('gpu-off') } }),
          error !== null ? e('span', { className: 'error' }, error) : null,
        )
      }
      await withStoreRoot(makeTestStore(), e(Harness), async ({ host }) => {
        await actClick(host.querySelector<HTMLButtonElement>('.to-gpu')!)
        await waitForCondition(() => host.querySelector('.state')?.textContent === 'gpu-1:idle')
        assert.deepEqual(updates, [{ nodeId: 'gpu-1', cwd: '' }, { nodeId: 'gpu-1', cwd: '/home/dev' }])

        await actClick(host.querySelector<HTMLButtonElement>('.to-off')!)
        await waitForCondition(() => host.querySelector('.error') !== null)
        assert.match(host.querySelector('.error')?.textContent ?? '', /node gpu-off is offline/)
        assert.equal(updates[updates.length - 1]?.cwd, '')
      })
    } finally { restore() }
  })

  test('StandbyEnvBar suggests the local home without overriding defaults until edited', async () => {
    const restore = stubHomes()
    try {
      mockMatchMedia(() => false)
      resetStandbyDrafts()
      const key = 'primary:assistant'
      const Harness = () => e(StandbyEnvBar, {
        draftKey: key, draft: useStandbyDraft(key), defaultEnv: { nodeId: 'local' },
        disabled: false, onResetToDefault: () => {},
      })
      await withStoreRoot(makeTestStore(), e(Harness), async ({ host }) => {
        const custom = host.querySelector<HTMLButtonElement>('.agent-standby-env-bar')!
        await actClick(custom)
        await waitForCondition(() => document.querySelector<HTMLInputElement>('input.composer-env-cwd-input')?.value === '/root')
        assert.equal(getStandbyDraft(key).envCustomized, false)
        await actType(document.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!, '/root/code')
        assert.equal(getStandbyDraft(key).envNodeId, 'local')
        assert.equal(getStandbyDraft(key).envCwd, '/root/code')
      })
    } finally { restore() }
  })
})

test('session directory changes wait for Save and cancel restores the existing conversation coordinates', async () => {
  const saved: unknown[] = []
  const conversation = makeConversation(77, { nodeId: 'local', cwd: '/existing' })
  const restore = stubFetch(async (input, init) => {
    assert.ok(String(input).endsWith('/api/conversations/77') && init?.method === 'PATCH')
    saved.push(JSON.parse(String(init.body)))
    return jsonOk({ ...conversation, nodeId: 'gpu-1', cwd: '/remote/build' })
  })
  try {
    const store = makeTestStore({ nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }] })
    let blocked = false
    await withStoreRoot(store, e(SessionEnvBar, {
      conversation, sendBlocked: false, onBlockerChange: b => { blocked = b.blocked },
      resources: [{ id: 'build', name: 'Build', kind: 'workspace', nodeId: 'gpu-1', cwd: '/remote/build' }],
    }), async ({ host }) => {
      const cwd = host.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
      const choose = async () => {
        await actClick(host.querySelector('button[aria-label="Profile directory"]'))
        await actClick(document.querySelector('[role="option"]'))
      }
      assert.equal(cwd.value, '/existing')
      await choose()
      assert.ok(blocked)
      assert.equal(cwd.value, '/remote/build')
      await actClick(buttonByText(host, 'Cancel'))
      assert.equal(cwd.value, '/existing')
      assert.ok(!blocked && !saved.length)
      await choose()
      await actClick(buttonByText(host, 'Save'))
      await waitForCondition(() => !blocked)
      assert.deepEqual(saved, [{ nodeId: 'gpu-1', cwd: '/remote/build' }])
    })
  } finally { restore() }
})

test('a saved directory can replace a pending home suggestion and ignores its late result', async () => {
  const pending = deferred<Response>()
  const restore = stubFetch(() => pending.promise)
  try {
    mockMatchMedia(() => false)
    const store = makeTestStore({ nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'win', kind: 'byom', online: true }] })
    const key = 'primary:coder'
    const cwd = String.raw`\\files\share\src`
    const Harness = () => e(StandbyEnvBar, {
      draftKey: key, draft: useStandbyDraft(key), defaultEnv: { nodeId: 'local' },
      resources: [{ kind: 'workspace', id: 'src', name: 'Source', nodeId: 'win', cwd }],
      disabled: false, onResetToDefault: () => {},
    })
    await withStoreRoot(store, e(Harness), async ({ host }) => {
      await actClick(host.querySelector('.agent-standby-env-bar'))
      const field = document.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
      assert.ok(field.disabled)
      await actClick(document.querySelector('button[aria-label="Profile directory"]'))
      await actClick(document.querySelector('[role="option"]'))
      await React.act(async () => { pending.resolve(jsonOk(makeListing('local', '/root', '/root'))) })
      assert.ok(!field.disabled && field.getAttribute('aria-invalid') !== 'true')
      assert.equal(field.value, cwd)
      assert.equal(getStandbyDraft(key).envNodeId, 'win')
    })
  } finally { restore() }
})
