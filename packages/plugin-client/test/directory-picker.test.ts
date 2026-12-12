import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  PLUGIN_CLIENT_SHARED_EXPORTS,
  type HostNodesSlice,
  type NodeDirectoryListing,
  type NodeInfo,
} from '@helmx/protocol'
import { Field } from '@helmx/ui'
import * as SDK from '../src/index.js'
import {
  DirectoryInput,
  DirectoryPickerModal,
  PluginClientHostContext,
  ancestorPathsOf,
  filterDirectoryEntries,
  findMatchingFileEntry,
  isFileDirectoryEntry,
  isMissingDirectoryError,
  isNotDirectoryError,
  resolveBrowseNodeTarget,
  resolveBrowseNodeTooltip,
  resolveDirectoryPickerCopy,
  splitPathBreadcrumbs,
} from '../src/index.js'
import { resolveInitialDirectoryProbe } from '../src/ui/directory-picker-model.js'
import {
  actClick,
  actKey,
  actRender,
  actType,
  flushMacrotask,
  makeStubHostPort,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

test('directory picker symbols are locked in PLUGIN_CLIENT_SHARED_EXPORTS and really exported', () => {
  const exported = [
    'DirectoryPickerModal',
    'DirectoryInput',
    'resolveBrowseNodeTarget',
    'resolveDirectoryPickerCopy',
  ] as const
  for (const name of exported) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name))
    assert.equal(typeof (SDK as Record<string, unknown>)[name], 'function')
  }
})

test('directory-picker-model: breadcrumbs, ancestors, hidden filtering, errors, and 5-state node resolution', () => {
  assert.deepEqual(splitPathBreadcrumbs('/', 'posix'), [{ label: '/', path: '/' }])
  assert.deepEqual(splitPathBreadcrumbs('/root/code/helm/', 'posix'), [
    { label: '/', path: '/' },
    { label: 'root', path: '/root' },
    { label: 'code', path: '/root/code' },
    { label: 'helm', path: '/root/code/helm' },
  ])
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
  assert.deepEqual(ancestorPathsOf('/a/b/c/d/e', 'posix', 4), ['/a/b/c/d', '/a/b/c', '/a/b', '/a'])
  assert.deepEqual(ancestorPathsOf('C:\\Users\\alice\\repo', 'win32', 4), ['C:\\Users\\alice', 'C:\\Users', 'C:\\'])
  assert.deepEqual(ancestorPathsOf('relative/path'), [])

  const filtered = filterDirectoryEntries(
    [{ name: 'alpha', path: '/w/alpha' }, { name: '.git', path: '/w/.git' }, { name: '.helmx', path: '/w/.helmx' }],
    { query: '', showHidden: false },
  )
  assert.equal(filtered.hiddenCount, 2)
  assert.deepEqual(filtered.visible.map((x) => x.name), ['alpha'])
  assert.deepEqual(
    filterDirectoryEntries(
      [
        { name: 'alpha', path: '/w/alpha' },
        { name: '.helmx', path: '/w/.helmx' },
      ],
      { query: '.he', showHidden: false },
    ).visible.map((x) => x.name),
    ['.helmx'],
  )

  assert.equal(isMissingDirectoryError({ code: 'not_found' }), true)
  assert.equal(isMissingDirectoryError({ code: 'not_directory' }), true)
  assert.equal(isMissingDirectoryError(Object.assign(new Error('missing'), { code: 'not_found' })), true)
  assert.equal(isMissingDirectoryError({ code: 'node_offline' }), false)
  assert.equal(isMissingDirectoryError(null), false)
  assert.equal(isMissingDirectoryError('not_found'), false)

  const nodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
    { id: 'gpu-off', kind: 'byom', online: false },
  ]
  const enCopy = resolveDirectoryPickerCopy('en')
  const zhCopy = resolveDirectoryPickerCopy('zh-CN')
  assert.equal(enCopy.browse, 'Browse')
  assert.equal(zhCopy.browse, '浏览')

  const unavail = resolveBrowseNodeTarget('', nodes, { hasListDirs: false })
  assert.ok(unavail.status === 'unavailable' && unavail.isUnavailable && !unavail.canBrowse)
  assert.equal(resolveBrowseNodeTooltip(unavail, enCopy), enCopy.nodeUnavailableTooltip)

  const loading = resolveBrowseNodeTarget('gpu-1', undefined, { hasListDirs: true })
  assert.ok(loading.status === 'loading' && loading.isLoading && !loading.isUnknown && !loading.canBrowse)
  assert.match(resolveBrowseNodeTooltip(loading, enCopy), /Loading target node gpu-1/)

  const offline = resolveBrowseNodeTarget('gpu-off', nodes)
  assert.ok(offline.status === 'offline' && offline.isOffline && !offline.canBrowse)

  const unknown = resolveBrowseNodeTarget('ghost', nodes)
  assert.ok(unknown.status === 'unknown' && unknown.isUnknown && !unknown.canBrowse)

  const ready = resolveBrowseNodeTarget('gpu-1', nodes)
  assert.ok(ready.status === 'ready' && ready.canBrowse)
  assert.equal(resolveBrowseNodeTooltip(ready, zhCopy, '挑选目录'), '挑选目录')
})

test('DirectoryPickerModal: SSR safe, listNodeDirs, absent error, no nested form & copy refetch', async () => {
  const ssrHtml = renderToString(
    e(DirectoryInput, { nodeId: 'local', value: '/srv/app', locale: 'zh-CN', onChange: () => {} }),
  )
  assert.match(ssrHtml, /value="\/srv\/app"/)
  assert.match(ssrHtml, /浏览/)

  await withMountedRoot(
    e(DirectoryPickerModal, {
      open: true,
      inline: true,
      nodeId: 'local',
      locale: 'en',
      onClose: () => {},
      onSelect: () => {},
    }),
    ({ host }) => {
      assert.match(host.textContent ?? '', /Directory browsing is unavailable in this host/)
      assert.equal([...host.querySelectorAll('button')].map((b) => b.textContent?.trim()).includes('Retry'), false)
    },
  )

  const calls: Array<{ nodeId: string; path?: string }> = []
  let outerSubmitted = false
  const stableNodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }]
  const port = makeStubHostPort({
    getNodes: () => stableNodes,
    listNodeDirs: async (nodeId: string, opts?: { path?: string }): Promise<NodeDirectoryListing> => {
      calls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}) })
      const cur = opts?.path ?? '/root'
      return {
        nodeId, platform: 'posix', path: cur, parent: '/', home: '/root',
        entries: [{ name: 'repo', path: `${cur === '/' ? '' : cur}/repo` }], truncated: false,
      }
    },
  })

  let rerenderTick!: () => void
  function FormHost() {
    const [tick, setTick] = React.useState(0)
    rerenderTick = () => setTick((n) => n + 1)
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(
        'form',
        { onSubmit: (ev: React.FormEvent) => { ev.preventDefault(); outerSubmitted = true } },
        e(DirectoryPickerModal, {
          open: true, inline: true, nodeId: 'local', initialPath: '/root',
          copy: { title: `Pick dir ${tick}` }, onClose: () => {}, onSelect: () => {},
        }),
      ),
    )
  }

  await withMountedRoot(e(FormHost), async ({ host }) => {
    await waitForCondition(
      () => calls.length === 1 && host.querySelector('.dir-picker-footer-path')?.textContent === '/root',
    )
    assert.equal(host.querySelectorAll('.dir-picker-modal form').length, 0)

    await actRender(() => rerenderTick())
    assert.equal(calls.length, 1)

    const pathInput = host.querySelector<HTMLInputElement>('.dir-picker-path-input')!
    assert.ok(pathInput !== null)
    await actType(pathInput, '/var/log')
    await actKey(pathInput, 'Enter')
    await waitForCondition(
      () => calls.length === 2 && host.querySelector('.dir-picker-footer-path')?.textContent === '/var/log',
    )
    assert.equal(outerSubmitted, false)
  })
})

test('DirectoryInput: isolates FieldContext across ModalDialog, size="sm", closes on reset/disabled', async () => {
  const nodeListeners = new Set<() => void>()
  let currentNodes: HostNodesSlice | undefined = [{ id: 'local', kind: 'local', online: true }]
  const port = makeStubHostPort({
    getNodes: () => currentNodes,
    subscribeNodes: (l: () => void) => {
      nodeListeners.add(l)
      return () => nodeListeners.delete(l)
    },
    listNodeDirs: async (nodeId: string, opts?: { path?: string }): Promise<NodeDirectoryListing> => ({
      nodeId, platform: 'posix', path: opts?.path ?? '/home/user', parent: '/home', home: '/home/user',
      entries: [{ name: 'project', path: '/home/user/project' }], truncated: false,
    }),
  })

  let setProps!: (patch: Partial<{ nodeId: string; disabled: boolean; resetKey: string; size: 'sm' | 'md' }>) => void
  function TestHarness() {
    const [cwd, setCwd] = React.useState('/home/user')
    const [extra, setExtra] = React.useState<{
      nodeId: string
      disabled: boolean
      resetKey: string
      size: 'sm' | 'md'
    }>({
      nodeId: 'local', disabled: false, resetKey: 'item-1', size: 'sm',
    })
    setProps = (patch) => setExtra((prev) => ({ ...prev, ...patch }))
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(
        Field,
        { label: 'Workspace', htmlFor: 'my-cwd', error: 'Path required', required: true },
        e(DirectoryInput, { ...extra, value: cwd, inline: true, onChange: setCwd }),
      ),
    )
  }

  await withMountedRoot(e(TestHarness), async ({ host }) => {
    const outerInput = host.querySelector<HTMLInputElement>('input#my-cwd')!
    const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    assert.ok(outerInput && browseBtn)
    assert.equal(outerInput.classList.contains('input-sm'), true)
    assert.equal(browseBtn.classList.contains('btn-sm'), true)
    assert.equal(outerInput.getAttribute('aria-invalid'), 'true')
    assert.equal(outerInput.required, true)

    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') !== null)
    assert.equal(host.querySelectorAll('#my-cwd').length, 1)
    const pathInput = host.querySelector<HTMLInputElement>('.dir-picker-path-input')!
    const filterInput = host.querySelector<HTMLInputElement>('.dir-picker-search input')!
    assert.ok(pathInput.id !== 'my-cwd' && filterInput.id !== 'my-cwd')
    assert.ok(pathInput.getAttribute('aria-invalid') !== 'true' && filterInput.getAttribute('aria-invalid') !== 'true')
    assert.equal(pathInput.required, false)
    assert.equal(filterInput.required, false)

    await actRender(() => setProps({ resetKey: 'item-2' }))
    assert.ok(host.querySelector('.dir-picker-modal') === null)

    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') !== null)
    await actRender(() => setProps({ disabled: true }))
    assert.ok(host.querySelector('.dir-picker-modal') === null)

    currentNodes = undefined
    await actRender(() => {
      setProps({ disabled: false, nodeId: 'gpu-1' })
      for (const l of nodeListeners) l()
    })
    assert.equal(browseBtn.disabled, true)
    assert.match(browseBtn.title, /Loading target node gpu-1/)
  })
})

test('directory-picker-model (file helpers): isFileDirectoryEntry, isNotDirectoryError, findMatchingFileEntry', () => {
  assert.equal(isFileDirectoryEntry({} as Pick<NodeDirectoryListing['entries'][number], 'kind'>), false)
  assert.equal(isFileDirectoryEntry({ kind: 'directory' }), false)
  assert.equal(isFileDirectoryEntry({ kind: 'file' }), true)

  assert.equal(isNotDirectoryError(Object.assign(new Error('not dir'), { code: 'not_directory' })), true)
  assert.equal(isNotDirectoryError(Object.assign(new Error('missing'), { code: 'not_found' })), false)
  assert.equal(isNotDirectoryError({ code: 'not_directory' }), true)
  assert.equal(isNotDirectoryError(null), false)

  const posixEntries = [
    { name: 'src', path: '/srv/src', kind: 'directory' as const },
    { name: 'App.json', path: '/srv/App.json', kind: 'file' as const },
    { name: '.env', path: '/srv/.env', kind: 'file' as const },
  ]
  assert.equal(findMatchingFileEntry(posixEntries, '/srv/App.json', 'posix')?.path, '/srv/App.json')
  assert.equal(findMatchingFileEntry(posixEntries, '/srv/app.json', 'posix'), undefined)
  assert.equal(findMatchingFileEntry(posixEntries, '/srv/src', 'posix'), undefined)
  assert.equal(findMatchingFileEntry(posixEntries, '/srv/.env/')?.name, '.env')

  const winEntries = [
    { name: 'Repo', path: 'C:\\Work\\Repo', kind: 'directory' as const },
    { name: 'Config.YAML', path: 'C:\\Work\\Config.YAML', kind: 'file' as const },
  ]
  assert.equal(findMatchingFileEntry(winEntries, 'c:\\work\\config.yaml', 'win32')?.path, 'C:\\Work\\Config.YAML')
  assert.equal(findMatchingFileEntry(winEntries, 'c:\\work\\repo', 'win32'), undefined)
})

test('DirectoryPickerModal (mode="file"): parent fallback, folder nav, file select, Cmd+Enter, jump', async () => {
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const listings: Record<string, NodeDirectoryListing> = {
    '/srv/work': {
      nodeId: 'local', platform: 'posix', home: '/srv', path: '/srv/work', parent: '/srv', truncated: false,
      entries: [
        { name: 'nested', path: '/srv/work/nested', kind: 'directory' },
        { name: 'config.json', path: '/srv/work/config.json', kind: 'file' },
        { name: 'other.txt', path: '/srv/work/other.txt', kind: 'file' },
        { name: '.env', path: '/srv/work/.env', kind: 'file' },
      ],
    },
    '/srv/work/nested': {
      nodeId: 'local', platform: 'posix', home: '/srv', path: '/srv/work/nested', parent: '/srv/work', truncated: false,
      entries: [{ name: 'deep.yaml', path: '/srv/work/nested/deep.yaml', kind: 'file' }],
    },
  }
  const stableNodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }]
  const port = makeStubHostPort({
    getNodes: () => stableNodes,
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      const p = opts?.path ?? '/srv/work'
      if (p === '/srv/work/.env' || p === '/srv/work/other.txt') {
        throw Object.assign(new Error('not directory'), { code: 'not_directory', status: 400 })
      }
      const hit = listings[p]
      if (!hit) throw Object.assign(new Error('not found'), { code: 'not_found', status: 404 })
      return hit
    },
  })
  const selected: string[] = []

  await withMountedRoot(
    e(
      PluginClientHostContext.Provider,
      { value: port },
      e(DirectoryPickerModal, {
        open: true, inline: true, mode: 'file', nodeId: 'local', initialPath: '/srv/work/.env',
        onSelect: (p) => selected.push(p), onClose: () => {},
      }),
    ),
    async ({ host }) => {
      await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('.env') === true)
      assert.deepEqual(listCalls[0], { nodeId: 'local', path: '/srv/work/.env', includeFiles: true })
      assert.deepEqual(listCalls[1], { nodeId: 'local', path: '/srv/work', includeFiles: true })
      assert.ok(host.querySelector('.callout-warn') === null)
      assert.equal(host.querySelector('.dir-picker-footer-path')?.textContent, '/srv/work/.env')
      assert.equal(
        host.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')?.disabled,
        false,
      )

      const rowOf = (name: string) =>
        [...host.querySelectorAll('.helmx-list-row')].find((r) => r.textContent?.includes(name))!
      const nestedRow = rowOf('nested')
      const configRow = rowOf('config.json')
      assert.ok(nestedRow.querySelector('.helmx-list-row-actions button') === null)
      assert.ok(configRow.querySelector('.helmx-list-row-actions button') !== null)

      await actClick(configRow.querySelector('.helmx-list-row-trigger'))
      assert.equal(host.querySelector('.dir-picker-footer-path')?.textContent, '/srv/work/config.json')
      assert.equal(selected.length, 0)

      await actKey(host.querySelector<HTMLInputElement>('.dir-picker-search input')!, 'Enter', { metaKey: true })
      assert.deepEqual(selected, ['/srv/work/config.json'])

      await actClick(nestedRow.querySelector('.helmx-list-row-trigger'))
      await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('deep.yaml') === true)
      assert.equal(host.querySelector('.dir-picker-footer-path')?.textContent, '--')
      assert.equal(
        host.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')?.disabled,
        true,
      )

      await actType(host.querySelector<HTMLInputElement>('.dir-picker-path-input')!, '/srv/work/other.txt')
      await actClick(host.querySelector('.dir-picker-path-form button'))
      await waitForCondition(() => host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work/other.txt')
      assert.ok(host.querySelector('.callout-warn') === null)
      await actClick(rowOf('other.txt').querySelector('.helmx-list-row-actions button'))
      assert.deepEqual(selected, ['/srv/work/config.json', '/srv/work/other.txt'])

      const html = renderToString(
        e(
          PluginClientHostContext.Provider,
          { value: port },
          e(DirectoryInput, { mode: 'file', value: '/srv/work/config.json', onChange: () => {} }),
        ),
      )
      assert.match(html, /Browse file/)
    },
  )
})

test('resolveInitialDirectoryProbe walks up at most 4 missing parents and falls back to node home', async () => {
  const visited: Array<string | undefined> = []
  const result = await resolveInitialDirectoryProbe('/a/b/c/d/e/f', {
    isFileMode: false,
    list: async (path) => {
      visited.push(path)
      if (path === undefined) {
        return { nodeId: 'local', path: '/home/dev', parent: '/home', entries: [], truncated: false }
      }
      throw Object.assign(new Error('missing'), { code: 'not_found', status: 404 })
    },
  })
  assert.equal(result.listing.path, '/home/dev')
  assert.equal(result.fellBackFrom, '/a/b/c/d/e/f')
  assert.equal(visited.length, 6)
  assert.equal(visited.at(-1), undefined)
})

test('DirectoryPickerModal supports Backspace/ArrowLeft up nav, ignores modifiers, restores focus', async () => {
  const dirs: Record<string, NodeDirectoryListing> = {
    '/srv/work/sub': {
      nodeId: 'local', platform: 'posix', path: '/srv/work/sub', parent: '/srv/work', home: '/srv', truncated: false,
      entries: [
        { name: 'alpha', path: '/srv/work/sub/alpha', kind: 'directory' },
        { name: 'beta', path: '/srv/work/sub/beta', kind: 'directory' },
      ],
    },
    '/srv/work': {
      nodeId: 'local', platform: 'posix', path: '/srv/work', parent: '/srv', home: '/srv', truncated: false,
      entries: [{ name: 'sub', path: '/srv/work/sub', kind: 'directory' }],
    },
    '/srv': {
      nodeId: 'local', platform: 'posix', path: '/srv', parent: '/', home: '/srv', truncated: false,
      entries: [{ name: 'work', path: '/srv/work', kind: 'directory' }],
    },
  }
  const visited: Array<string | undefined> = []
  const port = makeStubHostPort({
    listNodeDirs: async (_nodeId: string, opts?: { path?: string }) => {
      visited.push(opts?.path)
      return dirs[opts?.path ?? '/srv/work/sub'] ?? dirs['/srv/work/sub']!
    },
  })

  function Harness() {
    const [val, setVal] = React.useState('/srv/work/sub')
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(DirectoryInput, { inline: true, value: val, onChange: setVal, ariaLabel: 'Working directory' }),
    )
  }

  await withMountedRoot(e(Harness), async ({ host }) => {
    const pathField = host.querySelector<HTMLInputElement>('input.cwd-picker-input')!
    const browseBtn = host.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    browseBtn.focus()
    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('alpha') === true)

    const filterInput = host.querySelector<HTMLInputElement>('.dir-picker-search input')!
    await actRender(() => {
      filterInput.focus()
      filterInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true }),
      )
      filterInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }),
      )
      filterInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }),
      )
    })
    assert.ok(host.querySelector('.helmx-list-row.is-selected') === null)
    assert.equal(visited.length, 1)

    await actType(filterInput, 'al')
    await actKey(filterInput, 'Backspace')
    await actKey(filterInput, 'ArrowLeft')
    assert.equal(visited.length, 1)

    await actType(filterInput, '')
    await actKey(filterInput, 'Backspace')
    await waitForCondition(
      () => visited.includes('/srv/work') && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work',
    )

    await actKey(filterInput, 'ArrowLeft')
    await waitForCondition(
      () => visited.includes('/srv') && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv',
    )

    await actClick(host.querySelector('.dir-picker-footer-actions button.btn-primary'))
    assert.equal(pathField.value, '/srv')
    assert.ok(document.activeElement === pathField)

    await flushMacrotask(20)
    assert.ok(document.activeElement === pathField)
  })
})
