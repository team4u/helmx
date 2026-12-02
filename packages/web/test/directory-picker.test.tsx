/**
 * Tests for cross-node DirectoryPickerModal, pure path helpers, and integration
 * with ProfileDetailDrawer and ComposerEnvFields.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { NodeDirectoryListing, NodeInfo, Profile } from '@helmx/protocol/browser'
import {
  ensureHappyDom,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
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
  test('splitPathBreadcrumbs handles POSIX, Windows drive, and UNC paths', { timeout: 60_000 }, () => {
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

  test('ancestorPathsOf collects up to maxDepth parent directories', { timeout: 60_000 }, () => {
    assert.deepEqual(ancestorPathsOf('/a/b/c/d/e', 'posix', 4), [
      '/a/b/c/d',
      '/a/b/c',
      '/a/b',
      '/a',
    ])
    assert.deepEqual(ancestorPathsOf('/a', 'posix', 4), ['/'])
    assert.deepEqual(ancestorPathsOf('/', 'posix', 4), [])
    assert.deepEqual(ancestorPathsOf('C:\\Users\\alice\\repo', 'win32', 4), [
      'C:\\Users\\alice',
      'C:\\Users',
      'C:\\',
    ])
    assert.deepEqual(ancestorPathsOf('relative/path'), [])
  })

  test('filterDirectoryEntries respects showHidden and auto-reveals dot queries', { timeout: 60_000 }, () => {
    const entries = [
      { name: 'alpha', path: '/w/alpha' },
      { name: 'beta', path: '/w/beta' },
      { name: '.helmx', path: '/w/.helmx' },
      { name: '.git', path: '/w/.git' },
    ]
    const defaultFiltered = filterDirectoryEntries(entries, { query: '', showHidden: false })
    assert.equal(defaultFiltered.hiddenCount, 2)
    assert.deepEqual(defaultFiltered.visible.map((x) => x.name), ['alpha', 'beta'])

    const dotQueryFiltered = filterDirectoryEntries(entries, { query: '.he', showHidden: false })
    assert.deepEqual(dotQueryFiltered.visible.map((x) => x.name), ['.helmx'])

    const showAllFiltered = filterDirectoryEntries(entries, { query: 'alp', showHidden: true })
    assert.deepEqual(showAllFiltered.visible.map((x) => x.name), ['alpha'])
  })

  test('resolveBrowseNodeTarget and isMissingDirectoryError', { timeout: 60_000 }, () => {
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
  const originalFetch = globalThis.fetch
  const mounts: MountedDomRoot[] = []

  afterEach(async () => {
    for (const mounted of mounts.splice(0)) {
      mounted.unmount()
    }
    globalThis.fetch = originalFetch
    resetHappyDom()
  }, { timeout: 60_000 })

  function installFetchMock(
    handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
  ): void {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      return handler(new URL(rawUrl, 'http://localhost'), init)
    }) as typeof fetch
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  test('ProfileDetailDrawer opens DirectoryPickerModal, navigates, filters, toggles hidden, selects dir, and keeps drawer open on Escape', { timeout: 60_000 }, async () => {
    const listings: Record<string, NodeDirectoryListing> = {
      '/root': {
        nodeId: 'local',
        platform: 'posix',
        path: '/root',
        parent: '/',
        home: '/root',
        entries: [
          { name: 'code', path: '/root/code' },
          { name: 'docs', path: '/root/docs' },
          { name: '.helmx', path: '/root/.helmx' },
        ],
        truncated: false,
      },
      '/root/code': {
        nodeId: 'local',
        platform: 'posix',
        path: '/root/code',
        parent: '/root',
        home: '/root',
        entries: [
          { name: 'helm', path: '/root/code/helm' },
          { name: 'linked', path: '/root/code/linked', isSymlink: true },
          { name: '.cache', path: '/root/code/.cache' },
        ],
        truncated: false,
      },
    }

    const coderProfile: Profile = {
      id: 'coder',
      name: 'Coder',
      nodeId: 'local',
      cwd: '/root',
      system: 'Be concise.',
    }

    installFetchMock((url) => {
      if (url.pathname === '/api/profiles/coder') {
        return jsonResponse(coderProfile)
      }
      if (url.pathname === '/api/nodes/local/dirs') {
        const reqPath = url.searchParams.get('path') ?? '/root'
        const found = listings[reqPath]
        if (!found) {
          return jsonResponse({ error: { code: 'not_found', message: `missing: ${reqPath}` } }, 404)
        }
        return jsonResponse(found)
      }
      return jsonResponse({ error: { code: 'not_found', message: url.pathname } }, 404)
    })

    const store = makeTestStore({
      profiles: [coderProfile],
      nodes: [
        { id: 'local', kind: 'local', online: true },
        { id: 'gpu-off', kind: 'byom', online: false },
      ],
    })
    let drawerClosed = false
    const mounted = await mountDomRoot(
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
    mounts.push(mounted)

    await flushMicrotasks()
    const cwdInput = mounted.host.querySelector<HTMLInputElement>('#profile-form-cwd')!
    assert.ok(cwdInput !== null)
    assert.equal(cwdInput.value, '/root')

    const browseBtn = mounted.host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.ok(browseBtn !== null)
    assert.equal(browseBtn.disabled, false)

    // Open picker modal
    await act(async () => {
      browseBtn.click()
    })
    await waitForCondition(() => mounted.host.querySelector('.dir-picker-modal') !== null)
    await waitForCondition(() =>
      (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '').includes('/root'),
    )

    // Filter box hides .helmx initially, shows 'code' and 'docs'
    assert.doesNotMatch(mounted.host.querySelector('.dir-picker-body')?.textContent ?? '', /\.helmx/)
    assert.match(mounted.host.querySelector('.dir-picker-body')?.textContent ?? '', /code/)

    // Toggle hidden directories reveals .helmx
    const hiddenBtn = mounted.host.querySelector<HTMLButtonElement>('button.dir-picker-hidden-toggle')!
    await act(async () => {
      hiddenBtn.click()
    })
    assert.match(mounted.host.querySelector('.dir-picker-body')?.textContent ?? '', /\.helmx/)

    // Type filter query -> Escape clears filter first without closing modal or drawer
    const filterInput = mounted.host.querySelector<HTMLInputElement>('.dir-picker-search input')!
    await act(async () => {
      typeIntoControl(filterInput, 'helm')
    })
    assert.equal(filterInput.value, 'helm')

    await act(async () => {
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(filterInput.value, '')
    assert.ok(mounted.host.querySelector('.dir-picker-modal') !== null, 'first Escape only clears filter')
    assert.equal(drawerClosed, false)

    // Click into 'code' directory
    const codeTrigger = [...mounted.host.querySelectorAll<HTMLButtonElement>('.helmx-list-row-trigger')]
      .find((btn) => btn.textContent?.includes('code'))!
    assert.ok(codeTrigger !== null)
    await act(async () => {
      codeTrigger.click()
    })
    await waitForCondition(() =>
      (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root/code',
    )
    assert.match(mounted.host.querySelector('.dir-picker-body')?.textContent ?? '', /Symlink/)

    // Confirm via primary footer button -> updates #profile-form-cwd and closes picker
    const confirmBtn = mounted.host.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!
    await act(async () => {
      confirmBtn.click()
    })
    await waitForCondition(() => mounted.host.querySelector('.dir-picker-modal') === null)
    assert.equal(cwdInput.value, '/root/code')
    assert.equal(drawerClosed, false)

    // Re-open picker and test quick-pick "Use" action on a row
    await act(async () => {
      browseBtn.click()
    })
    await waitForCondition(() =>
      (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root/code',
    )
    const helmRow = [...mounted.host.querySelectorAll<HTMLElement>('.helmx-list-row')]
      .find((row) => row.textContent?.includes('helm'))!
    const useRowBtn = helmRow.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!
    await act(async () => {
      useRowBtn.click()
    })
    await waitForCondition(() => mounted.host.querySelector('.dir-picker-modal') === null)
    assert.equal(cwdInput.value, '/root/code/helm')
    assert.equal(drawerClosed, false)
  })

  test('DirectoryPickerModal probes parent on missing initialPath and renders fallback notice', { timeout: 60_000 }, async () => {
    installFetchMock((url) => {
      if (url.pathname === '/api/nodes/local/dirs') {
        const reqPath = url.searchParams.get('path')
        if (reqPath === '/root/missing/nested') {
          return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404)
        }
        if (reqPath === '/root/missing') {
          return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404)
        }
        return jsonResponse({
          nodeId: 'local',
          platform: 'posix',
          path: '/root',
          parent: '/',
          home: '/root',
          entries: [{ name: 'work', path: '/root/work' }],
          truncated: false,
        } satisfies NodeDirectoryListing)
      }
      return jsonResponse({}, 404)
    })

    const mounted = await mountDomRoot(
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
    mounts.push(mounted)

    await waitForCondition(() =>
      (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root',
    )
    assert.match(
      mounted.host.querySelector('.callout-warn')?.textContent ?? '',
      /\/root\/missing\/nested.*\/root/,
    )
  })

  test('offline remote node disables browse buttons while keeping cwd input editable', { timeout: 60_000 }, async () => {
    const offlineProfile: Profile = {
      id: 'remote-coder',
      name: 'Remote Coder',
      nodeId: 'gpu-off',
      cwd: '/srv/app',
    }

    installFetchMock((url) => {
      if (url.pathname === '/api/profiles/remote-coder') return jsonResponse(offlineProfile)
      return jsonResponse({}, 404)
    })

    const store = makeTestStore({
      profiles: [offlineProfile],
      nodes: [
        { id: 'local', kind: 'local', online: true },
        { id: 'gpu-off', kind: 'byom', online: false },
      ],
    })
    const mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(ProfileDetailDrawer, {
          profile: offlineProfile,
          isNew: false,
          open: true,
          inline: true,
          onClose: () => {},
        }),
      ),
    )
    mounts.push(mounted)

    await flushMicrotasks()
    const cwdInput = mounted.host.querySelector<HTMLInputElement>('#profile-form-cwd')!
    const browseBtn = mounted.host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.equal(browseBtn.disabled, true)
    assert.equal(cwdInput.disabled, false)
    act(() => {
      typeIntoControl(cwdInput, '/srv/manual-path')
    })
    assert.equal(cwdInput.value, '/srv/manual-path')
  })

  test('ComposerEnvFields keeps input.composer-env-cwd-input intact and supports browsing', { timeout: 60_000 }, async () => {
    installFetchMock((url) => {
      if (url.pathname === '/api/nodes/gpu-1/dirs') {
        return jsonResponse({
          nodeId: 'gpu-1',
          platform: 'posix',
          path: '/home/dev/project',
          parent: '/home/dev',
          home: '/home/dev',
          entries: [{ name: 'api', path: '/home/dev/project/api' }],
          truncated: false,
        } satisfies NodeDirectoryListing)
      }
      return jsonResponse({}, 404)
    })

    const store = makeTestStore({
      nodes: [
        { id: 'local', kind: 'local', online: true },
        { id: 'gpu-1', kind: 'byom', online: true },
      ],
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

    const mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Harness)),
    )
    mounts.push(mounted)

    const inputEl = mounted.host.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
    assert.ok(inputEl !== null, 'input.composer-env-cwd-input selector must stay intact')
    const browseBtn = mounted.host.querySelector<HTMLButtonElement>('button.composer-env-cwd-browse')!
    assert.ok(browseBtn !== null)
    assert.equal(browseBtn.disabled, false)

    await act(async () => {
      browseBtn.click()
    })
    await waitForCondition(() => document.querySelector('.dir-picker-modal') !== null)
    await waitForCondition(() =>
      (document.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/home/dev/project',
    )

    const confirmBtn = document.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!
    await act(async () => {
      confirmBtn.click()
    })
    await waitForCondition(() => document.querySelector('.dir-picker-modal') === null)
    assert.equal(currentCwd, '/home/dev/project')
    assert.equal(inputEl.value, '/home/dev/project')
  })

  test('DirectoryPickerModal renders 30+ entries, navigates via End+Enter and Up button while resetting scrollTop, and skips filter auto-focus on mobile', { timeout: 60_000 }, async () => {
    const entries = Array.from({ length: 30 }, (_, idx) => {
      const name = `dir-${String(idx + 1).padStart(2, '0')}`
      return { name, path: `/root/${name}` }
    })
    const listings: Record<string, NodeDirectoryListing> = {
      '/root': {
        nodeId: 'local',
        platform: 'posix',
        path: '/root',
        parent: '/',
        home: '/root',
        entries,
        truncated: false,
      },
      '/root/dir-30': {
        nodeId: 'local',
        platform: 'posix',
        path: '/root/dir-30',
        parent: '/root',
        home: '/root',
        entries: [{ name: 'nested', path: '/root/dir-30/nested' }],
        truncated: false,
      },
    }

    installFetchMock((url) => {
      if (url.pathname === '/api/nodes/local/dirs') {
        const reqPath = url.searchParams.get('path') ?? '/root'
        const found = listings[reqPath]
        if (found) return jsonResponse(found)
      }
      return jsonResponse({ error: { code: 'not_found', message: 'missing' } }, 404)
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

      const mounted = await mountDomRoot(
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
      mounts.push(mounted)

      await waitForCondition(() =>
        (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root',
      )

      const bodyEl = mounted.host.querySelector<HTMLElement>('.dir-picker-body')!
      const listEl = bodyEl.querySelector<HTMLElement>(':scope > .helmx-list')!
      assert.ok(listEl !== null)
      const rows = listEl.querySelectorAll('.helmx-list-row')
      assert.equal(rows.length, 30)

      const filterInput = mounted.host.querySelector<HTMLInputElement>('.dir-picker-search input')!
      const modalEl = mounted.host.querySelector<HTMLElement>('.dir-picker-modal')!
      assert.ok(document.activeElement !== filterInput, 'mobile open must not focus filter input')
      assert.ok(document.activeElement === modalEl, 'mobile open should focus dialog container')

      bodyEl.scrollTop = 240
      assert.equal(bodyEl.scrollTop, 240)

      const shellEl = mounted.host.querySelector<HTMLElement>('.dir-picker-shell')!
      await act(async () => {
        shellEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
      })
      await act(async () => {
        shellEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })

      await waitForCondition(() =>
        (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root/dir-30',
      )
      assert.equal(bodyEl.scrollTop, 0, 'entering child directory resets scrollTop')

      bodyEl.scrollTop = 180
      assert.equal(bodyEl.scrollTop, 180)
      const upBtn = mounted.host.querySelectorAll<HTMLButtonElement>('.dir-picker-nav button')[0]!
      await act(async () => {
        upBtn.click()
      })

      await waitForCondition(() =>
        (mounted.host.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root',
      )
      assert.equal(bodyEl.scrollTop, 0, 'navigating to parent directory resets scrollTop')
      assert.equal(mounted.host.querySelectorAll('.dir-picker-body > .helmx-list .helmx-list-row').length, 30)
    } finally {
      window.matchMedia = originalMatchMedia
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true, writable: true })
    }
  })
})
