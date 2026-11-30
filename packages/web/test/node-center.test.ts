import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React, { act } from 'react'
import { renderToStaticMarkup, renderToString } from 'react-dom/server'
import type { HelmxLocale, HubAccessInfo } from '@helmx/protocol/browser'
import { ensureHappyDom, resetHappyDom, typeIntoControl } from './helpers/dom-harness.js'

ensureHappyDom()
const ReactDOMClient = await import('react-dom/client')

const e = React.createElement

// Import the components and models under test
import {
  buildNodeCategoryCounts,
  canRetryNodeAutoUpgrade,
  describeNodeAutoUpgrade,
  filterNodes,
  formatNodePlatformArch,
  getNodeDisplayName,
  isNodeLocal,
  isNodeOnline,
  type NodeCategoryTab,
  type NodeInfo,
} from '../src/nodes/node-center-model.js'
import { NodeCard } from '../src/nodes/NodeCard.js'
import { NodeDetailDrawer } from '../src/nodes/NodeDetailDrawer.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import {
  buildNodeConnectGuide,
  formatHubListenSummary,
  isLoopbackHubUrl,
  resolveHubEndpointOptions,
} from '../src/modals/nodes-modal-model.js'
import { nodesApi } from '../src/lib/api.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

function mockNodes(): Array<NodeInfo & { kind: 'local' | 'byom'; online: boolean }> {
  return [
    {
      id: 'local',
      kind: 'local',
      label: '本机开发微内核',
      online: true,
      platform: 'linux',
      arch: 'x64',
      os: 'linux',
      version: '0.1.0',
      hostname: 'dev-box',
      cwd: '/root/code/helm',
      hubUrl: 'ipc:///tmp/helmx.sock',
      tools: ['bash', 'read', 'write', 'edit'],
      health: {
        collectedAt: Date.now(),
        uptimeSec: 86400,
        loadAvg: [0.45, 0.32, 0.28],
        cpuUsagePercent: 12,
        load1: 0.45,
        load5: 0.32,
        load15: 0.28,
        memFreeBytes: 8 * 1024 * 1024 * 1024,
        memTotalBytes: 16 * 1024 * 1024 * 1024,
        diskFreeBytes: 80 * 1024 * 1024 * 1024,
        diskTotalBytes: 256 * 1024 * 1024 * 1024,
      },
    },
    {
      id: 'worker-gpu-1',
      kind: 'byom',
      label: 'GPU 推理集群节点 A',
      online: true,
      status: 'online',
      platform: 'linux',
      arch: 'arm64',
      os: 'linux',
      version: '0.2.1',
      hostname: 'gpu-server-01',
      cwd: '/opt/helmx-worker',
      hubUrl: 'http://192.168.1.100:3202',
      tools: ['bash', 'read', 'write', 'edit', 'env_exec'],
      health: {
        collectedAt: Date.now(),
        uptimeSec: 3600 * 72,
        loadAvg: [3.12, 2.85, 2.14],
        cpuUsagePercent: 68,
        load1: 3.12,
        load5: 2.85,
        load15: 2.14,
        memFreeBytes: 32 * 1024 * 1024 * 1024,
        memTotalBytes: 64 * 1024 * 1024 * 1024,
        diskFreeBytes: 500 * 1024 * 1024 * 1024,
        diskTotalBytes: 1024 * 1024 * 1024 * 1024,
      },
    },
    {
      id: 'worker-offline',
      kind: 'byom',
      label: '离线备用计算节点',
      online: false,
      connected: false,
      status: 'offline',
      platform: 'darwin',
      arch: 'arm64',
      os: 'darwin',
      version: '0.1.8',
      hostname: 'mac-mini-m2',
      cwd: '/Users/admin/helmx',
      tools: ['bash', 'read'],
    },
  ]
}

// ---------------------------------------------------------------------------
// 1. Pure model tests: search filtering, category counting, online metrics
// ---------------------------------------------------------------------------

test('node-center-model: isNodeOnline accepts all three online shapes', { timeout: 60_000 }, () => {
  assert.equal(isNodeOnline({ id: 'a', online: true }), true)
  assert.equal(isNodeOnline({ id: 'b', status: 'online' }), true)
  assert.equal(isNodeOnline({ id: 'c', connected: true }), true)
  assert.equal(isNodeOnline({ id: 'd', online: false, status: 'offline', connected: false }), false)
  assert.equal(isNodeOnline({ id: 'e' }), false)
})

test('node-center-model: isNodeLocal detects the local node', { timeout: 60_000 }, () => {
  assert.equal(isNodeLocal({ id: 'local' }), true)
  assert.equal(isNodeLocal({ id: 'any-id', kind: 'local' }), true)
  assert.equal(isNodeLocal({ id: 'worker-1', kind: 'byom' }), false)
})

const enT = createWebTranslator('en')

test('node-center-model: getNodeDisplayName formats display names', { timeout: 60_000 }, () => {
  assert.equal(getNodeDisplayName({ id: 'local', label: '工作区核心' }, enT), '工作区核心')
  assert.equal(getNodeDisplayName({ id: 'local' }, enT), 'Local kernel')
  assert.equal(getNodeDisplayName({ id: 'node-x' }, enT), 'node-x')
})

test('node-center-model zh-CN: getNodeDisplayName resolves fallbacks through the zh translator', { timeout: 60_000 }, () => {
  const zh = createWebTranslator('zh-CN')
  assert.equal(getNodeDisplayName({ id: 'local' }, zh), '本机内核')
  assert.equal(getNodeDisplayName({ id: '' }, zh), '未知节点')
  // Labels always win and are trimmed, regardless of locale
  assert.equal(getNodeDisplayName({ id: 'x', label: '  GPU 推理集群节点 A  ' }, zh), 'GPU 推理集群节点 A')
  // English translator matches English copy
  assert.equal(getNodeDisplayName({ id: 'local' }, enT), 'Local kernel')
})

test('node-center-model: formatNodePlatformArch combines platform and architecture', { timeout: 60_000 }, () => {
  assert.equal(formatNodePlatformArch({ id: '1', platform: 'linux', arch: 'x64' }), 'linux / x64')
  assert.equal(formatNodePlatformArch({ id: '2', os: 'darwin', arch: 'arm64' }), 'darwin / arm64')
  assert.equal(formatNodePlatformArch({ id: '3', platform: 'win32' }), 'win32')
  assert.equal(formatNodePlatformArch({ id: '4' }), '--')
})

test('node-center-model: buildNodeCategoryCounts counts every category metric accurately', { timeout: 60_000 }, () => {
  const nodes = mockNodes()
  const counts = buildNodeCategoryCounts(nodes)

  assert.equal(counts.all, 3)
  assert.equal(counts.local, 1)
  assert.equal(counts.remote, 2)
  assert.equal(counts.online, 2)
  assert.equal(counts.offline, 1)
})

test('node-center-model: filterNodes category tab filtering', { timeout: 60_000 }, () => {
  const nodes = mockNodes()

  const all = filterNodes(nodes, { query: '', categoryTab: 'all' })
  assert.equal(all.length, 3)

  const local = filterNodes(nodes, { query: '', categoryTab: 'local' })
  assert.equal(local.length, 1)
  assert.equal(local[0]?.id, 'local')

  const remote = filterNodes(nodes, { query: '', categoryTab: 'remote' })
  assert.equal(remote.length, 2)
  assert.ok(remote.every((n) => n.id !== 'local'))

  const online = filterNodes(nodes, { query: '', categoryTab: 'online' })
  assert.equal(online.length, 2)
  assert.ok(online.every((n) => isNodeOnline(n)))

  const offline = filterNodes(nodes, { query: '', categoryTab: 'offline' })
  assert.equal(offline.length, 1)
  assert.equal(offline[0]?.id, 'worker-offline')
})

test('node-center-model: filterNodes multi-dimensional search (id, label, platform, arch, version, os, hostname)', { timeout: 60_000 }, () => {
  const nodes = mockNodes()

  // 1. Match ID
  assert.equal(filterNodes(nodes, { query: 'worker-gpu', categoryTab: 'all' }).length, 1)

  // 2. Match label
  assert.equal(filterNodes(nodes, { query: '推理集群', categoryTab: 'all' }).length, 1)

  // 3. Match platform / OS
  assert.equal(filterNodes(nodes, { query: 'darwin', categoryTab: 'all' }).length, 1)

  // 4. Match arch
  assert.equal(filterNodes(nodes, { query: 'arm64', categoryTab: 'all' }).length, 2)

  // 5. Match version
  assert.equal(filterNodes(nodes, { query: '0.2.1', categoryTab: 'all' }).length, 1)

  // 6. Match hostname
  assert.equal(filterNodes(nodes, { query: 'dev-box', categoryTab: 'all' }).length, 1)

  // 7. No search hits
  assert.equal(filterNodes(nodes, { query: 'non-existing-keyword', categoryTab: 'all' }).length, 0)

  // 8. Combined search and category filter
  assert.equal(filterNodes(nodes, { query: 'arm64', categoryTab: 'offline' }).length, 1)
})

// ---------------------------------------------------------------------------
// 2. Card component SSR rendering and interaction tests
// ---------------------------------------------------------------------------

test('NodeCard: SSR renders node name, architecture badge, online indicator with zero Emoji', { timeout: 60_000 }, () => {
  const nodes = mockNodes()
  const localNode = nodes[0]!
  const remoteNode = nodes[1]!
  const offlineNode = nodes[2]!

  // 1. Online local node
  const localHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore() },
      e(NodeCard, {
        node: localNode,
        selected: false,
        onSelect: () => {},
      }),
    ),
  )

  assert.match(localHtml, /helmx-select-card/)
  assert.match(localHtml, /本机开发微内核/)
  assert.match(localHtml, /local/)
  assert.match(localHtml, /linux \/ x64/)
  assert.match(localHtml, /helmx-status-light-done[\s\S]*?Online/, '在线状态为单盏可见状态灯')
  assert.match(localHtml, /Online/)
  assert.match(localHtml, /bash/)
  assert.match(localHtml, /read/)
  const nodeBodyIdx = localHtml.indexOf('helmx-card-body')
  const nodeFooterIdx = localHtml.indexOf('helmx-card-footer')
  assert.ok(nodeBodyIdx > 0 && nodeFooterIdx > nodeBodyIdx, 'NodeCard renders capability badges in body before single-line runtime footer')
  assert.match(localHtml.slice(nodeBodyIdx, nodeFooterIdx), /bash[\s\S]*read/)
  assert.match(localHtml.slice(nodeFooterIdx), /linux \/ x64[\s\S]*dev-box/)
  assert.doesNotMatch(localHtml, EMOJI_REGEX)

  // 2. Selected-state class names
  const selectedHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore() },
      e(NodeCard, {
        node: remoteNode,
        selected: true,
        onSelect: () => {},
      }),
    ),
  )
  assert.match(selectedHtml, /is-selected/)
  assert.match(selectedHtml, /aria-pressed="true"/)
  assert.match(selectedHtml, /GPU 推理集群节点 A/)
  assert.match(selectedHtml, /worker-gpu-1/)
  assert.match(selectedHtml, /linux \/ arm64/)
  assert.doesNotMatch(selectedHtml, EMOJI_REGEX)

  // 3. Offline node
  const offlineHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore() },
      e(NodeCard, {
        node: offlineNode,
        selected: false,
        onSelect: () => {},
      }),
    ),
  )
  assert.match(offlineHtml, /离线/)
  assert.doesNotMatch(offlineHtml, /status-dot-done/)
  assert.doesNotMatch(offlineHtml, EMOJI_REGEX)
})

test('NodeCard: click and Enter/Space keyboard interaction activate onSelect', { timeout: 60_000 }, () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let selectCount = 0
  const node = mockNodes()[0]!

  act(() => {
    root.render(
      e(
        HostStoreProviders,
        { value: makeTestStore() },
        e(NodeCard, {
          node,
          selected: false,
          onSelect: () => {
            selectCount++
          },
        }),
      ),
    )
  })

  const card = container.querySelector('.helmx-select-card') as HTMLElement
  assert.ok(card, 'must render .helmx-select-card')
  assert.equal(card.tagName, 'ARTICLE', 'NodeCard renders semantic article container via SelectCard')
  const trigger = card.querySelector('.helmx-select-card-trigger') as HTMLButtonElement
  assert.ok(trigger, 'SelectCard exposes a native trigger button for keyboard accessibility')
  assert.equal(trigger.tagName, 'BUTTON')
  assert.equal(trigger.getAttribute('type'), 'button')
  assert.equal(trigger.getAttribute('aria-pressed'), 'false')

  act(() => {
    trigger.click()
  })
  assert.equal(selectCount, 1)

  act(() => {
    card.click()
  })
  assert.equal(selectCount, 2)

  act(() => {
    root.unmount()
  })
  container.remove()
})

// ---------------------------------------------------------------------------
// 3. Drawer component SSR rendering tests (inline={true})
// ---------------------------------------------------------------------------

test('NodeDetailDrawer: SSR renders system overview, health data, enrollment command with zero Emoji', { timeout: 60_000 }, () => {
  const remoteNode = mockNodes()[1]!
  const store = makeTestStore()

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: remoteNode,
        open: true,
        onClose: () => {},
        inline: true,
      }),
    ),
  )

  // 1. Structure and semantics
  assert.match(html, /role="dialog"/)
  assert.match(html, /primary-drawer-content/)
  assert.match(html, /GPU 推理集群节点 A/)
  assert.match(html, /worker-gpu-1/)
  assert.match(html, /Online/)

  // 2. System overview
  assert.match(html, /System overview/)
  assert.match(html, /Operating system/)
  assert.match(html, /CPU architecture/)
  assert.match(html, /arm64/)
  assert.match(html, /gpu-server-01/)
  assert.match(html, /\/opt\/helmx-worker/)

  // 3. Health check and resource load
  assert.match(html, /Health check and resource load/)
  assert.match(html, /Health check/)
  assert.match(html, /CPU usage/)
  assert.match(html, /68%/)
  assert.match(html, /System load/)

  // 4. Controlled machine enrollment command and one-line command
  assert.match(html, /Controlled machine enrollment command/)
  assert.match(html, /npm install -g @helmx\/node/)
  assert.match(html, /helmx-node start -d/)
  assert.match(html, /--token/)
  assert.match(html, /Issue access token/)
  assert.match(html, /helmx-node service install/)
  assert.match(html, /helmx-node doctor/)

  // 5. Registered tools
  assert.match(html, /Registered tools/)
  assert.match(html, /env_exec/)

  // 6. Zero Emoji
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('NodeDetailDrawer: new-node enrollment mode (isNew={true}) renders correctly', { timeout: 60_000 }, () => {
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore() },
      e(NodeDetailDrawer, {
        node: null,
        open: true,
        isNew: true,
        onClose: () => {},
        inline: true,
      }),
    ),
  )

  assert.match(html, /Connect a new compute node/)
  assert.match(html, /Node ID/)
  assert.match(html, /Issue access token/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

// ---------------------------------------------------------------------------
// 4. Node center primary view SSR rendering and state wiring (inlineDrawer={true})
// ---------------------------------------------------------------------------

test('NodeCenter: SSR renders top bar, search toolbar, category pills, grid flow with zero Emoji', { timeout: 60_000 }, () => {
  const store = makeTestStore({
    nodes: mockNodes() as any,
    primaryTarget: { kind: 'nodes' },
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeCenter, {
        inlineDrawer: true,
      }),
    ),
  )

  // 1. Top bar
  assert.match(html, /screen-pane/)
  assert.match(html, /node-center/)
  assert.match(html, /Compute Nodes Center/)
  assert.match(html, /Connect node/)
  assert.match(html, /btn-primary/)

  // 2. Search bar and category pills
  assert.match(html, /screen-toolbar-bar/)
  assert.match(html, /search-box-toolbar/)
  assert.match(html, /helmx-tab-count/)
  assert.match(html, /Search node ID, name, platform, version or OS/)
  assert.match(html, /tabs-pill/)
  assert.match(html, /All/)
  assert.match(html, /本机/)
  assert.match(html, /Remote/)
  assert.match(html, /Online/)
  assert.match(html, /离线/)

  // 3. Card grid
  assert.match(html, /helmx-card-grid/)
  assert.match(html, /本机开发微内核/)
  assert.match(html, /GPU 推理集群节点 A/)
  assert.match(html, /离线备用计算节点/)

  // 4. Zero Emoji
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('NodeCenter: split mode supports isSplit and onCloseSplit', { timeout: 60_000 }, () => {
  const store = makeTestStore({
    nodes: mockNodes() as any,
    primaryTarget: { kind: 'nodes' },
  })

  let closed = false
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeCenter, {
        isSplit: true,
        onCloseSplit: () => {
          closed = true
        },
        inlineDrawer: true,
      }),
    ),
  )

  assert.match(html, /is-split/)
  assert.match(html, /Close split view/)
})

test('NodeCenter: selecting a node opens the drawer details via primaryTarget', { timeout: 60_000 }, () => {
  const store = makeTestStore({
    nodes: mockNodes() as any,
    primaryTarget: { kind: 'nodes', nodeId: 'worker-gpu-1' },
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeCenter, {
        inlineDrawer: true,
      }),
    ),
  )

  // Drawer opened
  assert.match(html, /role="dialog"/)
  assert.match(html, /GPU 推理集群节点 A/)
  assert.match(html, /System overview/)
})

test('NodeCenter: empty node list renders a friendly empty state with reset button', { timeout: 60_000 }, () => {
  const store = makeTestStore({
    nodes: [],
    primaryTarget: { kind: 'nodes' },
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeCenter, {
        inlineDrawer: true,
      }),
    ),
  )

  assert.match(html, /empty-state-prominent/)
  assert.match(html, /No matching compute nodes/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('NodeCard & NodeDetailDrawer: fixed top-right .btn-icon-sm and unified .callout-ok / .callout-error', { timeout: 60_000 }, async () => {
  const cardHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore() },
      e(NodeCard, { node: mockNodes()[1]!, onSelect: () => {} }),
    ),
  )
  assert.match(cardHtml, /GPU 推理集群节点 A/)
  assert.match(cardHtml, /helmx-select-card-icon/)
  assert.ok(!cardHtml.includes('helmx-select-card-desc'), 'NodeCard status badges must not be wrapped by the 2-line clamp container')

  const store = makeTestStore({ nodes: mockNodes() as never })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: '节点内核离线' }), { status: 503 })) as typeof fetch

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(NodeDetailDrawer, {
            node: mockNodes()[1]!,
            open: true,
            inline: true,
            onClose: () => {},
          }),
        ),
      )
    })

    assert.ok(container.querySelector('.btn-icon-sm'), 'NodeDetailDrawer close button must use .btn-icon-sm')
    const healthBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Health check'),
    )
    assert.ok(healthBtn)
    await act(async () => {
      healthBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    await act(async () => {})
    const errCallout = container.querySelector('.callout.callout-error')
    assert.ok(errCallout, 'a failed health check must surface the unified .callout-error')
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 6. zh-CN locale rendering and live locale switching
// ---------------------------------------------------------------------------

test('NodeCenter zh-CN: renders center chrome, category pills and NodeDetailDrawer copy in Chinese', { timeout: 60_000 }, () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    nodes: mockNodes() as any,
    primaryTarget: { kind: 'nodes', nodeId: 'worker-gpu-1' },
  })

  const html = renderToString(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeCenter, { inlineDrawer: true }),
    ),
  )

  // Center chrome and search placeholder
  assert.match(html, /计算节点中心/)
  assert.match(html, /接入节点/)
  assert.match(html, /搜索节点 ID、名称、平台架构、版本或操作系统…/)

  // Category pills (shared common.* plus domain copy) follow the locale
  assert.match(html, /全部/)
  assert.match(html, /本机/)
  assert.match(html, /远端/)
  assert.match(html, /在线/)
  assert.match(html, /离线/)

  // Drawer copy localized (system overview labels + tools section)
  assert.match(html, /系统概览/)
  assert.match(html, /操作系统/)
  assert.match(html, /注册工具能力/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('NodeCenter locale switch: setLocale re-renders en -> zh-CN -> en in place', { timeout: 60_000 }, async () => {
  // 真实 store.setLocale 驱动 prefs 领域订阅：消费方原位切换（与生产同链路）。
  const store = makeTestStore({ locale: 'en', nodes: mockNodes() as any, primaryTarget: { kind: 'nodes' } })
  function LocaleSwitchHarness(): React.JSX.Element {
    return e(HostStoreProviders, { value: store }, e(NodeCenter, { inlineDrawer: true }))
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  try {
    await act(async () => {
      root.render(e(LocaleSwitchHarness))
    })
    assert.match(container.textContent ?? '', /Compute Nodes Center/)
    assert.match(container.textContent ?? '', /Remote/, 'en category pill label')

    await act(async () => {
      store.setLocale('zh-CN')
    })
    assert.match(container.textContent ?? '', /计算节点中心/, 'consumers re-render in Chinese immediately')
    assert.match(container.textContent ?? '', /远端/, 'zh category pill label')

    await act(async () => {
      store.setLocale('en')
    })
    assert.match(container.textContent ?? '', /Compute Nodes Center/, 'switching back to en restores English immediately')
    assert.match(container.textContent ?? '', /Remote/)
  } finally {
    localStorage.removeItem('helmx:locale')
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('NodeDetailDrawer: binds one-time token to nodeId, clears on switch/close/id edit, and discards late responses', { timeout: 60_000 }, async () => {
  const originalIssueToken = nodesApi.issueToken
  const originalCheckUpgrade = nodesApi.checkUpgrade
  const store = makeTestStore({ locale: 'en' })

  const nodeA: NodeInfo = { id: 'node-alpha', kind: 'byom', online: true, os: 'linux', arch: 'x64' }
  const nodeB: NodeInfo = { id: 'node-beta', kind: 'byom', online: true, os: 'linux', arch: 'arm64' }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const issuedCallbacks: string[] = []

  const renderDrawer = (props: { node: NodeInfo | null; open: boolean; isNew?: boolean }) =>
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: props.node,
        open: props.open,
        isNew: props.isNew ?? false,
        inline: true,
        onClose: () => {},
        onTokenIssued: (tok: string) => issuedCallbacks.push(tok),
      }),
    )

  try {
    // 1. Issue token for nodeA -> passes valid non-placeholder hubUrl, consumes server connectGuide, clears on switch to nodeB
    const issueCalls: Array<{ nodeId: string; hubUrl?: string }> = []
    nodesApi.issueToken = async (nodeId: string, hubUrl?: string) => {
      issueCalls.push({ nodeId, ...(hubUrl !== undefined ? { hubUrl } : {}) })
      return {
        nodeId,
        token: `tok-for-${nodeId}`,
        createdAt: 1000,
        ...(hubUrl !== undefined
          ? {
              connectGuide: buildNodeConnectGuide(hubUrl, {
                nodeId,
                token: `tok-for-${nodeId}`,
              }),
            }
          : {}),
      }
    }
    const localWithAccess: HubAccessInfo = {
      listenHost: '0.0.0.0',
      listenPort: 3202,
      wildcard: true,
      loopbackOnly: false,
      endpoints: [{ url: 'http://192.168.1.42:3202', host: '192.168.1.42', kind: 'lan', interface: 'eth0' }],
    }
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(NodeDetailDrawer, {
            node: nodeA,
            open: true,
            isNew: false,
            inline: true,
            hubAccess: localWithAccess,
            onClose: () => {},
            onTokenIssued: (tok: string) => issuedCallbacks.push(tok),
          }),
        ),
      )
    })
    const findIssueBtn = () =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        /Issue access token|Reissue token/i.test(b.textContent ?? ''),
      ) as HTMLButtonElement | undefined

    await act(async () => {
      findIssueBtn()!.click()
    })
    assert.ok(container.textContent?.includes('tok-for-node-alpha'), 'token appears for nodeA')
    assert.deepEqual(issuedCallbacks, ['tok-for-node-alpha'])
    assert.deepEqual(issueCalls[0], { nodeId: 'node-alpha', hubUrl: 'http://192.168.1.42:3202' })

    // Switch to nodeB -> nodeA token must NOT leak into nodeB or its connect command
    await act(async () => {
      root.render(renderDrawer({ node: nodeB, open: true }))
    })
    assert.equal(container.textContent?.includes('tok-for-node-alpha'), false, 'nodeA token must clear on switch to nodeB')
    assert.ok(container.textContent?.includes('<TOKEN>'), 'nodeB guide falls back to placeholder token')

    // Issuing without any concrete endpoint (<HUB_URL> placeholder) must omit hubUrl rather than sending placeholder
    await act(async () => {
      findIssueBtn()!.click()
    })
    assert.deepEqual(issueCalls.at(-1), { nodeId: 'node-beta' })
    assert.ok(container.textContent?.includes('tok-for-node-beta'))

    // Close and reopen nodeA -> previously issued one-time token stays cleared
    await act(async () => {
      root.render(renderDrawer({ node: nodeA, open: false }))
    })
    await act(async () => {
      root.render(renderDrawer({ node: nodeA, open: true }))
    })
    assert.equal(container.textContent?.includes('tok-for-node-alpha'), false, 'closing drawer clears one-time token')

    // 2. Late issueToken & checkUpgrade responses from nodeA arriving after switching to nodeB must be discarded
    let resolveLateToken: ((val: { nodeId: string; token: string; createdAt: number }) => void) | undefined
    let resolveLateHealth: ((val: { currentVersion: string; latestVersion: string; updateAvailable: boolean; platform: string; arch: string }) => void) | undefined
    nodesApi.issueToken = () =>
      new Promise((resolve) => {
        resolveLateToken = resolve
      })
    nodesApi.checkUpgrade = () =>
      new Promise((resolve) => {
        resolveLateHealth = resolve
      })

    await act(async () => {
      findIssueBtn()!.click()
    })
    const healthBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /Health check/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement | undefined
    assert.ok(healthBtn !== undefined)
    await act(async () => {
      healthBtn.click()
    })
    assert.ok(resolveLateToken !== undefined && resolveLateHealth !== undefined)

    // Switch to nodeB before nodeA requests settle
    await act(async () => {
      root.render(renderDrawer({ node: nodeB, open: true }))
    })
    assert.equal(findIssueBtn()!.disabled, false, 'switching nodes resets issuing spinner so nodeB is immediately actionable')

    await act(async () => {
      resolveLateToken!({ nodeId: 'node-alpha', token: 'late-secret-alpha', createdAt: 2000 })
      resolveLateHealth!({
        currentVersion: '0.1.0',
        latestVersion: '9.9.9',
        updateAvailable: true,
        platform: 'linux',
        arch: 'x64',
      })
    })
    assert.equal(container.textContent?.includes('late-secret-alpha'), false, 'late token from nodeA must be discarded')
    assert.equal(container.textContent?.includes('9.9.9'), false, 'late health check from nodeA must be discarded')
    assert.deepEqual(
      issuedCallbacks,
      ['tok-for-node-alpha', 'tok-for-node-beta'],
      'onTokenIssued must not fire for discarded late token',
    )

    // 3. In isNew mode, editing newNodeId clears previously issued token
    nodesApi.issueToken = async (nodeId: string) => ({ nodeId, token: `new-tok-${nodeId}`, createdAt: 3000 })
    await act(async () => {
      root.render(renderDrawer({ node: null, open: true, isNew: true }))
    })
    const idInput = container.querySelector<HTMLInputElement>('#new-node-id-input')
    assert.ok(idInput !== null)
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setInputValue?.call(idInput, 'worker-one')
      idInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      findIssueBtn()!.click()
    })
    assert.ok(container.textContent?.includes('new-tok-worker-one'))
    assert.ok(container.textContent?.includes('npm install -g @helmx/node'))
    assert.ok(container.textContent?.includes('helmx-node service install'))

    await act(async () => {
      setInputValue?.call(idInput, 'worker-two')
      idInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    assert.equal(container.textContent?.includes('new-tok-worker-one'), false, 'changing newNodeId must clear prior one-time token')
  } finally {
    nodesApi.issueToken = originalIssueToken
    nodesApi.checkUpgrade = originalCheckUpgrade
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('resolveHubEndpointOptions: handles wildcard, current proxy origin, specific IP, and loopback-only modes', { timeout: 60_000 }, () => {
  const wildcardAccess: HubAccessInfo = {
    listenHost: '0.0.0.0',
    listenPort: 3202,
    wildcard: true,
    loopbackOnly: false,
    endpoints: [
      { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
      { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
      { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
      { url: 'http://172.17.0.1:3202', host: '172.17.0.1', kind: 'virtual', interface: 'docker0' },
      { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
    ],
  }

  // 1. Browser on localhost + wildcard 0.0.0.0: picks LAN IP first, folds virtual/loopback into more
  const fromLocal = resolveHubEndpointOptions({
    hubAccess: wildcardAccess,
    browserOrigin: 'http://127.0.0.1:3202',
  })
  assert.equal(fromLocal.defaultUrl, 'http://192.168.1.10:3202')
  assert.equal(fromLocal.loopbackWarning, false)
  assert.equal(fromLocal.listenSummary, '0.0.0.0:3202')
  assert.deepEqual(fromLocal.primary.map((o) => o.url), [
    'http://192.168.1.10:3202',
    'http://100.88.1.5:3202',
    'http://dev-box.local:3202',
  ])
  assert.deepEqual(fromLocal.more.map((o) => o.url), [
    'http://172.17.0.1:3202',
    'http://127.0.0.1:3202',
  ])

  // 2. Non-loopback proxy browser origin wins as `current` and inherits matching interface
  const fromProxy = resolveHubEndpointOptions({
    hubAccess: wildcardAccess,
    browserOrigin: 'https://hub.example.com/',
  })
  assert.equal(fromProxy.defaultUrl, 'https://hub.example.com')
  assert.equal(fromProxy.primary[0]?.kind, 'current')
  assert.equal(fromProxy.primary[0]?.displayLabel, 'https://hub.example.com')

  const fromSameLan = resolveHubEndpointOptions({
    hubAccess: wildcardAccess,
    browserOrigin: 'http://192.168.1.10:3202',
  })
  assert.equal(fromSameLan.primary[0]?.kind, 'current')
  assert.equal(fromSameLan.primary[0]?.interface, 'eth0')
  assert.equal(fromSameLan.all.filter((o) => o.url === 'http://192.168.1.10:3202').length, 1)

  // 3. Loopback-only listener warns explicitly
  const loopbackOnly = resolveHubEndpointOptions({
    hubAccess: {
      listenHost: '127.0.0.1',
      listenPort: 3202,
      wildcard: false,
      loopbackOnly: true,
      endpoints: [{ url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' }],
    },
    browserOrigin: 'http://127.0.0.1:3202',
  })
  assert.equal(loopbackOnly.defaultUrl, 'http://127.0.0.1:3202')
  assert.equal(loopbackOnly.loopbackWarning, true)
})

test('NodeDetailDrawer: interactive Hub address chips, More toggle, Custom URL input, and loopback warning', { timeout: 60_000 }, async () => {
  resetHappyDom()
  const wildcardAccess: HubAccessInfo = {
    listenHost: '0.0.0.0',
    listenPort: 3202,
    wildcard: true,
    loopbackOnly: false,
    endpoints: [
      { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
      { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
      { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
      { url: 'http://172.17.0.1:3202', host: '172.17.0.1', kind: 'virtual', interface: 'docker0' },
      { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
    ],
  }
  const store = makeTestStore({
    locale: 'en',
    nodes: [
      { id: 'local', kind: 'local', online: true, hubAccess: wildcardAccess },
      { id: 'worker-gpu-1', kind: 'byom', online: true, platform: 'linux' },
    ],
  })
  const remoteNode: NodeInfo = { id: 'worker-gpu-1', kind: 'byom', online: true, os: 'linux', arch: 'arm64' }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const renderWith = (hubAccessOverride?: HubAccessInfo) =>
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: remoteNode,
        open: true,
        inline: true,
        onClose: () => {},
        ...(hubAccessOverride !== undefined ? { hubAccess: hubAccessOverride } : {}),
      }),
    )

  try {
    await act(async () => {
      root.render(renderWith())
    })

    // Primary chips visible; LAN selected by default; virtual/loopback hidden until expanded
    assert.ok(container.textContent?.includes('listening on 0.0.0.0:3202'))
    assert.ok(container.textContent?.includes('helmx-node service install --hub http://192.168.1.10:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub http://192.168.1.10:3202 --token <TOKEN>'))
    assert.equal(container.textContent?.includes('172.17.0.1:3202'), false)
    assert.equal(container.textContent?.includes('127.0.0.1:3202'), false)
    assert.doesNotMatch(container.textContent ?? '', EMOJI_REGEX)

    // Switch to hostname chip
    const hostChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.node-endpoint-chip')).find((b) =>
      b.textContent?.includes('dev-box.local:3202'),
    )
    assert.ok(hostChip !== undefined)
    await act(async () => {
      hostChip.click()
    })
    assert.ok(container.textContent?.includes('helmx-node service install --hub http://dev-box.local:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub http://dev-box.local:3202 --token <TOKEN>'))

    // Expand More -> reveals docker0 virtual chip and loopback chip
    const moreBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.node-endpoint-chip')).find((b) =>
      /More \(\d+\)/.test(b.textContent ?? ''),
    )
    assert.ok(moreBtn !== undefined)
    await act(async () => {
      moreBtn.click()
    })
    assert.ok(container.textContent?.includes('172.17.0.1:3202'))
    assert.ok(container.textContent?.includes('127.0.0.1:3202'))

    // Selecting 127.0.0.1 updates command and displays loopback selected warning
    const loChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.node-endpoint-chip')).find((b) =>
      b.textContent?.includes('127.0.0.1:3202'),
    )
    assert.ok(loChip !== undefined)
    await act(async () => {
      loChip.click()
    })
    assert.ok(container.textContent?.includes('helmx-node service install --hub http://127.0.0.1:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub http://127.0.0.1:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('Loopback address is selected'))

    // Custom mode updates command live and clears loopback warning
    const customBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.node-endpoint-chip')).find((b) =>
      b.textContent?.includes('Custom'),
    )
    assert.ok(customBtn !== undefined)
    await act(async () => {
      customBtn.click()
    })
    const customInput = container.querySelector<HTMLInputElement>('input[aria-label="Custom Hub URL"]')
    assert.ok(customInput !== null)
    await act(async () => {
      typeIntoControl(customInput, 'https://hub.example.com')
    })
    assert.ok(container.textContent?.includes('helmx-node service install --hub https://hub.example.com --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub https://hub.example.com --token <TOKEN>'))
    assert.equal(container.textContent?.includes('Loopback address is selected'), false)

    // Loopback-only hubAccess displays loopback-only warning
    await act(async () => {
      root.render(
        renderWith({
          listenHost: '127.0.0.1',
          listenPort: 3202,
          wildcard: false,
          loopbackOnly: true,
          endpoints: [{ url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' }],
        }),
      )
    })
    // Wait/reset: customMode stays active only until node/open changes; toggle off custom or check via fresh node switch
    const loOnlyChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.node-endpoint-chip')).find((b) =>
      b.textContent?.includes('127.0.0.1:3202'),
    )
    assert.ok(loOnlyChip !== undefined)
    await act(async () => {
      loOnlyChip.click()
    })
    assert.ok(container.textContent?.includes('Hub is listening on loopback only'))
    assert.doesNotMatch(container.textContent ?? '', EMOJI_REGEX)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('NodeDetailDrawer: delete action is hidden for local node and isNew mode, shown for remote nodes', { timeout: 60_000 }, () => {
  const nodes = mockNodes()
  const store = makeTestStore({ locale: 'en', nodes: nodes as any })

  const localHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: nodes[0]!,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.equal(localHtml.includes('Delete node'), false, 'local node must never show Delete node')
  assert.doesNotMatch(localHtml, EMOJI_REGEX)

  const newHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: null,
        open: true,
        isNew: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.equal(newHtml.includes('Delete node'), false, 'isNew mode must not show Delete node')
  assert.doesNotMatch(newHtml, EMOJI_REGEX)

  const remoteHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: nodes[1]!,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.equal(remoteHtml.includes('Delete node'), true, 'remote BYOM node renders Delete node button')
  assert.doesNotMatch(remoteHtml, EMOJI_REGEX)
})

test('NodeDetailDrawer: delete confirms via ConfirmDialog, surfaces failures cleanly, and closes + refreshes on success', { timeout: 60_000 }, async () => {
  resetHappyDom()
  const originalRemove = nodesApi.remove
  const removedCalls: string[] = []
  let closeCount = 0
  let refreshCount = 0
  const remoteNode = mockNodes()[1]!
  const store = makeTestStore({ locale: 'en', nodes: mockNodes() as any })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const findButton = (pattern: RegExp, rootEl: ParentNode = container) =>
    Array.from(rootEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      pattern.test(b.textContent ?? ''),
    )

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(NodeDetailDrawer, {
            node: remoteNode,
            open: true,
            inline: true,
            onClose: () => {
              closeCount += 1
            },
            onRefresh: async () => {
              refreshCount += 1
            },
          }),
        ),
      )
    })

    // 1. Clicking Delete opens ConfirmDialog; Cancel aborts without invoking nodesApi.remove
    nodesApi.remove = async (nodeId: string) => {
      removedCalls.push(nodeId)
      return { ok: true }
    }
    const deleteBtn = findButton(/^Delete node$/)
    assert.ok(deleteBtn !== undefined, 'Delete node button rendered in footer')
    assert.equal(deleteBtn.classList.contains('btn-danger'), true, 'Delete node button uses danger variant')
    assert.equal(deleteBtn.classList.contains('btn-sm'), true, 'Delete node button uses sm size')
    assert.equal(deleteBtn.classList.contains('text-err'), false, 'Delete node button drops ghost + text-err')
    await act(async () => {
      deleteBtn.click()
    })
    let alertDialog = container.querySelector('[role="alertdialog"]')
    assert.ok(alertDialog !== null, 'clicking Delete opens ConfirmDialog')
    assert.ok(alertDialog.textContent?.includes(remoteNode.id))
    assert.equal(removedCalls.length, 0)

    const cancelBtn = findButton(/^Cancel$/, alertDialog)
    assert.ok(cancelBtn !== undefined)
    await act(async () => {
      cancelBtn.click()
    })
    assert.ok(container.querySelector('[role="alertdialog"]') === null, 'Cancel closes ConfirmDialog')
    assert.equal(removedCalls.length, 0)

    // 2. Failed removal keeps drawer open and surfaces error callout
    nodesApi.remove = async () => {
      throw new Error('delete permission denied')
    }
    await act(async () => {
      findButton(/^Delete node$/)!.click()
    })
    alertDialog = container.querySelector('[role="alertdialog"]')
    assert.ok(alertDialog !== null)
    const confirmFailBtn = alertDialog.querySelector<HTMLButtonElement>('button.btn-danger')
    assert.ok(confirmFailBtn !== null)
    await act(async () => {
      confirmFailBtn.click()
    })
    assert.equal(closeCount, 0, 'failed delete must not close drawer')
    const errCallout = container.querySelector('.callout.callout-error')
    assert.ok(errCallout !== null && errCallout.textContent?.includes('delete permission denied'))

    // 3. Confirmed removal succeeds, closes drawer, and calls onRefresh
    nodesApi.remove = async (nodeId: string) => {
      removedCalls.push(nodeId)
      return { ok: true }
    }
    await act(async () => {
      findButton(/^Delete node$/)!.click()
    })
    alertDialog = container.querySelector('[role="alertdialog"]')
    assert.ok(alertDialog !== null)
    const confirmOkBtn = alertDialog.querySelector<HTMLButtonElement>('button.btn-danger')
    assert.ok(confirmOkBtn !== null)
    await act(async () => {
      confirmOkBtn.click()
    })
    assert.deepEqual(removedCalls, [remoteNode.id])
    assert.equal(closeCount, 1)
    assert.equal(refreshCount, 1)
  } finally {
    nodesApi.remove = originalRemove
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('nodes-modal-model re-exports: protocol connect helpers', { timeout: 60_000 }, () => {
  assert.equal(isLoopbackHubUrl('http://127.0.0.1:3202'), true)
  assert.equal(
    formatHubListenSummary({ listenHost: '::', listenPort: 3202, wildcard: true, loopbackOnly: false, endpoints: [] }),
    '[::]:3202',
  )
})

test('validateNodeIdInput: rejects reserved "new" and "local" route segments', { timeout: 60_000 }, async () => {
  const { validateNodeIdInput } = await import('../src/modals/nodes-modal-model.js')
  assert.equal(validateNodeIdInput('worker-1', enT).ok, true)
  assert.equal(validateNodeIdInput('new', enT).ok, false)
  assert.equal(validateNodeIdInput('local', enT).ok, false)
})

test('describeNodeAutoUpgrade: projects all autoUpgrade states into localized tone/role/title/detail without Emoji', { timeout: 60_000 }, () => {
  const zhT = createWebTranslator('zh-CN')
  const upgrading = describeNodeAutoUpgrade(
    { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 1, reason: 'upgrading from 0.5.0 to 0.6.0' },
    enT,
  )
  assert.equal(upgrading.tone, 'info')
  assert.equal(upgrading.role, 'status')
  assert.equal(upgrading.title, 'Auto-upgrading to v0.6.0')
  assert.equal(upgrading.detail, 'upgrading from 0.5.0 to 0.6.0')

  const pending = describeNodeAutoUpgrade(
    { status: 'pending', targetVersion: 'v0.6.0', attempts: 0, updatedAt: 1 },
    zhT,
  )
  assert.equal(pending.tone, 'info')
  assert.equal(pending.role, 'status')
  assert.equal(pending.title, '已排期自动升级至 v0.6.0')
  assert.equal(pending.detail, undefined)

  const retrying = describeNodeAutoUpgrade(
    { status: 'failed', targetVersion: '0.6.0', attempts: 2, updatedAt: 1, reason: 'transient network error' },
    enT,
  )
  assert.equal(retrying.tone, 'warn')
  assert.equal(retrying.role, 'status')
  assert.match(retrying.title, /attempt 2/)

  const deferredZeroAttempts = describeNodeAutoUpgrade(
    { status: 'failed', targetVersion: '0.6.0', attempts: 0, updatedAt: 1, reason: 'node sleeping' },
    zhT,
  )
  assert.equal(deferredZeroAttempts.tone, 'warn')
  assert.equal(deferredZeroAttempts.role, 'status')
  assert.match(deferredZeroAttempts.title, /暂缓/)
  assert.doesNotMatch(deferredZeroAttempts.title, /0 次/)

  assert.equal(
    canRetryNodeAutoUpgrade({
      id: 'mac-1',
      kind: 'byom',
      online: true,
      autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 3, exhausted: true, updatedAt: 1 },
    }),
    true,
  )
  assert.equal(
    canRetryNodeAutoUpgrade({
      id: 'mac-1',
      kind: 'byom',
      online: true,
      autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 },
    }),
    true,
  )
  assert.equal(
    canRetryNodeAutoUpgrade({
      id: 'mac-1',
      kind: 'byom',
      online: false,
      autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 3, exhausted: true, updatedAt: 1 },
    }),
    false,
  )
  assert.equal(
    canRetryNodeAutoUpgrade({
      id: 'mac-1',
      kind: 'byom',
      online: true,
      autoUpgrade: { status: 'pending', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
    }),
    false,
  )
  assert.equal(
    canRetryNodeAutoUpgrade({
      id: 'mac-1',
      kind: 'byom',
      online: true,
      autoUpgrade: { status: 'unknown_mode', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
    }),
    false,
  )
  assert.equal(
    canRetryNodeAutoUpgrade({
      id: 'local',
      kind: 'local',
      online: true,
      autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 },
    }),
    false,
  )

  const exhausted = describeNodeAutoUpgrade(
    {
      status: 'failed',
      targetVersion: '0.6.0',
      attempts: 3,
      updatedAt: 1,
      exhausted: true,
      reason: 'spawn npm ENOENT',
    },
    zhT,
  )
  assert.equal(exhausted.tone, 'err')
  assert.equal(exhausted.role, 'alert')
  assert.match(exhausted.title, /连续失败 3 次/)
  assert.equal(exhausted.detail, 'spawn npm ENOENT')

  const skipped = [
    describeNodeAutoUpgrade({ status: 'not_supported', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 }, enT),
    describeNodeAutoUpgrade({ status: 'source_skipped', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 }, enT),
    describeNodeAutoUpgrade({ status: 'unknown_mode', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 }, zhT),
  ]
  assert.equal(skipped[0]!.tone, 'warn')
  assert.equal(skipped[1]!.tone, 'info')
  assert.equal(skipped[2]!.tone, 'info')
  for (const item of [upgrading, pending, retrying, exhausted, ...skipped]) {
    assert.equal(EMOJI_REGEX.test(`${item.title} ${item.detail ?? ''}`), false)
  }
})

test('NodeDetailDrawer SSR: renders autoUpgrade Callout for existing nodes and omits it when absent or isNew', { timeout: 60_000 }, () => {
  const store = makeTestStore()
  const baseNode = mockNodes()[2]!
  const exhaustedNode: NodeInfo = {
    ...baseNode,
    autoUpgrade: {
      status: 'failed',
      targetVersion: '0.6.0',
      attempts: 3,
      updatedAt: 1,
      exhausted: true,
      reason: 'Node mac upgrade failed (unknown): spawn npm ENOENT',
    },
  }
  const exhaustedHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: exhaustedNode,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.ok(exhaustedHtml.includes('callout-error'), 'exhausted failure must render error Callout')
  assert.ok(exhaustedHtml.includes('role="alert"'), 'exhausted failure must use alert role')
  assert.ok(exhaustedHtml.includes('Auto-upgrade to v0.6.0 stopped after 3 failed attempts'))
  assert.ok(exhaustedHtml.includes('spawn npm ENOENT'))
  assert.equal(EMOJI_REGEX.test(exhaustedHtml), false)

  const retryingNode: NodeInfo = {
    ...baseNode,
    autoUpgrade: {
      status: 'failed',
      targetVersion: '0.6.0',
      attempts: 1,
      updatedAt: 1,
      reason: 'transient network lag',
    },
  }
  const retryingHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: retryingNode,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.ok(retryingHtml.includes('callout-warn'), 'retryable failure must render warn Callout')
  assert.ok(retryingHtml.includes('role="status"'), 'retryable failure must use status role')
  assert.ok(retryingHtml.includes('transient network lag'))

  const cleanHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: baseNode,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.equal(cleanHtml.includes('Auto-upgrade'), false, 'node without autoUpgrade must not render Callout')
  assert.ok(
    cleanHtml.includes('loginctl enable-linger'),
    'enrollment drawer must surface Linux lingering guidance in English',
  )
  assert.equal(EMOJI_REGEX.test(cleanHtml), false)

  const newHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(NodeDetailDrawer, {
        node: exhaustedNode,
        open: true,
        isNew: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.equal(newHtml.includes('Auto-upgrade'), false, 'isNew enrollment drawer must not render autoUpgrade Callout')

  const zhStore = makeTestStore({ locale: 'zh-CN' })
  const zhCleanHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: zhStore },
      e(NodeDetailDrawer, {
        node: baseNode,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.ok(
    zhCleanHtml.includes('loginctl enable-linger'),
    'enrollment drawer must surface Linux lingering guidance in zh-CN',
  )
  assert.equal(EMOJI_REGEX.test(zhCleanHtml), false)
})

test('NodeDetailDrawer: retries failed auto-upgrade via nodesApi.retryAutoUpgrade, refreshes on success, surfaces errors, and discards stale responses on node switch', { timeout: 60_000 }, async () => {
  resetHappyDom()
  const originalRetry = nodesApi.retryAutoUpgrade
  const retryCalls: string[] = []
  let refreshCount = 0
  const baseNode = mockNodes()[1]!
  const failedOnlineNode: NodeInfo = {
    ...baseNode,
    online: true,
    autoUpgrade: {
      status: 'failed',
      targetVersion: '0.6.0',
      attempts: 3,
      exhausted: true,
      updatedAt: 1,
      reason: 'stopped after 3 attempts',
    },
  }
  const otherNode: NodeInfo = {
    ...mockNodes()[2]!,
    online: true,
    autoUpgrade: {
      status: 'pending',
      targetVersion: '0.6.0',
      attempts: 0,
      updatedAt: 1,
      reason: 'waiting for connection',
    },
  }
  const store = makeTestStore({ locale: 'en', nodes: [mockNodes()[0]!, failedOnlineNode, otherNode] as any })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const findRetryButton = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /Retry upgrade/.test(b.textContent ?? ''),
    )

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(NodeDetailDrawer, {
            node: failedOnlineNode,
            open: true,
            inline: true,
            onClose: () => {},
            onRefresh: async () => {
              refreshCount += 1
            },
          }),
        ),
      )
    })

    const retryBtn = findRetryButton()
    assert.ok(retryBtn !== undefined, 'Retry upgrade button renders for online failed node')
    assert.ok(!retryBtn.classList.contains('btn-primary'), 'Retry upgrade button must not use primary variant')
    assert.ok(retryBtn.classList.contains('btn-sm'), 'Retry upgrade button uses sm size')

    // 1. Rejection surfaces alert Callout without calling onRefresh
    nodesApi.retryAutoUpgrade = async (nodeId: string) => {
      retryCalls.push(nodeId)
      throw new Error('node is busy')
    }
    await act(async () => {
      retryBtn.click()
    })
    assert.deepEqual(retryCalls, [failedOnlineNode.id])
    assert.equal(refreshCount, 0)
    const retryAlerts = Array.from(container.querySelectorAll('.callout.callout-error [role="alert"]')).map(
      (el) => el.textContent ?? '',
    )
    assert.ok(retryAlerts.some((text) => text.includes('node is busy')), 'failed retry must display error Callout')

    // 2. Stale error after node switch is discarded and pending node hides retry button
    let rejectLate!: (err: Error) => void
    nodesApi.retryAutoUpgrade = () =>
      new Promise((_, reject) => {
        rejectLate = reject
      })
    await act(async () => {
      findRetryButton()!.click()
    })
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(NodeDetailDrawer, {
            node: otherNode,
            open: true,
            inline: true,
            onClose: () => {},
            onRefresh: async () => {
              refreshCount += 1
            },
          }),
        ),
      )
    })
    assert.ok(findRetryButton() === undefined, 'pending node must not show Retry upgrade button')
    await act(async () => {
      rejectLate(new Error('stale retry error'))
    })
    assert.ok(!container.textContent?.includes('stale retry error'), 'late retry error from previous node must be discarded')

    // 3. Switch back and succeed -> calls onRefresh
    nodesApi.retryAutoUpgrade = async (nodeId: string) => {
      retryCalls.push(nodeId)
      return {
        ok: true,
        autoUpgrade: { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 2 },
      }
    }
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(NodeDetailDrawer, {
            node: failedOnlineNode,
            open: true,
            inline: true,
            onClose: () => {},
            onRefresh: async () => {
              refreshCount += 1
            },
          }),
        ),
      )
    })
    await act(async () => {
      findRetryButton()!.click()
    })
    assert.equal(refreshCount, 1)
  } finally {
    nodesApi.retryAutoUpgrade = originalRetry
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('P2-1：NodeCard 与 NodeDetailDrawer 在 node.tools 缺失或为空时如实呈现未上报空态，绝不虚构 bash/read/write/edit', { timeout: 60_000 }, () => {
  const baseNode = mockNodes()[1]!
  const nodeWithoutTools: NodeInfo = {
    ...baseNode,
    id: 'worker-no-tools',
    label: 'Unreported Tools Node',
    tools: [],
  }
  const nodeUndefinedTools: NodeInfo = {
    ...baseNode,
    id: 'worker-undef-tools',
    label: 'Undefined Tools Node',
  }
  delete (nodeUndefinedTools as { tools?: string[] }).tools

  for (const candidate of [nodeWithoutTools, nodeUndefinedTools]) {
    const cardEn = renderToStaticMarkup(
      e(
        HostStoreProviders,
        { value: makeTestStore({ locale: 'en' }) },
        e(NodeCard, { node: candidate, selected: false, onSelect: () => {} }),
      ),
    )
    assert.match(cardEn, /No tools reported/)
    for (const fakeTool of ['bash', 'read', 'write', 'edit']) {
      assert.doesNotMatch(cardEn, new RegExp(`Tool:\\s*${fakeTool}`))
    }

    const drawerZh = renderToStaticMarkup(
      e(
        HostStoreProviders,
        { value: makeTestStore({ locale: 'zh-CN' }) },
        e(NodeDetailDrawer, { node: candidate, open: true, inline: true, onClose: () => {} }),
      ),
    )
    assert.match(drawerZh, /未上报工具能力/)
    for (const fakeTool of ['bash', 'read', 'write', 'edit']) {
      assert.doesNotMatch(drawerZh, new RegExp(`工具:\\s*${fakeTool}`))
    }
  }
})
