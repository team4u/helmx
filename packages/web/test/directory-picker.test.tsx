/**
 * Tests for cross-node DirectoryPickerModal, pure path helpers, and integration
 * with ProfileDetailDrawer and ComposerEnvFields.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import type { NodeDirectoryListing, NodeInfo, Profile } from '@helmx/protocol/browser'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeTestStore } from './helpers/store.js'
import { ApiClientError } from '../src/lib/api.js'
import {
  ancestorPathsOf,
  filterDirectoryEntries,
  isMissingDirectoryError,
  resolveBrowseNodeTarget,
  splitPathBreadcrumbs,
} from '@helmx/plugin-client'

ensureHappyDom()

const { DirectoryPickerModal } = await import('@helmx/plugin-client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ProfileDetailDrawer } = await import('../src/profiles/ProfileDetailDrawer.js')
const { ComposerEnvFields } = await import('../src/conversation/ComposerEnvFields.js')

const e = React.createElement

describe('directory-picker-model (pure)', () => {
  test('splitPathBreadcrumbs handles POSIX, Windows drive, and UNC paths', () => {
    assert.deepEqual(splitPathBreadcrumbs('/', 'posix'), [{ label: '/', path: '/' }])
    assert.deepEqual(splitPathBreadcrumbs('/root/code/helm/', 'posix'), [
      { label: '/', path: '/' },
      { label: 'root', path: '/root' },
      { label: 'code', path: '/root/code' },
      { label: 'helm', path: '/root/code/helm' },
    ])
    assert.deepEqual(splitPathBreadcrumbs('c:\\', 'win32'), [{ label: 'C:\\', path: 'C:\\' }])
    assert.deepEqual(splitPathBreadcrumbs('c:\\Users\\alice\\work', 'win32'), [
      { label: 'C:\\', path: 'C:\\' },
      { label: 'Users', path: 'C:\\Users' },
      { label: 'alice', path: 'C:\\Users\\alice' },
      { label: 'work', path: 'C:\\Users\\alice\\work' },
    ])
    assert.deepEqual(splitPathBreadcrumbs('\\\\srv\\share\\projects\\app', 'win32'), [
      { label: '\\\\srv\\share', path: '\\\\srv\\share\\' },
      { label: 'projects', path: '\\\\srv\\share\\projects' },
      { label: 'app', path: '\\\\srv\\share\\projects\\app' },
    ])
  })

  test('ancestorPathsOf collects up to maxDepth parent directories', () => {
    assert.deepEqual(ancestorPathsOf('/a/b/c/d/e', 'posix', 4), ['/a/b/c/d', '/a/b/c', '/a/b', '/a'])
    assert.deepEqual(ancestorPathsOf('/a', 'posix', 4), ['/'])
    assert.deepEqual(ancestorPathsOf('/', 'posix', 4), [])
    assert.deepEqual(ancestorPathsOf('C:\\Users\\alice\\repo', 'win32', 4), ['C:\\Users\\alice', 'C:\\Users', 'C:\\'])
    assert.deepEqual(ancestorPathsOf('relative/path'), [])
  })

  test('filterDirectoryEntries respects showHidden and auto-reveals dot queries', () => {
    const entries = [
      { name: 'alpha', path: '/w/alpha' },
      { name: 'beta', path: '/w/beta' },
      { name: '.helmx', path: '/w/.helmx' },
      { name: '.git', path: '/w/.git' },
    ]
    const defaultFiltered = filterDirectoryEntries(entries, { query: '', showHidden: false })
    assert.equal(defaultFiltered.hiddenCount, 2)
    assert.deepEqual(defaultFiltered.visible.map((x) => x.name), ['alpha', 'beta'])
    assert.deepEqual(filterDirectoryEntries(entries, { query: '.he', showHidden: false }).visible.map((x) => x.name),
      ['.helmx'])
    assert.deepEqual(filterDirectoryEntries(entries, { query: 'alp', showHidden: true }).visible.map((x) => x.name),
      ['alpha'])
  })

  test('resolveBrowseNodeTarget and isMissingDirectoryError', () => {
    const nodes: NodeInfo[] = [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: true },
      { id: 'win-off', kind: 'byom', online: false },
    ]
    assert.equal(resolveBrowseNodeTarget('', nodes).canBrowse, true)
    assert.equal(resolveBrowseNodeTarget('gpu-1', nodes).canBrowse, true)
    assert.equal(resolveBrowseNodeTarget('win-off', nodes).isOffline, true)
    assert.equal(resolveBrowseNodeTarget('win-off', nodes).canBrowse, false)
    assert.equal(resolveBrowseNodeTarget('missing', nodes).isUnknown, true)
    assert.equal(resolveBrowseNodeTarget('missing', nodes).canBrowse, false)

    assert.equal(isMissingDirectoryError(new ApiClientError('not_found', 'missing', 404)), true)
    assert.equal(isMissingDirectoryError(new ApiClientError('not_directory', 'file', 400)), true)
    assert.equal(isMissingDirectoryError(new ApiClientError('node_offline', 'offline', 409)), false)
  })
})

describe('DirectoryPickerModal & host integrations (DOM)', () => {
  const mounts: MountedDomRoot[] = []
  const restores: Array<() => void> = []

  afterEach(() => {
    for (const mounted of mounts.splice(0)) mounted.unmount()
    for (const restore of restores.splice(0)) restore()
    resetHappyDom()
  })

  function installFetchMock(handler: (url: URL, init?: RequestInit) => Promise<Response> | Response): void {
    restores.push(
      stubFetch(async (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        return handler(new URL(rawUrl, 'http://localhost'), init)
      }),
    )
  }

  async function mountTracked(element: React.ReactElement): Promise<MountedDomRoot> {
    const mounted = await mountDomRoot(element)
    mounts.push(mounted)
    return mounted
  }

  const makeListing = (
    path: string,
    entries: NodeDirectoryListing['entries'],
    overrides: Partial<NodeDirectoryListing> = {},
  ): NodeDirectoryListing => ({
    nodeId: 'local',
    platform: 'posix',
    path,
    parent: '/',
    home: '/root',
    entries,
    truncated: false,
    ...overrides,
  })

  const waitForFooterPath = (scope: ParentNode, expected: string) =>
    waitForCondition(() => (scope.querySelector('.dir-picker-footer-path')?.textContent ?? '') === expected)

  test('ProfileDetailDrawer opens DirectoryPickerModal, navigates, filters, toggles hidden, selects dir, and keeps drawer open on Escape', async () => {
    const listings: Record<string, NodeDirectoryListing> = {
      '/root': makeListing('/root', [
        { name: 'code', path: '/root/code' },
        { name: 'docs', path: '/root/docs' },
        { name: '.helmx', path: '/root/.helmx' },
      ]),
      '/root/code': makeListing('/root/code', [
        { name: 'helm', path: '/root/code/helm' },
        { name: 'linked', path: '/root/code/linked', isSymlink: true },
        { name: '.cache', path: '/root/code/.cache' },
      ], { parent: '/root' }),
    }
    const coderProfile: Profile = { id: 'coder', name: 'Coder', nodeId: 'local', cwd: '/root', system: 'Be concise.' }

    installFetchMock((url) => {
      if (url.pathname === '/api/profiles/coder') return jsonOk(coderProfile)
      if (url.pathname === '/api/nodes/local/dirs') {
        const reqPath = url.searchParams.get('path') ?? '/root'
        return listings[reqPath]
          ? jsonOk(listings[reqPath])
          : jsonOk({ error: { code: 'not_found', message: `missing: ${reqPath}` } }, 404)
      }
      return jsonOk({ error: { code: 'not_found', message: url.pathname } }, 404)
    })

    const store = makeTestStore({
      profiles: [coderProfile],
      nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-off', kind: 'byom', online: false }],
    })
    let drawerClosed = false
    const { host } = await mountTracked(
      e(
        HostStoreProviders,
        { value: store },
        e(ProfileDetailDrawer, {
          profile: coderProfile,
          isNew: false,
          open: true,
          inline: true,
          onClose: () => {
            drawerClosed = true
          },
        }),
      ),
    )

    await flushMicrotasks()
    const cwdInput = host.querySelector<HTMLInputElement>('#profile-form-cwd')!
    const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.equal(cwdInput.value, '/root')
    assert.equal(browseBtn.disabled, false)

    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') !== null)
    await waitForFooterPath(host, '/root')

    const bodyText = () => host.querySelector('.dir-picker-body')?.textContent ?? ''
    assert.doesNotMatch(bodyText(), /\.helmx/)
    assert.match(bodyText(), /code/)

    await actClick(host.querySelector<HTMLButtonElement>('button.dir-picker-hidden-toggle')!)
    assert.match(bodyText(), /\.helmx/)

    const filterInput = host.querySelector<HTMLInputElement>('.dir-picker-search input')!
    await actType(filterInput, 'helm')
    assert.equal(filterInput.value, 'helm')
    await actKey(filterInput, 'Escape')
    assert.equal(filterInput.value, '')
    assert.ok(host.querySelector('.dir-picker-modal') !== null)
    assert.equal(drawerClosed, false)

    const codeTrigger = [...host.querySelectorAll<HTMLButtonElement>('.helmx-list-row-trigger')].find((b) =>
      b.textContent?.includes('code'),
    )!
    await actClick(codeTrigger)
    await waitForFooterPath(host, '/root/code')
    assert.match(bodyText(), /Symlink/)

    await actClick(host.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') === null)
    assert.equal(cwdInput.value, '/root/code')
    assert.equal(drawerClosed, false)

    await actClick(browseBtn)
    await waitForFooterPath(host, '/root/code')
    const helmRow = [...host.querySelectorAll<HTMLElement>('.helmx-list-row')].find((r) =>
      r.textContent?.includes('helm'),
    )!
    await actClick(helmRow.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') === null)
    assert.equal(cwdInput.value, '/root/code/helm')
    assert.equal(drawerClosed, false)
  })

  test('DirectoryPickerModal probes parent on missing initialPath and renders fallback notice', async () => {
    installFetchMock((url) => {
      if (url.pathname === '/api/nodes/local/dirs') {
        const reqPath = url.searchParams.get('path')
        if (reqPath === '/root/missing/nested' || reqPath === '/root/missing') {
          return jsonOk({ error: { code: 'not_found', message: 'not found' } }, 404)
        }
        return jsonOk(makeListing('/root', [{ name: 'work', path: '/root/work' }]))
      }
      return jsonOk({}, 404)
    })

    const { host } = await mountTracked(
      e(
        HostStoreProviders,
        { value: makeTestStore() },
        e(DirectoryPickerModal, {
          open: true,
          inline: true,
          nodeId: 'local',
          initialPath: '/root/missing/nested',
          onClose: () => {},
          onSelect: () => {},
        }),
      ),
    )

    await waitForFooterPath(host, '/root')
    assert.match(host.querySelector('.callout-warn')?.textContent ?? '', /\/root\/missing\/nested.*\/root/)
  })

  test('offline remote node disables browse buttons while keeping cwd input editable', async () => {
    const offlineProfile: Profile = { id: 'remote-coder', name: 'Remote Coder', nodeId: 'gpu-off', cwd: '/srv/app' }
    installFetchMock((url) => (url.pathname === '/api/profiles/remote-coder' ? jsonOk(offlineProfile) : jsonOk({},
      404)))

    const store = makeTestStore({
      profiles: [offlineProfile],
      nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-off', kind: 'byom', online: false }],
    })
    const { host } = await mountTracked(
      e(
        HostStoreProviders,
        { value: store },
        e(ProfileDetailDrawer, { profile: offlineProfile, isNew: false, open: true, inline: true, onClose: () => {} }),
      ),
    )

    await flushMicrotasks()
    const cwdInput = host.querySelector<HTMLInputElement>('#profile-form-cwd')!
    const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.equal(browseBtn.disabled, true)
    assert.equal(cwdInput.disabled, false)
    await actType(cwdInput, '/srv/manual-path')
    assert.equal(cwdInput.value, '/srv/manual-path')
  })

  test('ComposerEnvFields keeps input.composer-env-cwd-input intact and supports browsing', async () => {
    installFetchMock((url) =>
      url.pathname === '/api/nodes/gpu-1/dirs'
        ? jsonOk(
            makeListing('/home/dev/project', [{ name: 'api', path: '/home/dev/project/api' }], {
              nodeId: 'gpu-1',
              parent: '/home/dev',
              home: '/home/dev',
            }),
          )
        : jsonOk({}, 404),
    )

    const store = makeTestStore({
      nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }],
    })
    let currentCwd = '/home/dev'
    const Harness = () => {
      const [cwdVal, setCwdVal] = React.useState(currentCwd)
      return e(ComposerEnvFields, {
        nodeId: 'gpu-1',
        cwd: cwdVal,
        disabled: false,
        nodeAriaLabel: 'Node',
        cwdAriaLabel: 'Working directory',
        cwdPlaceholder: '/abs/path',
        onNodeChange: () => {},
        onCwdChange: (next) => {
          currentCwd = next
          setCwdVal(next)
        },
      })
    }

    const { host } = await mountTracked(e(HostStoreProviders, { value: store }, e(Harness)))
    const inputEl = host.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
    const browseBtn = host.querySelector<HTMLButtonElement>('button.composer-env-cwd-browse')!
    assert.ok(inputEl !== null && browseBtn !== null && !browseBtn.disabled)

    await actClick(browseBtn)
    await waitForCondition(() => document.querySelector('.dir-picker-modal') !== null)
    await waitForFooterPath(document, '/home/dev/project')

    await actClick(document.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!)
    await waitForCondition(() => document.querySelector('.dir-picker-modal') === null)
    assert.equal(currentCwd, '/home/dev/project')
    assert.equal(inputEl.value, '/home/dev/project')
  })

  test('DirectoryPickerModal renders 30+ entries, navigates via End+Enter and Up button while resetting scrollTop, and skips filter auto-focus on mobile', async () => {
    const entries = Array.from({ length: 30 }, (_, idx) => {
      const name = `dir-${String(idx + 1).padStart(2, '0')}`
      return { name, path: `/root/${name}` }
    })
    const listings: Record<string, NodeDirectoryListing> = {
      '/root': makeListing('/root', entries),
      '/root/dir-30': makeListing('/root/dir-30', [{ name: 'nested', path: '/root/dir-30/nested' }],
        { parent: '/root' }),
    }
    installFetchMock((url) => {
      const found = url.pathname === '/api/nodes/local/dirs' ? listings[
        url.searchParams.get('path') ?? '/root'] : undefined
      return found ? jsonOk(found) : jsonOk({ error: { code: 'not_found', message: 'missing' } }, 404)
    })

    const originalMatchMedia = window.matchMedia
    const originalWidth = window.innerWidth
    try {
      Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true, writable: true })
      window.matchMedia = ((query: string) => ({
        matches: query.includes('max-width: 680px') || query.includes('pointer: coarse'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia

      const { host } = await mountTracked(
        e(
          HostStoreProviders,
          { value: makeTestStore() },
          e(DirectoryPickerModal, {
            open: true,
            inline: true,
            nodeId: 'local',
            initialPath: '/root',
            onClose: () => {},
            onSelect: () => {},
          }),
        ),
      )

      await waitForFooterPath(host, '/root')
      const bodyEl = host.querySelector<HTMLElement>('.dir-picker-body')!
      assert.equal(bodyEl.querySelectorAll(':scope > .helmx-list .helmx-list-row').length, 30)

      const filterInput = host.querySelector<HTMLInputElement>('.dir-picker-search input')!
      const modalEl = host.querySelector<HTMLElement>('.dir-picker-modal')!
      assert.ok(document.activeElement !== filterInput)
      assert.ok(document.activeElement === modalEl)

      bodyEl.scrollTop = 240
      const shellEl = host.querySelector<HTMLElement>('.dir-picker-shell')!
      await actKey(shellEl, 'End')
      await actKey(shellEl, 'Enter')
      await waitForFooterPath(host, '/root/dir-30')
      assert.equal(bodyEl.scrollTop, 0)

      bodyEl.scrollTop = 180
      await actClick(host.querySelectorAll<HTMLButtonElement>('.dir-picker-nav button')[0]!)
      await waitForFooterPath(host, '/root')
      assert.equal(bodyEl.scrollTop, 0)
      assert.equal(host.querySelectorAll('.dir-picker-body > .helmx-list .helmx-list-row').length, 30)
    } finally {
      window.matchMedia = originalMatchMedia
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true, writable: true })
    }
  })
})
