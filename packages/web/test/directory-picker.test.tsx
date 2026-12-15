/**
 * Tests for cross-node DirectoryPickerModal, pure path helpers, and integration
 * with ProfileDetailDrawer and ComposerEnvFields.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import type { NodeDirectoryListing, NodeInfo, Profile } from '@helmx/protocol/browser'
import { actClick, actKey, actType, ensureHappyDom, flushMicrotasks, mockMatchMedia, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeTestStore } from './helpers/store.js'
import { ApiClientError } from '../src/lib/api.js'
import { ancestorPathsOf, filterDirectoryEntries, isMissingDirectoryError, resolveBrowseNodeTarget, splitPathBreadcrumbs } from '@helmx/plugin-client'

ensureHappyDom()

const { DirectoryPickerModal } = await import('@helmx/plugin-client')
const { withStoreRoot } = await import('./helpers/host-store.js')
const { ProfileDetailDrawer } = await import('../src/profiles/ProfileDetailDrawer.js')
const { ComposerEnvFields } = await import('../src/conversation/ComposerEnvFields.js')

const e = React.createElement

describe('directory-picker-model (pure)', () => {
  test('breadcrumbs, ancestors, hidden filtering, node resolution, and missing-dir errors', () => {
    assert.deepEqual(splitPathBreadcrumbs('/', 'posix'), [{ label: '/', path: '/' }])
    assert.deepEqual(splitPathBreadcrumbs('/root/code/helm/', 'posix'), [
      { label: '/', path: '/' }, { label: 'root', path: '/root' }, { label: 'code', path: '/root/code' }, { label: 'helm', path: '/root/code/helm' },
    ])
    assert.deepEqual(splitPathBreadcrumbs('c:\\', 'win32'), [{ label: 'C:\\', path: 'C:\\' }])
    assert.deepEqual(splitPathBreadcrumbs('c:\\Users\\alice\\work', 'win32'), [
      { label: 'C:\\', path: 'C:\\' }, { label: 'Users', path: 'C:\\Users' }, { label: 'alice', path: 'C:\\Users\\alice' }, { label: 'work', path: 'C:\\Users\\alice\\work' },
    ])
    assert.deepEqual(splitPathBreadcrumbs('\\\\srv\\share\\projects\\app', 'win32'), [
      { label: '\\\\srv\\share', path: '\\\\srv\\share\\' }, { label: 'projects', path: '\\\\srv\\share\\projects' }, { label: 'app', path: '\\\\srv\\share\\projects\\app' },
    ])

    assert.deepEqual(ancestorPathsOf('/a/b/c/d/e', 'posix', 4), ['/a/b/c/d', '/a/b/c', '/a/b', '/a'])
    assert.deepEqual(ancestorPathsOf('/a', 'posix', 4), ['/'])
    assert.deepEqual(ancestorPathsOf('/', 'posix', 4), [])
    assert.deepEqual(ancestorPathsOf('C:\\Users\\alice\\repo', 'win32', 4), ['C:\\Users\\alice', 'C:\\Users', 'C:\\'])
    assert.deepEqual(ancestorPathsOf('relative/path'), [])

    const entries = [{ name: 'alpha', path: '/w/alpha' }, { name: 'beta', path: '/w/beta' }, { name: '.helmx', path: '/w/.helmx' }, { name: '.git', path: '/w/.git' }]
    const def = filterDirectoryEntries(entries, { query: '', showHidden: false })
    assert.equal(def.hiddenCount, 2)
    assert.deepEqual(def.visible.map((x) => x.name), ['alpha', 'beta'])
    assert.deepEqual(filterDirectoryEntries(entries, { query: '.he', showHidden: false }).visible.map((x) => x.name), ['.helmx'])
    assert.deepEqual(filterDirectoryEntries(entries, { query: 'alp', showHidden: true }).visible.map((x) => x.name), ['alpha'])

    const nodes: NodeInfo[] = [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }, { id: 'win-off', kind: 'byom', online: false }]
    assert.ok(resolveBrowseNodeTarget('', nodes).canBrowse && resolveBrowseNodeTarget('gpu-1', nodes).canBrowse)
    assert.ok(resolveBrowseNodeTarget('win-off', nodes).isOffline && !resolveBrowseNodeTarget('win-off', nodes).canBrowse)
    assert.ok(resolveBrowseNodeTarget('missing', nodes).isUnknown && !resolveBrowseNodeTarget('missing', nodes).canBrowse)
    assert.equal(isMissingDirectoryError(new ApiClientError('not_found', 'missing', 404)), true)
    assert.equal(isMissingDirectoryError(new ApiClientError('not_directory', 'file', 400)), true)
    assert.equal(isMissingDirectoryError(new ApiClientError('node_offline', 'offline', 409)), false)
  })
})

describe('DirectoryPickerModal & host integrations (DOM)', () => {
  const restores: Array<() => void> = []
  afterEach(() => { for (const r of restores.splice(0)) r(); resetHappyDom() })

  const installFetchMock = (handler: (url: URL, init?: RequestInit) => Promise<Response> | Response) => {
    restores.push(stubFetch(async (input, init) => handler(new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost'), init)))
  }
  const makeListing = (path: string, entries: NodeDirectoryListing['entries'], overrides: Partial<NodeDirectoryListing> = {}): NodeDirectoryListing => ({
    nodeId: 'local', platform: 'posix', path, parent: '/', home: '/root', entries, truncated: false, ...overrides,
  })
  const waitFooter = (scope: ParentNode, expected: string) =>
    waitForCondition(() => (scope.querySelector('.dir-picker-footer-path')?.textContent ?? '') === expected)

  test('ProfileDetailDrawer opens DirectoryPickerModal, navigates, filters, toggles hidden, selects dir, keeps drawer open on Escape', async () => {
    const listings: Record<string, NodeDirectoryListing> = {
      '/root': makeListing('/root', [{ name: 'code', path: '/root/code' }, { name: 'docs', path: '/root/docs' }, { name: '.helmx', path: '/root/.helmx' }]),
      '/root/code': makeListing('/root/code', [{ name: 'helm', path: '/root/code/helm' }, { name: 'linked', path: '/root/code/linked', isSymlink: true }, { name: '.cache', path: '/root/code/.cache' }], { parent: '/root' }),
    }
    const profile: Profile = { id: 'coder', name: 'Coder', nodeId: 'local', cwd: '/root', system: 'Be concise.' }
    installFetchMock((url) => {
      if (url.pathname === '/api/profiles/coder') return jsonOk(profile)
      if (url.pathname === '/api/nodes/local/dirs') {
        const p = url.searchParams.get('path') ?? '/root'
        return listings[p] ? jsonOk(listings[p]) : jsonOk({ error: { code: 'not_found', message: `missing: ${p}` } }, 404)
      }
      return jsonOk({ error: { code: 'not_found', message: url.pathname } }, 404)
    })

    const store = makeTestStore({ profiles: [profile], nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-off', kind: 'byom', online: false }] })
    let drawerClosed = false
    await withStoreRoot(store, e(ProfileDetailDrawer, { profile, isNew: false, open: true, inline: true, onClose: () => { drawerClosed = true } }), async ({ host }) => {
      await flushMicrotasks()
      const cwdInput = host.querySelector<HTMLInputElement>('#profile-form-cwd')!
      const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
      assert.equal(cwdInput.value, '/root')
      assert.equal(browseBtn.disabled, false)

      await actClick(browseBtn)
      await waitFooter(host, '/root')
      const body = () => host.querySelector('.dir-picker-body')?.textContent ?? ''
      assert.ok(!/\.helmx/.test(body()) && /code/.test(body()))

      await actClick(host.querySelector<HTMLButtonElement>('button.dir-picker-hidden-toggle')!)
      assert.match(body(), /\.helmx/)

      const filter = host.querySelector<HTMLInputElement>('.dir-picker-search input')!
      await actType(filter, 'helm')
      await actKey(filter, 'Escape')
      assert.ok(filter.value === '' && host.querySelector('.dir-picker-modal') !== null && !drawerClosed)

      await actClick([...host.querySelectorAll<HTMLButtonElement>('.helmx-list-row-trigger')].find((b) => b.textContent?.includes('code'))!)
      await waitFooter(host, '/root/code')
      assert.match(body(), /Symlink/)

      await actClick(host.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!)
      await waitForCondition(() => host.querySelector('.dir-picker-modal') === null)
      assert.equal(cwdInput.value, '/root/code'); assert.equal(drawerClosed, false)

      await actClick(browseBtn)
      await waitFooter(host, '/root/code')
      const helmRow = [...host.querySelectorAll<HTMLElement>('.helmx-list-row')].find((r) => r.textContent?.includes('helm'))!
      await actClick(helmRow.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!)
      await waitForCondition(() => host.querySelector('.dir-picker-modal') === null)
      assert.ok(cwdInput.value === '/root/code/helm' && !drawerClosed)
    })
  })

  test('missing initialPath fallback, offline remote node browse guard, and ComposerEnvFields browsing', async () => {
    const offlineProfile: Profile = { id: 'remote-coder', name: 'Remote Coder', nodeId: 'gpu-off', cwd: '/srv/app' }
    installFetchMock((url) => {
      if (url.pathname === '/api/profiles/remote-coder') return jsonOk(offlineProfile)
      if (url.pathname === '/api/nodes/local/dirs') {
        const p = url.searchParams.get('path')
        return p === '/root/missing/nested' || p === '/root/missing'
          ? jsonOk({ error: { code: 'not_found', message: 'not found' } }, 404)
          : jsonOk(makeListing('/root', [{ name: 'work', path: '/root/work' }]))
      }
      if (url.pathname === '/api/nodes/gpu-1/dirs') {
        return jsonOk(makeListing('/home/dev/project', [{ name: 'api', path: '/home/dev/project/api' }], { nodeId: 'gpu-1', parent: '/home/dev', home: '/home/dev' }))
      }
      return jsonOk({}, 404)
    })

    await withStoreRoot(makeTestStore(), e(DirectoryPickerModal, { open: true, inline: true, nodeId: 'local', initialPath: '/root/missing/nested', onClose: () => {}, onSelect: () => {} }), async ({ host }) => {
      await waitFooter(host, '/root')
      assert.match(host.querySelector('.callout-warn')?.textContent ?? '', /\/root\/missing\/nested.*\/root/)
    })

    const offStore = makeTestStore({ profiles: [offlineProfile], nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-off', kind: 'byom', online: false }] })
    await withStoreRoot(offStore, e(ProfileDetailDrawer, { profile: offlineProfile, isNew: false, open: true, inline: true, onClose: () => {} }), async ({ host }) => {
      await flushMicrotasks()
      const cwd = host.querySelector<HTMLInputElement>('#profile-form-cwd')!
      assert.ok(host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!.disabled && !cwd.disabled)
      await actType(cwd, '/srv/manual-path')
      assert.equal(cwd.value, '/srv/manual-path')
    })

    const envStore = makeTestStore({ nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }] })
    let currentCwd = '/home/dev'
    const EnvHarness = () => {
      const [cwdVal, setCwdVal] = React.useState(currentCwd)
      return e(ComposerEnvFields, {
        nodeId: 'gpu-1', cwd: cwdVal, disabled: false, nodeAriaLabel: 'Node', cwdAriaLabel: 'Working directory', cwdPlaceholder: '/abs/path',
        onNodeChange: () => {}, onCwdChange: (next) => { currentCwd = next; setCwdVal(next) },
      })
    }
    await withStoreRoot(envStore, e(EnvHarness), async ({ host }) => {
      const inputEl = host.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
      const browseBtn = host.querySelector<HTMLButtonElement>('button.composer-env-cwd-browse')!
      assert.ok(inputEl !== null && browseBtn !== null && !browseBtn.disabled)
      await actClick(browseBtn)
      await waitFooter(document, '/home/dev/project')
      await actClick(document.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!)
      await waitForCondition(() => document.querySelector('.dir-picker-modal') === null)
      assert.ok(currentCwd === '/home/dev/project' && inputEl.value === '/home/dev/project')
    })
  })

  test('30+ entries, End+Enter & Up scrollTop reset, and mobile skips filter auto-focus', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ name: `dir-${String(i + 1).padStart(2, '0')}`, path: `/root/dir-${String(i + 1).padStart(2, '0')}` }))
    const listings: Record<string, NodeDirectoryListing> = {
      '/root': makeListing('/root', entries),
      '/root/dir-30': makeListing('/root/dir-30', [{ name: 'nested', path: '/root/dir-30/nested' }], { parent: '/root' }),
    }
    installFetchMock((url) => {
      const found = url.pathname === '/api/nodes/local/dirs' ? listings[url.searchParams.get('path') ?? '/root'] : undefined
      return found ? jsonOk(found) : jsonOk({ error: { code: 'not_found', message: 'missing' } }, 404)
    })

    const origWidth = window.innerWidth
    const media = mockMatchMedia((q) => q.includes('max-width: 680px') || q.includes('pointer: coarse'))
    restores.push(() => { media.restore(); Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true, writable: true }) })
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true, writable: true })

    await withStoreRoot(makeTestStore(), e(DirectoryPickerModal, { open: true, inline: true, nodeId: 'local', initialPath: '/root', onClose: () => {}, onSelect: () => {} }), async ({ host }) => {
      await waitFooter(host, '/root')
      const bodyEl = host.querySelector<HTMLElement>('.dir-picker-body')!
      assert.equal(bodyEl.querySelectorAll(':scope > .helmx-list .helmx-list-row').length, 30)
      assert.ok(document.activeElement !== host.querySelector('.dir-picker-search input') && document.activeElement === host.querySelector('.dir-picker-modal'))

      bodyEl.scrollTop = 240
      const shell = host.querySelector<HTMLElement>('.dir-picker-shell')!
      await actKey(shell, 'End'); await actKey(shell, 'Enter')
      await waitFooter(host, '/root/dir-30')
      assert.equal(bodyEl.scrollTop, 0)

      bodyEl.scrollTop = 180
      await actClick(host.querySelectorAll<HTMLButtonElement>('.dir-picker-nav button')[0]!)
      await waitFooter(host, '/root')
      assert.equal(bodyEl.scrollTop, 0)
      assert.equal(host.querySelectorAll('.dir-picker-body > .helmx-list .helmx-list-row').length, 30)
    })
  })
})
