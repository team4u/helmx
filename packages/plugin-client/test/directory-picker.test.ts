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
import { afterEach, test } from 'node:test'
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
  isMissingDirectoryError,
  resolveBrowseNodeTarget,
  resolveBrowseNodeTooltip,
  resolveDirectoryPickerCopy,
  splitPathBreadcrumbs,
  type PluginClientHostPort,
} from '../src/index.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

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
}, { timeout: 60_000 })

test('directory picker symbols are locked in PLUGIN_CLIENT_SHARED_EXPORTS and really exported', { timeout: 60_000 }, () => {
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

test('directory-picker-model: breadcrumbs, ancestors, hidden filtering, protocol-neutral errors, and 5-state node resolution', { timeout: 60_000 }, () => {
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

test('DirectoryPickerModal: SSR safe, reads host listNodeDirs, fails honestly when absent, avoids nested form & inline copy refetch', { timeout: 60_000 }, async () => {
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

test('DirectoryInput: isolates FieldContext across ModalDialog, matches size="sm", and closes on resetKey / disabled / loading remote node', { timeout: 60_000 }, async () => {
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
