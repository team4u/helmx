import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, type HostNodesSlice, type NodeDirectoryListing, type NodeInfo } from '@helmx/protocol'
import { createReactivePort, deferred } from '@helmx/test-kit'
import { Field } from '@helmx/ui'
import * as SDK from '../src/index.js'
import {
  DirectoryInput, DirectoryPickerModal, ancestorPathsOf, filterDirectoryEntries, findMatchingFileEntry,
  isFileDirectoryEntry, isMissingDirectoryError, isNotDirectoryError, resolveBrowseNodeTarget,
  resolveBrowseNodeTooltip, resolveDirectoryPickerCopy, splitPathBreadcrumbs,
} from '../src/index.js'
import { resolveInitialDirectoryProbe } from '../src/ui/directory-picker-model.js'
import {
  actClick, actKey, actRender, actType, e, flushMacrotask, makeDirListing, makeStubHostPort,
  mockMatchMedia, mustQuery, resetHappyDom, waitForCondition, withHost, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())
const LOCAL_ONLY: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }]

test('directory-picker exports & model: breadcrumbs, ancestors, hidden filter, errors, file helpers, 5-state node, probe', async () => {
  for (const name of ['DirectoryPickerModal', 'DirectoryInput', 'resolveBrowseNodeTarget', 'resolveDirectoryPickerCopy'] as const) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name) && typeof (SDK as Record<string, unknown>)[name] === 'function')
  }
  assert.deepEqual(splitPathBreadcrumbs('/', 'posix'), [{ label: '/', path: '/' }])
  assert.deepEqual(splitPathBreadcrumbs('/root/code/helm/', 'posix'), [
    { label: '/', path: '/' }, { label: 'root', path: '/root' }, { label: 'code', path: '/root/code' }, { label: 'helm', path: '/root/code/helm' },
  ])
  assert.deepEqual(splitPathBreadcrumbs('c:\\Users\\alice\\work', 'win32'), [
    { label: 'C:\\', path: 'C:\\' }, { label: 'Users', path: 'C:\\Users' }, { label: 'alice', path: 'C:\\Users\\alice' }, { label: 'work', path: 'C:\\Users\\alice\\work' },
  ])
  assert.deepEqual(splitPathBreadcrumbs('\\\\srv\\share\\projects\\app', 'win32'), [
    { label: '\\\\srv\\share', path: '\\\\srv\\share\\' }, { label: 'projects', path: '\\\\srv\\share\\projects' }, { label: 'app', path: '\\\\srv\\share\\projects\\app' },
  ])
  assert.deepEqual(ancestorPathsOf('/a/b/c/d/e', 'posix', 4), ['/a/b/c/d', '/a/b/c', '/a/b', '/a'])
  assert.deepEqual(ancestorPathsOf('C:\\Users\\alice\\repo', 'win32', 4), ['C:\\Users\\alice', 'C:\\Users', 'C:\\'])
  assert.deepEqual(ancestorPathsOf('relative/path'), [])

  const f = filterDirectoryEntries([{ name: 'alpha', path: '/w/alpha' }, { name: '.git', path: '/w/.git' }, { name: '.helmx', path: '/w/.helmx' }], { query: '', showHidden: false })
  assert.deepEqual([f.hiddenCount, f.visible.map((x) => x.name)], [2, ['alpha']])
  assert.deepEqual(filterDirectoryEntries([{ name: 'alpha', path: '/w/alpha' }, { name: '.helmx', path: '/w/.helmx' }], { query: '.he', showHidden: false }).visible.map((x) => x.name), ['.helmx'])

  for (const [val, exp] of [
    [{ code: 'not_found' }, true], [{ code: 'not_directory' }, true], [Object.assign(new Error('missing'), { code: 'not_found' }), true],
    [{ code: 'node_offline' }, false], [null, false], ['not_found', false],
  ] as const) assert.equal(isMissingDirectoryError(val), exp)

  const nodes: NodeInfo[] = [...LOCAL_ONLY, { id: 'gpu-1', kind: 'byom', online: true }, { id: 'gpu-off', kind: 'byom', online: false }]
  const [enCopy, zhCopy] = [resolveDirectoryPickerCopy('en'), resolveDirectoryPickerCopy('zh-CN')]
  assert.deepEqual([enCopy.browse, zhCopy.browse], ['Browse', '浏览'])
  const unavail = resolveBrowseNodeTarget('', nodes, { hasListDirs: false })
  assert.ok(unavail.status === 'unavailable' && unavail.isUnavailable && !unavail.canBrowse && resolveBrowseNodeTooltip(unavail, enCopy) === enCopy.nodeUnavailableTooltip)
  const loading = resolveBrowseNodeTarget('gpu-1', undefined, { hasListDirs: true })
  assert.ok(loading.status === 'loading' && loading.isLoading && !loading.isUnknown && !loading.canBrowse && /Loading target node gpu-1/.test(resolveBrowseNodeTooltip(loading, enCopy)))
  const offline = resolveBrowseNodeTarget('gpu-off', nodes)
  assert.ok(offline.status === 'offline' && offline.isOffline && !offline.canBrowse)
  const unknown = resolveBrowseNodeTarget('ghost', nodes)
  assert.ok(unknown.status === 'unknown' && unknown.isUnknown && !unknown.canBrowse)
  const ready = resolveBrowseNodeTarget('gpu-1', nodes)
  assert.ok(ready.status === 'ready' && ready.canBrowse && resolveBrowseNodeTooltip(ready, zhCopy, '挑选目录') === '挑选目录')

  assert.deepEqual([{}, { kind: 'directory' }, { kind: 'file' }].map((x) => isFileDirectoryEntry(x as Pick<NodeDirectoryListing['entries'][number], 'kind'>)), [false, false, true])
  for (const [val, exp] of [
    [Object.assign(new Error('not dir'), { code: 'not_directory' }), true], [Object.assign(new Error('missing'), { code: 'not_found' }), false],
    [{ code: 'not_directory' }, true], [null, false],
  ] as const) assert.equal(isNotDirectoryError(val), exp)

  const posixEntries = [{ name: 'src', path: '/srv/src', kind: 'directory' as const }, { name: 'App.json', path: '/srv/App.json', kind: 'file' as const }, { name: '.env', path: '/srv/.env', kind: 'file' as const }]
  assert.deepEqual([
    findMatchingFileEntry(posixEntries, '/srv/App.json', 'posix')?.path, findMatchingFileEntry(posixEntries, '/srv/app.json', 'posix'),
    findMatchingFileEntry(posixEntries, '/srv/src', 'posix'), findMatchingFileEntry(posixEntries, '/srv/.env/')?.name,
  ], ['/srv/App.json', undefined, undefined, '.env'])
  const winEntries = [{ name: 'Repo', path: 'C:\\Work\\Repo', kind: 'directory' as const }, { name: 'Config.YAML', path: 'C:\\Work\\Config.YAML', kind: 'file' as const }]
  assert.deepEqual([findMatchingFileEntry(winEntries, 'c:\\work\\config.yaml', 'win32')?.path, findMatchingFileEntry(winEntries, 'c:\\work\\repo', 'win32')], ['C:\\Work\\Config.YAML', undefined])

  const visited: Array<string | undefined> = []
  const probe = await resolveInitialDirectoryProbe('/a/b/c/d/e/f', {
    isFileMode: false,
    list: async (path) => {
      visited.push(path)
      if (path === undefined) return makeDirListing('/home/dev', [], { parent: '/home' })
      throw Object.assign(new Error('missing'), { code: 'not_found', status: 404 })
    },
  })
  assert.deepEqual([probe.listing.path, probe.fellBackFrom, visited.length, visited.at(-1)], ['/home/dev', '/a/b/c/d/e/f', 6, undefined])
})

test('DirectoryPickerModal: SSR safe, listNodeDirs, absent error, no nested form & copy refetch', async () => {
  const ssrHtml = renderToString(e(DirectoryInput, { nodeId: 'local', value: '/srv/app', locale: 'zh-CN', onChange: () => {} }))
  assert.ok(/value="\/srv\/app"/.test(ssrHtml) && /浏览/.test(ssrHtml))

  await withMountedRoot(e(DirectoryPickerModal, { open: true, inline: true, nodeId: 'local', locale: 'en', onClose: () => {}, onSelect: () => {} }), ({ host }) => {
    assert.match(host.textContent ?? '', /Directory browsing is unavailable in this host/)
    assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Retry'), false)
  })

  const calls: Array<{ nodeId: string; path?: string }> = []
  let outerSubmitted = false, rerenderTick!: () => void
  const port = makeStubHostPort({
    getNodes: () => LOCAL_ONLY,
    listNodeDirs: async (nodeId: string, opts?: { path?: string }) => {
      calls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}) })
      const cur = opts?.path ?? '/root'
      return makeDirListing(cur, [{ name: 'repo', path: `${cur === '/' ? '' : cur}/repo` }], { nodeId, parent: '/', home: '/root' })
    },
  })
  function FormHost() {
    const [tick, setTick] = React.useState(0)
    rerenderTick = () => setTick((n) => n + 1)
    return withHost(port, e('form', { onSubmit: (ev: React.FormEvent) => { ev.preventDefault(); outerSubmitted = true } },
      e(DirectoryPickerModal, { open: true, inline: true, nodeId: 'local', initialPath: '/root', copy: { title: `Pick dir ${tick}` }, onClose: () => {}, onSelect: () => {} })))
  }
  await withMountedRoot(e(FormHost), async ({ host }) => {
    await waitForCondition(() => calls.length === 1 && host.querySelector('.dir-picker-footer-path')?.textContent === '/root')
    assert.equal(host.querySelectorAll('.dir-picker-modal form').length, 0)
    await actRender(() => rerenderTick())
    assert.equal(calls.length, 1)
    const pathInput = mustQuery<HTMLInputElement>(host, '.dir-picker-path-input')
    await actType(pathInput, '/var/log')
    await actKey(pathInput, 'Enter')
    await waitForCondition(() => calls.length === 2 && host.querySelector('.dir-picker-footer-path')?.textContent === '/var/log')
    assert.equal(outerSubmitted, false)
  })
})

test('DirectoryInput: isolates FieldContext across ModalDialog, size="sm", closes on reset/disabled', async () => {
  const nodesPort = createReactivePort<HostNodesSlice | undefined>(LOCAL_ONLY)
  const port = makeStubHostPort({
    getNodes: () => nodesPort.get(), subscribeNodes: (l: () => void) => nodesPort.subscribe(l),
    listNodeDirs: async (nodeId: string, opts?: { path?: string }) =>
      makeDirListing(opts?.path ?? '/home/user', [{ name: 'project', path: '/home/user/project' }], { nodeId, parent: '/home', home: '/home/user' }),
  })
  type Extra = { nodeId: string; disabled: boolean; resetKey: string; size: 'sm' | 'md' }
  let setProps!: (patch: Partial<Extra>) => void
  function TestHarness() {
    const [cwd, setCwd] = React.useState('/home/user')
    const [extra, setExtra] = React.useState<Extra>({ nodeId: 'local', disabled: false, resetKey: 'item-1', size: 'sm' })
    setProps = (patch) => setExtra((prev) => ({ ...prev, ...patch }))
    return withHost(port, e(Field, { label: 'Workspace', htmlFor: 'my-cwd', error: 'Path required', required: true },
      e(DirectoryInput, { ...extra, value: cwd, inline: true, onChange: setCwd })))
  }
  await withMountedRoot(e(TestHarness), async ({ host }) => {
    const outerInput = mustQuery<HTMLInputElement>(host, 'input#my-cwd')
    const browseBtn = mustQuery<HTMLButtonElement>(host, 'button.cwd-picker-trigger')
    assert.deepEqual([outerInput.classList.contains('input-sm'), browseBtn.classList.contains('btn-sm'), outerInput.getAttribute('aria-invalid'), outerInput.required], [true, true, 'true', true])

    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') !== null)
    assert.equal(host.querySelectorAll('#my-cwd').length, 1)
    const pathInput = mustQuery<HTMLInputElement>(host, '.dir-picker-path-input')
    const filterInput = mustQuery<HTMLInputElement>(host, '.dir-picker-search input')
    assert.ok(pathInput.id !== 'my-cwd' && filterInput.id !== 'my-cwd' && pathInput.getAttribute('aria-invalid') !== 'true' && filterInput.getAttribute('aria-invalid') !== 'true')
    assert.deepEqual([pathInput.required, filterInput.required], [false, false])

    await actRender(() => setProps({ resetKey: 'item-2' }))
    assert.ok(host.querySelector('.dir-picker-modal') === null)
    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-modal') !== null)
    await actRender(() => setProps({ disabled: true }))
    assert.ok(host.querySelector('.dir-picker-modal') === null)

    await actRender(() => { setProps({ disabled: false, nodeId: 'gpu-1' }); nodesPort.set(undefined) })
    assert.ok(browseBtn.disabled && /Loading target node gpu-1/.test(browseBtn.title))
  })
})

test('DirectoryPickerModal (mode="file"): parent fallback, folder nav, file select, Cmd+Enter, jump', async () => {
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const listings: Record<string, NodeDirectoryListing> = {
    '/srv/work': makeDirListing('/srv/work', [
      { name: 'nested', path: '/srv/work/nested', kind: 'directory' }, { name: 'config.json', path: '/srv/work/config.json', kind: 'file' },
      { name: 'other.txt', path: '/srv/work/other.txt', kind: 'file' }, { name: '.env', path: '/srv/work/.env', kind: 'file' },
    ]),
    '/srv/work/nested': makeDirListing('/srv/work/nested', [{ name: 'deep.yaml', path: '/srv/work/nested/deep.yaml', kind: 'file' }], { parent: '/srv/work' }),
  }
  const port = makeStubHostPort({
    getNodes: () => LOCAL_ONLY,
    listNodeDirs: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      const p = opts?.path ?? '/srv/work'
      if (p === '/srv/work/.env' || p === '/srv/work/other.txt') throw Object.assign(new Error('not directory'), { code: 'not_directory', status: 400 })
      const hit = listings[p]
      if (!hit) throw Object.assign(new Error('not found'), { code: 'not_found', status: 404 })
      return hit
    },
  })
  const selected: string[] = []
  await withMountedRoot(
    withHost(port, e(DirectoryPickerModal, { open: true, inline: true, mode: 'file', nodeId: 'local', initialPath: '/srv/work/.env', onSelect: (p) => selected.push(p), onClose: () => {} })),
    async ({ host }) => {
      await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('.env') === true)
      assert.deepEqual(listCalls.slice(0, 2), [{ nodeId: 'local', path: '/srv/work/.env', includeFiles: true }, { nodeId: 'local', path: '/srv/work', includeFiles: true }])
      assert.ok(host.querySelector('.callout-warn') === null && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work/.env')
      assert.equal(mustQuery<HTMLButtonElement>(host, '.dir-picker-footer-actions button.btn-primary').disabled, false)

      const rowOf = (name: string) => [...host.querySelectorAll('.helmx-list-row')].find((r) => r.textContent?.includes(name))!
      const [nestedRow, configRow] = [rowOf('nested'), rowOf('config.json')]
      assert.ok(nestedRow.querySelector('.helmx-list-row-actions button') === null && configRow.querySelector('.helmx-list-row-actions button') !== null)

      await actClick(configRow.querySelector('.helmx-list-row-trigger'))
      assert.ok(host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work/config.json' && selected.length === 0)
      await actKey(mustQuery<HTMLInputElement>(host, '.dir-picker-search input'), 'Enter', { metaKey: true })
      assert.deepEqual(selected, ['/srv/work/config.json'])

      await actClick(nestedRow.querySelector('.helmx-list-row-trigger'))
      await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('deep.yaml') === true)
      assert.ok(host.querySelector('.dir-picker-footer-path')?.textContent === '--' && mustQuery<HTMLButtonElement>(host, '.dir-picker-footer-actions button.btn-primary').disabled)

      await actType(mustQuery<HTMLInputElement>(host, '.dir-picker-path-input'), '/srv/work/other.txt')
      await actClick(host.querySelector('.dir-picker-path-form button'))
      await waitForCondition(() => host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work/other.txt')
      assert.ok(host.querySelector('.callout-warn') === null)
      await actClick(rowOf('other.txt').querySelector('.helmx-list-row-actions button'))
      assert.deepEqual(selected, ['/srv/work/config.json', '/srv/work/other.txt'])
      assert.match(renderToString(withHost(port, e(DirectoryInput, { mode: 'file', value: '/srv/work/config.json', onChange: () => {} }))), /Browse file/)
    },
  )
})

test('DirectoryPickerModal supports Backspace/ArrowLeft up nav, ignores modifiers, restores focus', async () => {
  const dirs: Record<string, NodeDirectoryListing> = {
    '/srv/work/sub': makeDirListing('/srv/work/sub', [{ name: 'alpha', path: '/srv/work/sub/alpha', kind: 'directory' }, { name: 'beta', path: '/srv/work/sub/beta', kind: 'directory' }], { parent: '/srv/work' }),
    '/srv/work': makeDirListing('/srv/work', [{ name: 'sub', path: '/srv/work/sub', kind: 'directory' }]),
    '/srv': makeDirListing('/srv', [{ name: 'work', path: '/srv/work', kind: 'directory' }], { parent: '/' }),
  }
  const visited: Array<string | undefined> = []
  const port = makeStubHostPort({
    listNodeDirs: async (_nodeId: string, opts?: { path?: string }) => { visited.push(opts?.path); return dirs[opts?.path ?? '/srv/work/sub'] ?? dirs['/srv/work/sub']! },
  })
  function Harness() {
    const [val, setVal] = React.useState('/srv/work/sub')
    return withHost(port, e(DirectoryInput, { inline: true, value: val, onChange: setVal, ariaLabel: 'Working directory' }))
  }
  await withMountedRoot(e(Harness), async ({ host }) => {
    const pathField = mustQuery<HTMLInputElement>(host, 'input.cwd-picker-input')
    const browseBtn = mustQuery<HTMLButtonElement>(host, 'button.cwd-picker-trigger')
    browseBtn.focus()
    await actClick(browseBtn)
    await waitForCondition(() => host.querySelector('.dir-picker-body')?.textContent?.includes('alpha') === true)

    const filterInput = mustQuery<HTMLInputElement>(host, '.dir-picker-search input')
    await actRender(() => {
      filterInput.focus()
      for (const init of [{ key: 'ArrowDown', ctrlKey: true }, { key: 'ArrowLeft', altKey: true }, { key: 'Backspace', metaKey: true }]) {
        filterInput.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }))
      }
    })
    assert.ok(host.querySelector('.helmx-list-row.is-selected') === null && visited.length === 1)

    await actType(filterInput, 'al')
    await actKey(filterInput, 'Backspace'); await actKey(filterInput, 'ArrowLeft')
    assert.equal(visited.length, 1)

    await actType(filterInput, '')
    await actKey(filterInput, 'Backspace')
    await waitForCondition(() => visited.includes('/srv/work') && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work')
    await actKey(filterInput, 'ArrowLeft')
    await waitForCondition(() => visited.includes('/srv') && host.querySelector('.dir-picker-footer-path')?.textContent === '/srv')

    await actClick(host.querySelector('.dir-picker-footer-actions button.btn-primary'))
    assert.ok(pathField.value === '/srv' && document.activeElement === pathField)
    await flushMacrotask(20)
    assert.ok(document.activeElement === pathField)
  })
})

test('DirectoryPickerModal ignores a late node response and reports a missing manual jump without probing ancestors', async () => {
  const previous = deferred<NodeDirectoryListing>()
  const current = deferred<NodeDirectoryListing>()
  let previousSignal: AbortSignal | undefined
  const paths: string[] = []
  const port = makeStubHostPort({
    listNodeDirs: async (node, opts) => {
      paths.push(`${node}:${opts?.path}`)
      if (node === 'old') {
        previousSignal = opts?.signal
        return previous.promise
      }
      if (opts?.path === '/missing/file') throw Object.assign(new Error('Missing file'), { code: 'not_found' })
      return current.promise
    },
  })
  const render = (nodeId: string) => withHost(port, e(DirectoryPickerModal, {
    open: true, inline: true, mode: 'file', initialPath: '/work', nodeId, onSelect: () => {}, onClose: () => {},
  }))
  await withMountedRoot(render('old'), async ({ host, rerender }) => {
    await rerender(render('new'))
    assert.ok(previousSignal?.aborted)
    await actRender(async () => { previous.resolve(makeDirListing('/stale', [])) })
    const input = mustQuery<HTMLInputElement>(host, '.dir-picker-path-input')
    assert.ok(input.disabled && input.value === '/work')
    await actRender(async () => { current.resolve(makeDirListing('/new', [])) })
    assert.equal(input.value, '/new')
    await actType(input, '/missing/file')
    await actKey(input, 'Enter')
    assert.match(mustQuery(host, '.callout-text[role="alert"]').textContent ?? '', /Missing file/)
    assert.deepEqual(paths, ['old:/work', 'new:/work', 'new:/missing/file'])
  })
})

test('a narrow file picker opens without focusing the keyboard and clears the filter before dismissal', async t => {
  const media = mockMatchMedia(query => query.includes('max-width: 680px'), { innerWidth: 390 })
  t.onTestFinished(media.restore)
  let closed = false
  await withMountedRoot(e(DirectoryPickerModal, {
    open: true, inline: true, nodeId: 'local', mode: 'file', initialPath: '/srv',
    listDirs: async () => makeDirListing('/srv', [{ name: 'readme.md', path: '/srv/readme.md', kind: 'file' }]),
    onClose: () => { closed = true }, onSelect() {},
  }), async ({ host }) => {
    const dialog = mustQuery(host, '.dir-picker-modal')
    const search = mustQuery<HTMLInputElement>(dialog, '.dir-picker-search input')
    assert.ok(document.activeElement === dialog)
    await actClick(mustQuery(dialog, '.helmx-list-row-trigger'))
    await actType(search, 'missing')
    assert.ok(!dialog.querySelector('.helmx-list-row-trigger'))
    await actKey(search, 'Escape')
    assert.ok(!closed && search.value === '' && dialog.querySelector('.helmx-list-row-trigger'))
    assert.equal(mustQuery(dialog, '.dir-picker-footer-path').textContent, '/srv/readme.md')
    await actKey(search, 'Escape')
    assert.ok(closed)
  })
})
