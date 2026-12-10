/**
 * Shared `<DirectoryPickerModal />`, `<DirectoryInput />`, and `directory-picker-model` tests:
 * - Manifest bidirectional lock (`PLUGIN_CLIENT_SHARED_EXPORTS`);
 * - Pure helpers (`splitPathBreadcrumbs`, `ancestorPathsOf`, `filterDirectoryEntries`,
 *   protocol-neutral `isMissingDirectoryError`, 5-state `resolveBrowseNodeTarget`, bilingual copy);
 * - DOM behavior: `PluginClientNodesPort.listNodeDirs` wiring, absent capability honesty,
 *   no nested `<form>` (Enter jump inside outer `<form>` does not trigger outer submit),
 *   inline `copy` stability (no refetch loops), `FieldContext` isolation inside `<ModalDialog>`,
 *   `size="sm"` height parity, and `disabled` / `resetKey` auto-close.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import * as ReactDOMClient from 'react-dom/client'
import { renderToString } from 'react-dom/server'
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
  type PluginClientHostPort,
} from '../src/index.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { resolveInitialDirectoryProbe } from '../src/ui/directory-picker-model.js'

ensureHappyDom()

const e = React.createElement

async function waitForCondition(predicate: () => boolean, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
  assert.fail('condition was not met in time')
}

function setInputVal(input: HTMLInputElement, value: string): void {
  const proto = Object.getPrototypeOf(input)
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  const reactPropsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(reactPropsKey !== undefined, 'expected React props handle on input')
  const props = (input as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]!
  ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({
    target: input,
    currentTarget: input,
  })
}

afterEach(async () => {
  resetHappyDom()
})

test('directory picker symbols are locked in PLUGIN_CLIENT_SHARED_EXPORTS and really exported', () => {
  for (const name of [
    'DirectoryPickerModal',
    'DirectoryInput',
    'resolveBrowseNodeTarget',
    'resolveDirectoryPickerCopy',
  ] as const) {
    assert.ok(
      (PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name),
      `PLUGIN_CLIENT_SHARED_EXPORTS must include ${name}`,
    )
    assert.equal(typeof (SDK as Record<string, unknown>)[name], 'function', `@helmx/plugin-client must export ${name}`)
  }
})

test('directory-picker-model: breadcrumbs, ancestors, hidden filtering, protocol-neutral errors, and 5-state node resolution', () => {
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
    [
      { name: 'alpha', path: '/w/alpha' },
      { name: '.git', path: '/w/.git' },
      { name: '.helmx', path: '/w/.helmx' },
    ],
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

  const unavailLocal = resolveBrowseNodeTarget('', nodes, { hasListDirs: false })
  assert.equal(unavailLocal.status, 'unavailable')
  assert.equal(unavailLocal.isUnavailable, true)
  assert.equal(unavailLocal.canBrowse, false)
  assert.equal(resolveBrowseNodeTooltip(unavailLocal, enCopy), enCopy.nodeUnavailableTooltip)

  const loadingRemote = resolveBrowseNodeTarget('gpu-1', undefined, { hasListDirs: true })
  assert.equal(loadingRemote.status, 'loading')
  assert.equal(loadingRemote.isLoading, true)
  assert.equal(loadingRemote.isUnknown, false, 'loading node slice must not be misreported as unknown')
  assert.equal(loadingRemote.canBrowse, false)
  assert.match(resolveBrowseNodeTooltip(loadingRemote, enCopy), /Loading target node gpu-1/)

  const offlineRemote = resolveBrowseNodeTarget('gpu-off', nodes)
  assert.equal(offlineRemote.status, 'offline')
  assert.equal(offlineRemote.isOffline, true)
  assert.equal(offlineRemote.canBrowse, false)

  const unknownRemote = resolveBrowseNodeTarget('ghost', nodes)
  assert.equal(unknownRemote.status, 'unknown')
  assert.equal(unknownRemote.isUnknown, true)
  assert.equal(unknownRemote.canBrowse, false)

  const readyRemote = resolveBrowseNodeTarget('gpu-1', nodes)
  assert.equal(readyRemote.status, 'ready')
  assert.equal(readyRemote.canBrowse, true)
  assert.equal(resolveBrowseNodeTooltip(readyRemote, zhCopy, '挑选目录'), '挑选目录')
})

test('DirectoryPickerModal: SSR safe, reads host listNodeDirs, fails honestly when absent, avoids nested form & inline copy refetch', async () => {
  const ssrHtml = renderToString(
    e(DirectoryInput, {
      nodeId: 'local',
      value: '/srv/app',
      locale: 'zh-CN',
      onChange: () => {},
    }),
  )
  assert.match(ssrHtml, /value="\/srv\/app"/)
  assert.match(ssrHtml, /浏览/)

  // 1. Missing listNodeDirs capability renders honest error and omits Retry button
  const noCapContainer = document.createElement('div')
  document.body.appendChild(noCapContainer)
  const noCapRoot = ReactDOMClient.createRoot(noCapContainer)
  try {
    await act(async () => {
      noCapRoot.render(
        e(DirectoryPickerModal, {
          open: true,
          inline: true,
          nodeId: 'local',
          locale: 'en',
          onClose: () => {},
          onSelect: () => {},
        }),
      )
    })
    assert.match(noCapContainer.textContent ?? '', /Directory browsing is unavailable in this host/)
    const buttons = [...noCapContainer.querySelectorAll('button')].map((b) => b.textContent?.trim())
    assert.equal(buttons.includes('Retry'), false)
  } finally {
    await act(async () => {
      noCapRoot.unmount()
    })
    noCapContainer.remove()
  }

  // 2. Outer <form> submission is never triggered by Enter path jump; inline copy prop never causes refetch
  const calls: Array<{ nodeId: string; path?: string }> = []
  let outerSubmitted = false

  const port = {
    getLocale: () => 'en',
    subscribePrefs: () => () => {},
    getNodes: (): HostNodesSlice => [{ id: 'local', kind: 'local', online: true }],
    subscribeNodes: () => () => {},
    listNodeDirs: async (nodeId: string, opts?: { path?: string }): Promise<NodeDirectoryListing> => {
      calls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}) })
      const cur = opts?.path ?? '/root'
      return {
        nodeId,
        platform: 'posix',
        path: cur,
        parent: '/',
        home: '/root',
        entries: [{ name: 'repo', path: `${cur === '/' ? '' : cur}/repo` }],
        truncated: false,
      }
    },
  } as unknown as PluginClientHostPort

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  let rerenderTick!: () => void

  function FormHost() {
    const [tick, setTick] = React.useState(0)
    rerenderTick = () => setTick((n) => n + 1)
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(
        'form',
        {
          onSubmit: (ev: React.FormEvent) => {
            ev.preventDefault()
            outerSubmitted = true
          },
        },
        e(DirectoryPickerModal, {
          open: true,
          inline: true,
          nodeId: 'local',
          initialPath: '/root',
          copy: { title: `Pick dir ${tick}` },
          onClose: () => {},
          onSelect: () => {},
        }),
      ),
    )
  }

  try {
    await act(async () => {
      root.render(e(FormHost))
    })
    await waitForCondition(() => calls.length === 1 && (container.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/root')

    // Zero nested <form> elements inside ModalDialog
    assert.equal(container.querySelectorAll('.dir-picker-modal form').length, 0, 'must not nest <form> elements')

    // Changing inline copy prop must not re-trigger initial listNodeDirs fetch
    await act(async () => {
      rerenderTick()
    })
    assert.equal(calls.length, 1, 'inline copy object change must not re-fetch directory listing')

    // Typing path + Enter jumps directories without submitting outer <form>
    const pathInput = container.querySelector('.dir-picker-path-input') as HTMLInputElement | null
    assert.ok(pathInput !== null)
    await act(async () => {
      setInputVal(pathInput, '/var/log')
    })
    await act(async () => {
      pathInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => calls.length === 2 && (container.querySelector('.dir-picker-footer-path')?.textContent ?? '') === '/var/log')
    assert.equal(outerSubmitted, false, 'path jump Enter must never submit enclosing <form>')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('DirectoryInput: isolates FieldContext across ModalDialog, matches size="sm", and closes on resetKey / disabled / loading remote node', async () => {
  const nodeListeners = new Set<() => void>()
  let currentNodes: HostNodesSlice | undefined = [{ id: 'local', kind: 'local', online: true }]

  const port = {
    getLocale: () => 'en',
    subscribePrefs: () => () => {},
    getNodes: () => currentNodes,
    subscribeNodes: (listener: () => void) => {
      nodeListeners.add(listener)
      return () => nodeListeners.delete(listener)
    },
    listNodeDirs: async (nodeId: string, opts?: { path?: string }): Promise<NodeDirectoryListing> => ({
      nodeId,
      platform: 'posix',
      path: opts?.path ?? '/home/user',
      parent: '/home',
      home: '/home/user',
      entries: [{ name: 'project', path: '/home/user/project' }],
      truncated: false,
    }),
  } as unknown as PluginClientHostPort

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  let setProps!: (patch: Partial<{ nodeId: string; disabled: boolean; resetKey: string; size: 'sm' | 'md' }>) => void

  function TestHarness() {
    const [cwd, setCwd] = React.useState('/home/user')
    const [extra, setExtra] = React.useState<{ nodeId: string; disabled: boolean; resetKey: string; size: 'sm' | 'md' }>({
      nodeId: 'local',
      disabled: false,
      resetKey: 'item-1',
      size: 'sm',
    })
    setProps = (patch) => setExtra((prev) => ({ ...prev, ...patch }))
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(
        Field,
        { label: 'Workspace', htmlFor: 'my-cwd', error: 'Path required', required: true },
        e(DirectoryInput, {
          nodeId: extra.nodeId,
          value: cwd,
          size: extra.size,
          disabled: extra.disabled,
          resetKey: extra.resetKey,
          inline: true,
          onChange: setCwd,
        }),
      ),
    )
  }

  try {
    await act(async () => {
      root.render(e(TestHarness))
    })

    const outerInput = container.querySelector('input#my-cwd') as HTMLInputElement | null
    const browseBtn = container.querySelector('button.cwd-picker-trigger') as HTMLButtonElement | null
    assert.ok(outerInput !== null)
    assert.ok(browseBtn !== null)
    assert.equal(outerInput.classList.contains('input-sm'), true, 'size="sm" applies input-sm class')
    assert.equal(browseBtn.classList.contains('btn-sm'), true, 'size="sm" applies btn-sm class')
    assert.equal(outerInput.getAttribute('aria-invalid'), 'true')
    assert.equal(outerInput.required, true)

    // Open picker modal inside <Field> and confirm FieldContext is isolated at ModalDialog boundary
    await act(async () => {
      browseBtn.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-modal') !== null)
    assert.equal(container.querySelectorAll('#my-cwd').length, 1, 'Field controlId must not duplicate onto modal inputs')
    const pathInput = container.querySelector('.dir-picker-path-input') as HTMLInputElement | null
    const filterInput = container.querySelector('.dir-picker-search input') as HTMLInputElement | null
    assert.ok(pathInput !== null && filterInput !== null)
    assert.ok(pathInput.id !== 'my-cwd' && filterInput.id !== 'my-cwd')
    assert.ok(pathInput.getAttribute('aria-invalid') !== 'true' && filterInput.getAttribute('aria-invalid') !== 'true')
    assert.equal(pathInput.required, false)
    assert.equal(filterInput.required, false)

    // resetKey change closes open modal automatically
    await act(async () => {
      setProps({ resetKey: 'item-2' })
    })
    assert.ok(container.querySelector('.dir-picker-modal') === null, 'changing resetKey closes open DirectoryPickerModal')

    // Re-open, then disabled=true closes it
    await act(async () => {
      browseBtn.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-modal') !== null)
    await act(async () => {
      setProps({ disabled: true })
    })
    assert.ok(container.querySelector('.dir-picker-modal') === null, 'disabled=true closes open DirectoryPickerModal')

    // Re-enable and switch to remote node while nodes slice is undefined (loading state)
    currentNodes = undefined
    await act(async () => {
      setProps({ disabled: false, nodeId: 'gpu-1' })
      for (const listener of nodeListeners) listener()
    })
    assert.equal(browseBtn.disabled, true)
    assert.match(browseBtn.title, /Loading target node gpu-1/)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

function makeFilePickerHostPort(opts: {
  nodes: HostNodesSlice
  listNodeDirs: NonNullable<PluginClientHostPort['listNodeDirs']>
}): PluginClientHostPort {
  const noopUnsub = () => () => {}
  const emptyConversations: [] = []
  const emptyPlugins = { plugins: [], screens: [] }
  const emptyAsks: [] = []
  return {
    getAuthenticated: () => true,
    subscribeAuthenticated: noopUnsub,
    getTheme: () => 'dark',
    subscribePrefs: noopUnsub,
    getLoadError: () => undefined,
    subscribeLoadError: noopUnsub,
    getConversations: () => emptyConversations,
    subscribeConversations: noopUnsub,
    getConversationSummary: () => undefined,
    subscribeConversationSummary: noopUnsub,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noopUnsub,
    getConversationLive: () => undefined,
    subscribeConversationLive: noopUnsub,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: noopUnsub,
    loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => emptyPlugins,
    subscribePlugins: noopUnsub,
    getNodes: () => opts.nodes,
    subscribeNodes: noopUnsub,
    listNodeDirs: opts.listNodeDirs,
    getPluginDocValue: () => undefined,
    subscribePluginDoc: noopUnsub,
    ensurePluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: noopUnsub,
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
    invokePluginAction: async () => undefined,
    submitConversationInput: async () => undefined,
    openTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: () => {},
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: {
      view: ({ text }) => e('div', null, text),
      codeBlock: ({ code }) => e('pre', null, code),
    },
  }
}

test('directory-picker-model (file helpers): isFileDirectoryEntry, isNotDirectoryError, findMatchingFileEntry', () => {
  // Runtime robustness against a listing entry lacking `kind` (outside the declared `NodeDirectoryListing.items` shape).
  const kindlessEntry = {} as Pick<NodeDirectoryListing['entries'][number], 'kind'>
  assert.equal(isFileDirectoryEntry(kindlessEntry), false)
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

test('DirectoryPickerModal (mode="file"): silent parent fallback for existing files, folder navigation without Use, file selection, Cmd+Enter, and path jump', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const listings: Record<string, NodeDirectoryListing> = {
    '/srv/work': {
      nodeId: 'local',
      platform: 'posix',
      home: '/srv',
      path: '/srv/work',
      parent: '/srv',
      entries: [
        { name: 'nested', path: '/srv/work/nested', kind: 'directory' },
        { name: 'config.json', path: '/srv/work/config.json', kind: 'file' },
        { name: 'other.txt', path: '/srv/work/other.txt', kind: 'file' },
        { name: '.env', path: '/srv/work/.env', kind: 'file' },
      ],
      truncated: false,
    },
    '/srv/work/nested': {
      nodeId: 'local',
      platform: 'posix',
      home: '/srv',
      path: '/srv/work/nested',
      parent: '/srv/work',
      entries: [{ name: 'deep.yaml', path: '/srv/work/nested/deep.yaml', kind: 'file' }],
      truncated: false,
    },
  }

  const stableNodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }]
  const port = makeFilePickerHostPort({
    nodes: stableNodes,
    listNodeDirs: async (nodeId, opts) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      const p = opts?.path ?? '/srv/work'
      if (p === '/srv/work/.env' || p === '/srv/work/other.txt') {
        throw Object.assign(new Error('not directory'), { code: 'not_directory', status: 400 })
      }
      const hit = listings[p]
      if (hit === undefined) {
        throw Object.assign(new Error('not found'), { code: 'not_found', status: 404 })
      }
      return hit
    },
  })

  const selected: string[] = []
  const renderModal = (initialPath?: string) =>
    e(
      PluginClientHostContext.Provider,
      { value: port },
      e(DirectoryPickerModal, {
        open: true,
        inline: true,
        mode: 'file',
        nodeId: 'local',
        initialPath,
        onSelect: (p) => selected.push(p),
        onClose: () => {},
      }),
    )

  try {
    // 1. Existing hidden file initialPath: silent fallback to parent, auto-reveals .env, no warning callout
    await act(async () => {
      root.render(renderModal('/srv/work/.env'))
    })
    await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('.env') === true)
    assert.deepEqual(listCalls[0], { nodeId: 'local', path: '/srv/work/.env', includeFiles: true })
    assert.deepEqual(listCalls[1], { nodeId: 'local', path: '/srv/work', includeFiles: true })
    assert.ok(container.querySelector('.callout-warn') === null, 'existing file path must not trigger missing-dir warning')
    assert.equal(container.querySelector('.dir-picker-footer-path')?.textContent, '/srv/work/.env')
    const primaryBtn = container.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement | null
    assert.ok(primaryBtn !== null && primaryBtn.disabled === false)

    // Folder row has NO Use button in file mode; file row has Use button
    const nestedRow = [...container.querySelectorAll('.helmx-list-row')].find((r) => r.textContent?.includes('nested'))
    assert.ok(nestedRow !== undefined)
    assert.ok(nestedRow.querySelector('.helmx-list-row-actions button') === null, 'folder row must not have Use button in file mode')
    const configRow = [...container.querySelectorAll('.helmx-list-row')].find((r) =>
      r.textContent?.includes('config.json'),
    )
    assert.ok(configRow !== undefined)
    assert.ok(configRow.querySelector('.helmx-list-row-actions button') !== null, 'file row keeps Use quick-pick')

    // Click file row -> selects in footer without closing; Cmd+Enter confirms
    const configTrigger = configRow.querySelector('.helmx-list-row-trigger') as HTMLButtonElement | null
    assert.ok(configTrigger !== null)
    await act(async () => {
      configTrigger.click()
    })
    assert.equal(container.querySelector('.dir-picker-footer-path')?.textContent, '/srv/work/config.json')
    assert.equal(selected.length, 0)

    const filterInput = container.querySelector('.dir-picker-search input') as HTMLInputElement | null
    assert.ok(filterInput !== null)
    await act(async () => {
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
    })
    assert.deepEqual(selected, ['/srv/work/config.json'])

    // Click folder row -> navigates into nested folder; empty directory has disabled primary confirm
    const nestedTrigger = nestedRow.querySelector('.helmx-list-row-trigger') as HTMLButtonElement | null
    assert.ok(nestedTrigger !== null)
    await act(async () => {
      nestedTrigger.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('deep.yaml') === true)
    assert.equal(container.querySelector('.dir-picker-footer-path')?.textContent, '--')
    assert.equal((container.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement).disabled, true)

    // Manual path jump to a file path silently lands on parent and selects that file
    const pathInput = container.querySelector('.dir-picker-path-input') as HTMLInputElement | null
    const goBtn = container.querySelector('.dir-picker-path-form button') as HTMLButtonElement | null
    assert.ok(pathInput !== null && goBtn !== null)
    await act(async () => {
      setInputVal(pathInput, '/srv/work/other.txt')
    })
    await act(async () => {
      goBtn.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work/other.txt')
    assert.ok(container.querySelector('.callout-warn') === null)
    const useOtherBtn = [...container.querySelectorAll('.helmx-list-row')].find((r) =>
      r.textContent?.includes('other.txt'),
    )?.querySelector('.helmx-list-row-actions button') as HTMLButtonElement | null
    assert.ok(useOtherBtn !== null)
    await act(async () => {
      useOtherBtn.click()
    })
    assert.deepEqual(selected, ['/srv/work/config.json', '/srv/work/other.txt'])

    // Standalone DirectoryInput with mode="file" SSR + browse ARIA label
    const html = renderToString(
      e(
        PluginClientHostContext.Provider,
        { value: port },
        e(DirectoryInput, {
          mode: 'file',
          value: '/srv/work/config.json',
          onChange: () => {},
        }),
      ),
    )
    assert.match(html, /Browse file/)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('resolveInitialDirectoryProbe walks up at most 4 missing parents and falls back to node home honestly', async () => {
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
  // Initial path + up to 4 ancestors + final undefined (home) probe
  assert.equal(visited.length, 6)
  assert.equal(visited.at(-1), undefined)
})

test('DirectoryPickerModal supports Backspace (empty filter) and ArrowLeft to navigate up, ignores modifier chords, and DirectoryInput restores focus to input after selection', async () => {
  const dirs: Record<string, NodeDirectoryListing> = {
    '/srv/work/sub': {
      nodeId: 'local',
      platform: 'posix',
      path: '/srv/work/sub',
      parent: '/srv/work',
      home: '/srv',
      entries: [
        { name: 'alpha', path: '/srv/work/sub/alpha', kind: 'directory' },
        { name: 'beta', path: '/srv/work/sub/beta', kind: 'directory' },
      ],
      truncated: false,
    },
    '/srv/work': {
      nodeId: 'local',
      platform: 'posix',
      path: '/srv/work',
      parent: '/srv',
      home: '/srv',
      entries: [{ name: 'sub', path: '/srv/work/sub', kind: 'directory' }],
      truncated: false,
    },
    '/srv': {
      nodeId: 'local',
      platform: 'posix',
      path: '/srv',
      parent: '/',
      home: '/srv',
      entries: [{ name: 'work', path: '/srv/work', kind: 'directory' }],
      truncated: false,
    },
  }
  const visited: Array<string | undefined> = []
  const listDirs = async (_nodeId: string, opts?: { path?: string }): Promise<NodeDirectoryListing> => {
    visited.push(opts?.path)
    return dirs[opts?.path ?? '/srv/work/sub'] ?? dirs['/srv/work/sub']!
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const port = {
    listNodeDirs: listDirs,
  } as unknown as PluginClientHostPort

  function Harness() {
    const [val, setVal] = React.useState('/srv/work/sub')
    return e(
      PluginClientHostContext.Provider,
      { value: port },
      e(DirectoryInput, {
        inline: true,
        value: val,
        onChange: setVal,
        ariaLabel: 'Working directory',
      }),
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness))
    })

    const pathField = container.querySelector<HTMLInputElement>('input.cwd-picker-input')!
    const browseBtn = container.querySelector<HTMLButtonElement>('button.cwd-picker-trigger')!
    await act(async () => {
      browseBtn.focus()
      browseBtn.click()
    })

    await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('alpha') === true)
    const filterInput = container.querySelector<HTMLInputElement>('.dir-picker-search input')!

    // Modifier chords on arrows / Backspace must NOT navigate or move highlight
    await act(async () => {
      filterInput.focus()
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true }))
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }))
    })
    assert.ok(container.querySelector('.helmx-list-row.is-selected') === null)
    assert.equal(visited.length, 1)

    // Non-empty filter: Backspace and ArrowLeft do NOT navigate up
    await act(async () => {
      setInputVal(filterInput, 'al')
    })
    await act(async () => {
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.equal(visited.length, 1, 'non-empty filter must not navigate up on Backspace or ArrowLeft')

    // Empty filter: Backspace navigates up to /srv/work
    await act(async () => {
      setInputVal(filterInput, '')
    })
    await act(async () => {
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => visited.includes('/srv/work'))
    await waitForCondition(() => container.querySelector('.dir-picker-footer-path')?.textContent === '/srv/work')

    // ArrowLeft navigates up again to /srv
    await act(async () => {
      filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => visited.includes('/srv'))
    await waitForCondition(() => container.querySelector('.dir-picker-footer-path')?.textContent === '/srv')

    // Confirming selection closes modal and returns focus cleanly to DirectoryInput's input element
    const confirmBtn = container.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!
    await act(async () => {
      confirmBtn.click()
    })
    assert.equal(pathField.value, '/srv')
    assert.ok(document.activeElement === pathField, 'DirectoryInput must immediately focus input after selection')

    // Survives Radix FocusScope's deferred setTimeout(0) unmount focus restoration
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.ok(document.activeElement === pathField, 'DirectoryInput focus must remain on input after FocusScope timer')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
