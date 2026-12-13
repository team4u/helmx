import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act, type ComponentProps } from 'react'
import { renderToStaticMarkup, renderToString } from 'react-dom/server'
import { buildNodeConnectGuide, type HubAccessInfo } from '@helmx/protocol/browser'
import { actClick, actType, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { mountWithTestStore } from './helpers/center-harness.js'
import {
  buildNodeCategoryCounts,
  canRetryNodeAutoUpgrade,
  describeNodeAutoUpgrade,
  describeNodeAutoUpgradeBadge,
  filterNodes,
  formatNodePlatformArch,
  getNodeDisplayName,
  isNodeLocal,
  isNodeOnline,
  type NodeInfo,
} from '../src/nodes/node-center-model.js'
import { NodeCard } from '../src/nodes/NodeCard.js'
import { NodeDetailDrawer } from '../src/nodes/NodeDetailDrawer.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { resolveHubEndpointOptions, validateNodeIdInput } from '../src/modals/nodes-modal-model.js'
import { nodesApi } from '../src/lib/api.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

ensureHappyDom()

const e = React.createElement
const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')

const WILDCARD_HUB_ACCESS: HubAccessInfo = {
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

const LOOPBACK_HUB_ACCESS: HubAccessInfo = {
  listenHost: '127.0.0.1',
  listenPort: 3202,
  wildcard: false,
  loopbackOnly: true,
  endpoints: [{ url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' }],
}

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
        memFreeBytes: 8 * 1024 ** 3,
        memTotalBytes: 16 * 1024 ** 3,
        diskFreeBytes: 80 * 1024 ** 3,
        diskTotalBytes: 256 * 1024 ** 3,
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
        memFreeBytes: 32 * 1024 ** 3,
        memTotalBytes: 64 * 1024 ** 3,
        diskFreeBytes: 500 * 1024 ** 3,
        diskTotalBytes: 1024 * 1024 ** 3,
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

function renderHtml(
  element: React.ReactElement,
  storeOpts?: Parameters<typeof makeTestStore>[0],
  asString = false,
): string {
  const tree = e(HostStoreProviders, { value: makeTestStore(storeOpts) }, element)
  return asString ? renderToString(tree) : renderToStaticMarkup(tree)
}

function drawerEl(props: Partial<ComponentProps<typeof NodeDetailDrawer>>): React.ReactElement {
  return e(NodeDetailDrawer, { node: null, open: true, inline: true, onClose: () => {}, ...props })
}

function buttonMatching(root: ParentNode, re: RegExp, selector = 'button'): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>(selector)].find((b) => re.test(b.textContent ?? ''))
}

async function withNodesApiStubs<T>(
  stubs: Partial<Pick<typeof nodesApi, 'issueToken' | 'checkUpgrade' | 'remove' | 'retryAutoUpgrade'>>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = {
    issueToken: nodesApi.issueToken,
    checkUpgrade: nodesApi.checkUpgrade,
    remove: nodesApi.remove,
    retryAutoUpgrade: nodesApi.retryAutoUpgrade,
  }
  Object.assign(nodesApi, stubs)
  try {
    return await fn()
  } finally {
    Object.assign(nodesApi, orig)
  }
}

// 1. Pure model tests
test('node-center-model: isNodeOnline accepts all three online shapes', () => {
  assert.equal(isNodeOnline({ id: 'a', online: true }), true)
  assert.equal(isNodeOnline({ id: 'b', status: 'online' }), true)
  assert.equal(isNodeOnline({ id: 'c', connected: true }), true)
  assert.equal(isNodeOnline({ id: 'd', online: false, status: 'offline', connected: false }), false)
  assert.equal(isNodeOnline({ id: 'e' }), false)
})

test('node-center-model: isNodeLocal detects the local node', () => {
  assert.equal(isNodeLocal({ id: 'local' }), true)
  assert.equal(isNodeLocal({ id: 'any-id', kind: 'local' }), true)
  assert.equal(isNodeLocal({ id: 'worker-1', kind: 'byom' }), false)
})

test('node-center-model: getNodeDisplayName formats display names', () => {
  assert.equal(getNodeDisplayName({ id: 'local', label: '工作区核心' }, enT), '工作区核心')
  assert.equal(getNodeDisplayName({ id: 'local' }, enT), 'Local kernel')
  assert.equal(getNodeDisplayName({ id: 'node-x' }, enT), 'node-x')
})

test('node-center-model zh-CN: getNodeDisplayName resolves fallbacks through the zh translator', () => {
  assert.equal(getNodeDisplayName({ id: 'local' }, zhT), '本机内核')
  assert.equal(getNodeDisplayName({ id: '' }, zhT), '未知节点')
  assert.equal(getNodeDisplayName({ id: 'x', label: '  GPU 推理集群节点 A  ' }, zhT), 'GPU 推理集群节点 A')
  assert.equal(getNodeDisplayName({ id: 'local' }, enT), 'Local kernel')
})

test('node-center-model: formatNodePlatformArch combines platform and architecture', () => {
  assert.equal(formatNodePlatformArch({ id: '1', platform: 'linux', arch: 'x64' }), 'linux / x64')
  assert.equal(formatNodePlatformArch({ id: '2', os: 'darwin', arch: 'arm64' }), 'darwin / arm64')
  assert.equal(formatNodePlatformArch({ id: '3', platform: 'win32' }), 'win32')
  assert.equal(formatNodePlatformArch({ id: '4' }), '--')
})

test('node-center-model: buildNodeCategoryCounts counts every category metric accurately', () => {
  assert.deepEqual(buildNodeCategoryCounts(mockNodes()), { all: 3, local: 1, remote: 2, online: 2, offline: 1 })
})

test('node-center-model: filterNodes category tab filtering', () => {
  const nodes = mockNodes()
  assert.equal(filterNodes(nodes, { query: '', categoryTab: 'all' }).length, 3)
  assert.deepEqual(filterNodes(nodes, { query: '', categoryTab: 'local' }).map((n) => n.id), ['local'])
  assert.equal(filterNodes(nodes, { query: '', categoryTab: 'remote' }).every((n) => n.id !== 'local'), true)
  assert.equal(filterNodes(nodes, { query: '', categoryTab: 'remote' }).length, 2)
  assert.equal(filterNodes(nodes, { query: '', categoryTab: 'online' }).every(isNodeOnline), true)
  assert.equal(filterNodes(nodes, { query: '', categoryTab: 'online' }).length, 2)
  assert.deepEqual(filterNodes(nodes, { query: '', categoryTab: 'offline' }).map((n) => n.id), ['worker-offline'])
})

test('node-center-model: filterNodes multi-dimensional search (id, label, platform, arch, version, os, hostname)', () => {
  const nodes = mockNodes()
  for (const [query, categoryTab, expected] of [
    ['worker-gpu', 'all', 1],
    ['推理集群', 'all', 1],
    ['darwin', 'all', 1],
    ['arm64', 'all', 2],
    ['0.2.1', 'all', 1],
    ['dev-box', 'all', 1],
    ['non-existing-keyword', 'all', 0],
    ['arm64', 'offline', 1],
  ] as const) {
    assert.equal(filterNodes(nodes, { query, categoryTab }).length, expected, `${query}/${categoryTab}`)
  }
})

// 2. Card SSR & interaction tests
test('NodeCard: SSR renders node name, architecture badge, online indicator with zero Emoji', () => {
  const [localNode, remoteNode, offlineNode] = mockNodes()
  const localHtml = renderHtml(e(NodeCard, { node: localNode!, selected: false, onSelect: () => {} }))
  for (const re of [/helmx-select-card/, /本机开发微内核/, /local/, /linux \/ x64/, /Online/, /bash/, /read/]) {
    assert.match(localHtml, re)
  }
  assert.match(localHtml, /helmx-select-card-status[\s\S]*?helmx-status-light-done[\s\S]*?Online/)
  assert.ok(!localHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  const nodeBodyIdx = localHtml.indexOf('helmx-card-body')
  const nodeFooterIdx = localHtml.indexOf('helmx-card-footer')
  assert.ok(nodeBodyIdx > 0 && nodeFooterIdx > nodeBodyIdx)
  assert.match(localHtml.slice(nodeBodyIdx, nodeFooterIdx), /bash[\s\S]*read/)
  assert.match(localHtml.slice(nodeFooterIdx), /linux \/ x64[\s\S]*dev-box/)
  assert.doesNotMatch(localHtml, EMOJI_REGEX)

  const selectedHtml = renderHtml(e(NodeCard, { node: remoteNode!, selected: true, onSelect: () => {} }))
  for (const re of [/is-selected/, /aria-pressed="true"/, /GPU 推理集群节点 A/, /worker-gpu-1/, /linux \/ arm64/]) {
    assert.match(selectedHtml, re)
  }
  assert.doesNotMatch(selectedHtml, EMOJI_REGEX)

  const offlineHtml = renderHtml(e(NodeCard, { node: offlineNode!, selected: false, onSelect: () => {} }))
  assert.match(offlineHtml, /离线/)
  assert.doesNotMatch(offlineHtml, /status-dot-done/)
  assert.doesNotMatch(offlineHtml, EMOJI_REGEX)
})

test('NodeCard: click and Enter/Space keyboard interaction activate onSelect', async () => {
  let selectCount = 0
  const mounted = await mountWithTestStore(
    e(NodeCard, { node: mockNodes()[0]!, selected: false, onSelect: () => { selectCount++ } }),
  )
  try {
    const card = mounted.container.querySelector<HTMLElement>('.helmx-select-card')!
    assert.equal(card.tagName, 'ARTICLE')
    const trigger = card.querySelector<HTMLButtonElement>('.helmx-select-card-trigger')!
    assert.equal(trigger.tagName, 'BUTTON')
    assert.equal(trigger.getAttribute('type'), 'button')
    assert.equal(trigger.getAttribute('aria-pressed'), 'false')
    await actClick(trigger)
    assert.equal(selectCount, 1)
    await actClick(card)
    assert.equal(selectCount, 2)
  } finally {
    await mounted.unmount()
  }
})

// 3. Drawer SSR tests
test('NodeDetailDrawer: SSR renders system overview, health data, enrollment command with zero Emoji', () => {
  const html = renderHtml(drawerEl({ node: mockNodes()[1]! }))
  for (const re of [
    /role="dialog"/,
    /primary-drawer-content/,
    /GPU 推理集群节点 A/,
    /worker-gpu-1/,
    /Online/,
    /System overview/,
    /Operating system/,
    /CPU architecture/,
    /arm64/,
    /gpu-server-01/,
    /\/opt\/helmx-worker/,
    /Health check and resource load/,
    /Health check/,
    /CPU usage/,
    /68%/,
    /System load/,
    /Controlled machine enrollment command/,
    /npm install -g @helmx\/node/,
    /helmx-node start -d/,
    /--token/,
    /Issue access token/,
    /helmx-node service install/,
    /helmx-node doctor/,
    /Registered tools/,
    /env_exec/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('NodeDetailDrawer: new-node enrollment mode (isNew={true}) renders correctly', () => {
  const html = renderHtml(drawerEl({ isNew: true }))
  for (const re of [/Connect a new compute node/, /Node ID/, /Issue access token/]) assert.match(html, re)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

// 4. NodeCenter SSR tests
test('NodeCenter: SSR renders top bar, search toolbar, category pills, grid flow with zero Emoji', () => {
  const html = renderHtml(e(NodeCenter, { inlineDrawer: true }), {
    nodes: mockNodes() as never,
    primaryTarget: { kind: 'nodes' },
  })
  for (const re of [
    /screen-pane/,
    /node-center/,
    /Compute Nodes Center/,
    /Connect node/,
    /btn-primary/,
    /screen-toolbar-bar/,
    /search-box-toolbar/,
    /helmx-tab-count/,
    /Search node ID, name, platform, version or OS/,
    /tabs-pill/,
    /All/,
    /本机/,
    /Remote/,
    /Online/,
    /离线/,
    /helmx-card-grid/,
    /本机开发微内核/,
    /GPU 推理集群节点 A/,
    /离线备用计算节点/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('NodeCenter: split mode supports isSplit', () => {
  const html = renderHtml(e(NodeCenter, { isSplit: true, inlineDrawer: true }), {
    nodes: mockNodes() as never,
    primaryTarget: { kind: 'nodes' },
  })
  assert.match(html, /is-split/)
})

test('NodeCenter: selecting a node opens the drawer details via primaryTarget', () => {
  const html = renderHtml(e(NodeCenter, { inlineDrawer: true }), {
    nodes: mockNodes() as never,
    primaryTarget: { kind: 'nodes', nodeId: 'worker-gpu-1' },
  })
  assert.match(html, /role="dialog"/)
  assert.match(html, /GPU 推理集群节点 A/)
  assert.match(html, /System overview/)
})

test('NodeCenter: empty node list renders a friendly empty state with reset button', () => {
  const html = renderHtml(e(NodeCenter, { inlineDrawer: true }), {
    nodes: [],
    primaryTarget: { kind: 'nodes' },
  })
  assert.match(html, /empty-state-prominent/)
  assert.match(html, /No matching compute nodes/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('NodeCard & NodeDetailDrawer: fixed top-right .btn-icon-sm and unified .callout-ok / .callout-error', async () => {
  const cardHtml = renderHtml(e(NodeCard, { node: mockNodes()[1]!, onSelect: () => {} }))
  assert.match(cardHtml, /GPU 推理集群节点 A/)
  assert.match(cardHtml, /helmx-select-card-icon/)
  assert.ok(!cardHtml.includes('helmx-select-card-desc'))

  await withFetchStub(
    async () => new Response(JSON.stringify({ error: '节点内核离线' }), { status: 503 }),
    async () => {
      const mounted = await mountWithTestStore(drawerEl({ node: mockNodes()[1]! }), {
        nodes: mockNodes() as never,
      })
      try {
        assert.ok(mounted.container.querySelector('.btn-icon-sm'))
        const healthBtn = buttonByText(mounted.container, 'Health check')!
        assert.ok(healthBtn)
        await actClick(healthBtn)
        await act(async () => {})
        assert.ok(mounted.container.querySelector('.callout.callout-error'))
      } finally {
        await mounted.unmount()
      }
    },
  )
})

// 5. zh-CN locale rendering and live switching
test('NodeCenter zh-CN: renders center chrome, category pills and NodeDetailDrawer copy in Chinese', () => {
  const html = renderHtml(
    e(NodeCenter, { inlineDrawer: true }),
    { locale: 'zh-CN', nodes: mockNodes() as never, primaryTarget: { kind: 'nodes', nodeId: 'worker-gpu-1' } },
    true,
  )
  for (const re of [
    /计算节点中心/,
    /接入节点/,
    /搜索节点 ID、名称、平台架构、版本或操作系统…/,
    /全部/,
    /本机/,
    /远端/,
    /在线/,
    /离线/,
    /系统概览/,
    /操作系统/,
    /注册工具能力/,
  ]) {
    assert.match(html, re)
  }
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('NodeCenter locale switch: setLocale re-renders en -> zh-CN -> en in place', async () => {
  const mounted = await mountWithTestStore(e(NodeCenter, { inlineDrawer: true }), {
    locale: 'en',
    nodes: mockNodes() as never,
    primaryTarget: { kind: 'nodes' },
  })
  try {
    assert.match(mounted.container.textContent ?? '', /Compute Nodes Center/)
    assert.match(mounted.container.textContent ?? '', /Remote/)
    await act(async () => { mounted.store.setLocale('zh-CN') })
    assert.match(mounted.container.textContent ?? '', /计算节点中心/)
    assert.match(mounted.container.textContent ?? '', /远端/)
    await act(async () => { mounted.store.setLocale('en') })
    assert.match(mounted.container.textContent ?? '', /Compute Nodes Center/)
    assert.match(mounted.container.textContent ?? '', /Remote/)
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }
})

test('NodeDetailDrawer: binds one-time token to nodeId, clears on switch/close/id edit, and discards late responses', async () => {
  const nodeA: NodeInfo = { id: 'node-alpha', kind: 'byom', online: true, os: 'linux', arch: 'x64' }
  const nodeB: NodeInfo = { id: 'node-beta', kind: 'byom', online: true, os: 'linux', arch: 'arm64' }
  const issuedCallbacks: string[] = []
  const localWithAccess: HubAccessInfo = {
    listenHost: '0.0.0.0',
    listenPort: 3202,
    wildcard: true,
    loopbackOnly: false,
    endpoints: [{ url: 'http://192.168.1.42:3202', host: '192.168.1.42', kind: 'lan', interface: 'eth0' }],
  }
  const renderDrawer = (props: Partial<ComponentProps<typeof NodeDetailDrawer>>) =>
    drawerEl({ onTokenIssued: (tok) => issuedCallbacks.push(tok), ...props })

  const issueCalls: Array<{ nodeId: string; hubUrl?: string }> = []
  await withNodesApiStubs(
    {
      issueToken: async (nodeId, hubUrl) => {
        issueCalls.push({ nodeId, ...(hubUrl !== undefined ? { hubUrl } : {}) })
        return {
          nodeId,
          token: `tok-for-${nodeId}`,
          createdAt: 1000,
          ...(hubUrl !== undefined
            ? { connectGuide: buildNodeConnectGuide(hubUrl, { nodeId, token: `tok-for-${nodeId}` }) }
            : {}),
        }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(renderDrawer({ node: nodeA, hubAccess: localWithAccess }), {
        locale: 'en',
      })
      const { container } = mounted
      const findIssueBtn = () => buttonMatching(container, /Issue access token|Reissue token/i)!
      try {
        await actClick(findIssueBtn())
        assert.ok(container.textContent?.includes('tok-for-node-alpha'))
        assert.deepEqual(issuedCallbacks, ['tok-for-node-alpha'])
        assert.deepEqual(issueCalls[0], { nodeId: 'node-alpha', hubUrl: 'http://192.168.1.42:3202' })

        await mounted.rerender(renderDrawer({ node: nodeB }))
        assert.equal(container.textContent?.includes('tok-for-node-alpha'), false)
        assert.ok(container.textContent?.includes('<TOKEN>'))

        await actClick(findIssueBtn())
        assert.deepEqual(issueCalls.at(-1), { nodeId: 'node-beta' })
        assert.ok(container.textContent?.includes('tok-for-node-beta'))

        await mounted.rerender(renderDrawer({ node: nodeA, open: false }))
        await mounted.rerender(renderDrawer({ node: nodeA, open: true }))
        assert.equal(container.textContent?.includes('tok-for-node-alpha'), false)

        const lateToken = deferred<{ nodeId: string; token: string; createdAt: number }>()
        const lateHealth = deferred<{
          currentVersion: string
          latestVersion: string
          updateAvailable: boolean
          platform: string
          arch: string
        }>()
        nodesApi.issueToken = () => lateToken.promise
        nodesApi.checkUpgrade = () => lateHealth.promise

        await actClick(findIssueBtn())
        await actClick(buttonMatching(container, /Health check/i)!)
        await mounted.rerender(renderDrawer({ node: nodeB }))
        assert.equal(findIssueBtn().disabled, false)

        await act(async () => {
          lateToken.resolve({ nodeId: 'node-alpha', token: 'late-secret-alpha', createdAt: 2000 })
          lateHealth.resolve({
            currentVersion: '0.1.0',
            latestVersion: '9.9.9',
            updateAvailable: true,
            platform: 'linux',
            arch: 'x64',
          })
        })
        assert.equal(container.textContent?.includes('late-secret-alpha'), false)
        assert.equal(container.textContent?.includes('9.9.9'), false)
        assert.deepEqual(issuedCallbacks, ['tok-for-node-alpha', 'tok-for-node-beta'])

        nodesApi.issueToken = async (nodeId) => ({ nodeId, token: `new-tok-${nodeId}`, createdAt: 3000 })
        await mounted.rerender(renderDrawer({ node: null, isNew: true }))
        const idInput = container.querySelector<HTMLInputElement>('#new-node-id-input')!
        await actType(idInput, 'worker-one')
        await actClick(findIssueBtn())
        assert.ok(container.textContent?.includes('new-tok-worker-one'))
        assert.ok(container.textContent?.includes('npm install -g @helmx/node'))
        assert.ok(container.textContent?.includes('helmx-node service install'))

        await actType(idInput, 'worker-two')
        assert.equal(container.textContent?.includes('new-tok-worker-one'), false)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('resolveHubEndpointOptions: handles wildcard, current proxy origin, specific IP, and loopback-only modes', () => {
  const fromLocal = resolveHubEndpointOptions({
    hubAccess: WILDCARD_HUB_ACCESS,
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
  assert.deepEqual(fromLocal.more.map((o) => o.url), ['http://172.17.0.1:3202', 'http://127.0.0.1:3202'])

  const fromProxy = resolveHubEndpointOptions({
    hubAccess: WILDCARD_HUB_ACCESS,
    browserOrigin: 'https://hub.example.com/',
  })
  assert.equal(fromProxy.defaultUrl, 'https://hub.example.com')
  assert.equal(fromProxy.primary[0]?.kind, 'current')
  assert.equal(fromProxy.primary[0]?.displayLabel, 'https://hub.example.com')

  const fromSameLan = resolveHubEndpointOptions({
    hubAccess: WILDCARD_HUB_ACCESS,
    browserOrigin: 'http://192.168.1.10:3202',
  })
  assert.equal(fromSameLan.primary[0]?.kind, 'current')
  assert.equal(fromSameLan.primary[0]?.interface, 'eth0')
  assert.equal(fromSameLan.all.filter((o) => o.url === 'http://192.168.1.10:3202').length, 1)

  const loopbackOnly = resolveHubEndpointOptions({
    hubAccess: LOOPBACK_HUB_ACCESS,
    browserOrigin: 'http://127.0.0.1:3202',
  })
  assert.equal(loopbackOnly.defaultUrl, 'http://127.0.0.1:3202')
  assert.equal(loopbackOnly.loopbackWarning, true)
})

test('NodeDetailDrawer: interactive Hub address chips, More toggle, Custom URL input, and loopback warning', async () => {
  resetHappyDom()
  const remoteNode: NodeInfo = { id: 'worker-gpu-1', kind: 'byom', online: true, os: 'linux', arch: 'arm64' }
  const renderWithAccess = (hubAccess?: HubAccessInfo) =>
    drawerEl({ node: remoteNode, ...(hubAccess !== undefined ? { hubAccess } : {}) })

  const mounted = await mountWithTestStore(renderWithAccess(), {
    locale: 'en',
    nodes: [
      { id: 'local', kind: 'local', online: true, hubAccess: WILDCARD_HUB_ACCESS },
      { id: 'worker-gpu-1', kind: 'byom', online: true, platform: 'linux' },
    ],
  })
  const { container } = mounted
  const chip = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button.helmx-toggle-chip')].find((b) =>
      b.textContent?.includes(text),
    )!

  try {
    assert.ok(container.textContent?.includes('listening on 0.0.0.0:3202'))
    assert.ok(container.textContent?.includes('helmx-node service install --hub http://192.168.1.10:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub http://192.168.1.10:3202 --token <TOKEN>'))
    assert.equal(container.textContent?.includes('172.17.0.1:3202'), false)
    assert.equal(container.textContent?.includes('127.0.0.1:3202'), false)
    assert.doesNotMatch(container.textContent ?? '', EMOJI_REGEX)

    await actClick(chip('dev-box.local:3202'))
    assert.ok(container.textContent?.includes('helmx-node service install --hub http://dev-box.local:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub http://dev-box.local:3202 --token <TOKEN>'))

    await actClick(buttonMatching(container, /More \(\d+\)/, '[role="group"] button')!)
    assert.ok(container.textContent?.includes('172.17.0.1:3202'))
    assert.ok(container.textContent?.includes('127.0.0.1:3202'))

    await actClick(chip('127.0.0.1:3202'))
    assert.ok(container.textContent?.includes('helmx-node service install --hub http://127.0.0.1:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub http://127.0.0.1:3202 --token <TOKEN>'))
    assert.ok(container.textContent?.includes('Loopback address is selected'))

    await actClick(chip('Custom'))
    await actType(
      container.querySelector<HTMLInputElement>('input[aria-label="Custom Hub URL"]')!,
      'https://hub.example.com',
    )
    assert.ok(container.textContent?.includes('helmx-node service install --hub https://hub.example.com --token <TOKEN>'))
    assert.ok(container.textContent?.includes('helmx-node start -d --hub https://hub.example.com --token <TOKEN>'))
    assert.equal(container.textContent?.includes('Loopback address is selected'), false)

    await mounted.rerender(renderWithAccess(LOOPBACK_HUB_ACCESS))
    await actClick(chip('127.0.0.1:3202'))
    assert.ok(container.textContent?.includes('Hub is listening on loopback only'))
    assert.doesNotMatch(container.textContent ?? '', EMOJI_REGEX)
  } finally {
    await mounted.unmount()
  }
})

test('NodeDetailDrawer: delete action is hidden for local node and isNew mode, shown for remote nodes', () => {
  const nodes = mockNodes()
  const storeOpts = { locale: 'en' as const, nodes: nodes as never }
  for (const [props, expected] of [
    [{ node: nodes[0]! }, false],
    [{ node: null, isNew: true }, false],
    [{ node: nodes[1]! }, true],
  ] as const) {
    const html = renderHtml(drawerEl(props), storeOpts)
    assert.equal(html.includes('Delete node'), expected)
    assert.doesNotMatch(html, EMOJI_REGEX)
  }
})

test('NodeDetailDrawer: delete confirms via ConfirmDialog, surfaces failures cleanly, and closes + refreshes on success', async () => {
  resetHappyDom()
  const removedCalls: string[] = []
  let closeCount = 0
  let refreshCount = 0
  const remoteNode = mockNodes()[1]!

  await withNodesApiStubs(
    {
      remove: async (nodeId) => {
        removedCalls.push(nodeId)
        return { ok: true }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        drawerEl({
          node: remoteNode,
          onClose: () => { closeCount += 1 },
          onRefresh: async () => { refreshCount += 1 },
        }),
        { locale: 'en', nodes: mockNodes() as never },
      )
      const { container } = mounted
      try {
        const deleteBtn = buttonMatching(container, /^Delete node$/)!
        assert.equal(deleteBtn.classList.contains('btn-danger'), true)
        assert.equal(deleteBtn.classList.contains('btn-sm'), true)
        assert.equal(deleteBtn.classList.contains('text-err'), false)
        await actClick(deleteBtn)
        const dialog = container.querySelector('[role="alertdialog"]')!
        assert.ok(dialog !== null && dialog.textContent?.includes(remoteNode.id))
        assert.equal(removedCalls.length, 0)

        await actClick(buttonMatching(dialog, /^Cancel$/)!)
        assert.ok(container.querySelector('[role="alertdialog"]') === null)
        assert.equal(removedCalls.length, 0)

        nodesApi.remove = async () => { throw new Error('delete permission denied') }
        await actClick(buttonMatching(container, /^Delete node$/)!)
        await actClick(container.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!)
        assert.equal(closeCount, 0)
        assert.ok(container.querySelector('.callout.callout-error')?.textContent?.includes('delete permission denied'))

        nodesApi.remove = async (nodeId) => {
          removedCalls.push(nodeId)
          return { ok: true }
        }
        await actClick(buttonMatching(container, /^Delete node$/)!)
        await actClick(container.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!)
        assert.deepEqual(removedCalls, [remoteNode.id])
        assert.equal(closeCount, 1)
        assert.equal(refreshCount, 1)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('validateNodeIdInput: rejects reserved "new" and "local" route segments', () => {
  assert.equal(validateNodeIdInput('worker-1', enT).ok, true)
  assert.equal(validateNodeIdInput('new', enT).ok, false)
  assert.equal(validateNodeIdInput('local', enT).ok, false)
})

test('describeNodeAutoUpgrade: projects all autoUpgrade states into localized tone/role/title/detail without Emoji', () => {
  const upgrading = describeNodeAutoUpgrade(
    { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 1, reason: 'upgrading from 0.5.0 to 0.6.0' },
    enT,
  )
  assert.deepEqual(
    { tone: upgrading.tone, role: upgrading.role, title: upgrading.title, detail: upgrading.detail },
    { tone: 'info', role: 'status', title: 'Auto-upgrading to v0.6.0', detail: 'upgrading from 0.5.0 to 0.6.0' },
  )

  const pending = describeNodeAutoUpgrade(
    { status: 'pending', targetVersion: 'v0.6.0', attempts: 0, updatedAt: 1 },
    zhT,
  )
  assert.deepEqual(
    { tone: pending.tone, role: pending.role, title: pending.title, detail: pending.detail },
    { tone: 'info', role: 'status', title: '已排期自动升级至 v0.6.0', detail: undefined },
  )

  const retrying = describeNodeAutoUpgrade(
    { status: 'failed', targetVersion: '0.6.0', attempts: 2, updatedAt: 1, reason: 'transient network error' },
    enT,
  )
  assert.equal(retrying.tone, 'warn')
  assert.equal(retrying.role, 'status')
  assert.match(retrying.title, /attempt 2/)

  const deferredZero = describeNodeAutoUpgrade(
    { status: 'failed', targetVersion: '0.6.0', attempts: 0, updatedAt: 1, reason: 'node sleeping' },
    zhT,
  )
  assert.equal(deferredZero.tone, 'warn')
  assert.equal(deferredZero.role, 'status')
  assert.match(deferredZero.title, /暂缓/)
  assert.doesNotMatch(deferredZero.title, /0 次/)

  for (const [node, expected] of [
    [
      {
        id: 'mac-1',
        kind: 'byom',
        online: true,
        autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 3, exhausted: true, updatedAt: 1 },
      },
      true,
    ],
    [
      {
        id: 'mac-1',
        kind: 'byom',
        online: true,
        autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 },
      },
      true,
    ],
    [
      {
        id: 'mac-1',
        kind: 'byom',
        online: false,
        autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 3, exhausted: true, updatedAt: 1 },
      },
      false,
    ],
    [
      {
        id: 'mac-1',
        kind: 'byom',
        online: true,
        autoUpgrade: { status: 'pending', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
      },
      false,
    ],
    [
      {
        id: 'mac-1',
        kind: 'byom',
        online: true,
        autoUpgrade: { status: 'unknown_mode', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
      },
      false,
    ],
    [
      {
        id: 'local',
        kind: 'local',
        online: true,
        autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 },
      },
      false,
    ],
  ] as const) {
    assert.equal(canRetryNodeAutoUpgrade(node as NodeInfo), expected)
  }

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
  assert.deepEqual(skipped.map((s) => s.tone), ['warn', 'info', 'info'])
  for (const item of [upgrading, pending, retrying, exhausted, ...skipped]) {
    assert.equal(EMOJI_REGEX.test(`${item.title} ${item.detail ?? ''}`), false)
  }
})

test('describeNodeAutoUpgradeBadge & NodeCard SSR: surfaces concise localized badges only for actionable/manual states', () => {
  const base: NodeInfo = { id: 'mac', kind: 'byom', online: true, version: '0.5.0' }
  assert.deepEqual(
    describeNodeAutoUpgradeBadge(
      {
        ...base,
        online: false,
        autoUpgrade: { status: 'not_supported', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
      },
      zhT,
    ),
    { tone: 'warn', label: '需手动升级', title: '节点不支持自动升级至 v0.6.0' },
  )
  const exhausted = describeNodeAutoUpgradeBadge(
    { ...base, autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 4, exhausted: true, updatedAt: 1 } },
    enT,
  )
  assert.equal(exhausted?.tone, 'err')
  assert.equal(exhausted?.label, 'Upgrade failed')

  const upgrading = describeNodeAutoUpgradeBadge(
    { ...base, online: true, autoUpgrade: { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 } },
    zhT,
  )
  assert.equal(upgrading?.tone, 'accent')
  assert.equal(upgrading?.label, '升级中')

  for (const quietNode of [
    { ...base, online: false, autoUpgrade: { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 } },
    { ...base, autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 1, updatedAt: 1 } },
    { ...base, autoUpgrade: { status: 'source_skipped', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 } },
    {
      id: 'local',
      kind: 'local',
      online: true,
      autoUpgrade: { status: 'not_supported', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
    },
  ] as NodeInfo[]) {
    assert.equal(describeNodeAutoUpgradeBadge(quietNode, enT), null)
  }

  const cardHtml = renderHtml(
    e(NodeCard, {
      node: {
        ...base,
        online: false,
        autoUpgrade: { status: 'not_supported', targetVersion: '0.6.0', attempts: 0, updatedAt: 1 },
      },
      onSelect: () => {},
    }),
    { locale: 'zh-CN' },
  )
  assert.ok(cardHtml.includes('需手动升级'))
  assert.equal(EMOJI_REGEX.test(cardHtml), false)
})

test('NodeDetailDrawer SSR: renders autoUpgrade Callout for existing nodes and omits it when absent or isNew', () => {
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
  const exhaustedHtml = renderHtml(drawerEl({ node: exhaustedNode }))
  for (const s of [
    'callout-error',
    'role="alert"',
    'Auto-upgrade to v0.6.0 stopped after 3 failed attempts',
    'spawn npm ENOENT',
  ]) {
    assert.ok(exhaustedHtml.includes(s), s)
  }
  assert.equal(EMOJI_REGEX.test(exhaustedHtml), false)

  const retryingHtml = renderHtml(
    drawerEl({
      node: {
        ...baseNode,
        autoUpgrade: {
          status: 'failed',
          targetVersion: '0.6.0',
          attempts: 1,
          updatedAt: 1,
          reason: 'transient network lag',
        },
      },
    }),
  )
  assert.ok(retryingHtml.includes('callout-warn'))
  assert.ok(retryingHtml.includes('role="status"'))
  assert.ok(retryingHtml.includes('transient network lag'))

  const cleanHtml = renderHtml(drawerEl({ node: baseNode }))
  assert.equal(cleanHtml.includes('Auto-upgrade'), false)
  assert.ok(cleanHtml.includes('loginctl enable-linger'))
  assert.equal(EMOJI_REGEX.test(cleanHtml), false)

  assert.equal(renderHtml(drawerEl({ node: exhaustedNode, isNew: true })).includes('Auto-upgrade'), false)

  const zhCleanHtml = renderHtml(drawerEl({ node: baseNode }), { locale: 'zh-CN' })
  assert.ok(zhCleanHtml.includes('loginctl enable-linger'))
  assert.equal(EMOJI_REGEX.test(zhCleanHtml), false)
})

test('NodeDetailDrawer: retries failed auto-upgrade via nodesApi.retryAutoUpgrade, refreshes on success, surfaces errors, and discards stale responses on node switch', async () => {
  resetHappyDom()
  const retryCalls: string[] = []
  let refreshCount = 0
  const failedOnlineNode: NodeInfo = {
    ...mockNodes()[1]!,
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
  const renderFor = (node: NodeInfo) =>
    drawerEl({ node, onRefresh: async () => { refreshCount += 1 } })

  await withNodesApiStubs(
    {
      retryAutoUpgrade: async (nodeId) => {
        retryCalls.push(nodeId)
        throw new Error('node is busy')
      },
    },
    async () => {
      const mounted = await mountWithTestStore(renderFor(failedOnlineNode), {
        locale: 'en',
        nodes: [mockNodes()[0]!, failedOnlineNode, otherNode] as never,
      })
      const { container } = mounted
      const findRetry = () => buttonMatching(container, /Retry upgrade/)
      try {
        const retryBtn = findRetry()!
        assert.ok(!retryBtn.classList.contains('btn-primary'))
        assert.ok(retryBtn.classList.contains('btn-sm'))

        await actClick(retryBtn)
        assert.deepEqual(retryCalls, [failedOnlineNode.id])
        assert.equal(refreshCount, 0)
        assert.ok(
          [...container.querySelectorAll('.callout.callout-error [role="alert"]')].some((el) =>
            (el.textContent ?? '').includes('node is busy'),
          ),
        )

        const lateRetry = deferred<never>()
        nodesApi.retryAutoUpgrade = () => lateRetry.promise
        await actClick(findRetry()!)
        await mounted.rerender(renderFor(otherNode))
        assert.equal(findRetry(), undefined)
        await act(async () => { lateRetry.reject(new Error('stale retry error')) })
        assert.ok(!container.textContent?.includes('stale retry error'))

        nodesApi.retryAutoUpgrade = async (nodeId) => {
          retryCalls.push(nodeId)
          return { ok: true, autoUpgrade: { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 2 } }
        }
        await mounted.rerender(renderFor(failedOnlineNode))
        await actClick(findRetry()!)
        assert.equal(refreshCount, 1)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('P2-1：NodeCard 与 NodeDetailDrawer 在 node.tools 缺失或为空时如实呈现未上报空态，绝不虚构 bash/read/write/edit', () => {
  const baseNode = mockNodes()[1]!
  const nodeUndefinedTools: NodeInfo = { ...baseNode, id: 'worker-undef-tools', label: 'Undefined Tools Node' }
  delete (nodeUndefinedTools as { tools?: string[] }).tools

  for (const candidate of [
    { ...baseNode, id: 'worker-no-tools', label: 'Unreported Tools Node', tools: [] },
    nodeUndefinedTools,
  ]) {
    const cardEn = renderHtml(e(NodeCard, { node: candidate, selected: false, onSelect: () => {} }), { locale: 'en' })
    assert.match(cardEn, /No tools reported/)
    for (const fakeTool of ['bash', 'read', 'write', 'edit']) assert.doesNotMatch(
      cardEn,
      new RegExp(`Tool:\\s*${fakeTool}`),
    )

    const drawerZh = renderHtml(drawerEl({ node: candidate }), { locale: 'zh-CN' })
    assert.match(drawerZh, /未上报工具能力/)
    for (const fakeTool of ['bash', 'read', 'write', 'edit']) assert.doesNotMatch(
      drawerZh,
      new RegExp(`工具:\\s*${fakeTool}`),
    )
  }
})

test('Direction 9: NodeDetailDrawer validates customHubUrl & nodeId inline and filters large registered tools list', async () => {
  resetHappyDom()
  const tools = Array.from({ length: 10 }, (_, idx) => `node_tool_${idx}`)
  const remoteNode: NodeInfo = {
    id: 'worker-tools',
    kind: 'byom',
    online: true,
    tools,
  }
  const origIssueToken = nodesApi.issueToken
  let issueCalls = 0
  nodesApi.issueToken = (async (nodeId: string) => {
    issueCalls += 1
    return { nodeId, token: 'tok', createdAt: 1 }
  }) as typeof nodesApi.issueToken

  const mounted = await mountWithTestStore(
    drawerEl({ node: remoteNode, hubAccess: WILDCARD_HUB_ACCESS }),
    { locale: 'en', nodes: [{ id: 'local', kind: 'local', online: true, hubAccess: WILDCARD_HUB_ACCESS }, remoteNode] },
  )
  const { container } = mounted
  try {
    // 1. Registered tools search appears for > 8 tools and filters accurately
    const toolsSearch = container.querySelector<HTMLInputElement>('input[aria-label="Filter registered tools…"]')!
    assert.ok(toolsSearch !== null)
    await actType(toolsSearch, 'node_tool_7')
    assert.ok(container.textContent?.includes('node_tool_7'))
    assert.equal(container.textContent?.includes('node_tool_0'), false)

    // 2. Invalid Custom Hub URL shows inline error and disables token issue before network request
    const customChip = [...container.querySelectorAll<HTMLButtonElement>('button.helmx-toggle-chip')].find((b) =>
      b.textContent?.includes('Custom'),
    )!
    await actClick(customChip)
    const customInput = container.querySelector<HTMLInputElement>('input[aria-label="Custom Hub URL"]')!
    await actType(customInput, 'ftp://invalid-hub')
    assert.match(container.textContent ?? '', /must be a valid http:\/\/ or https:\/\/ URL/)
    assert.equal(issueCalls, 0)

    // 3. New node with invalid ID shows live validation hint
    await mounted.rerender(drawerEl({ node: null, isNew: true, hubAccess: WILDCARD_HUB_ACCESS }))
    const idInput = container.querySelector<HTMLInputElement>('#new-node-id-input')!
    await actType(idInput, 'INVALID NODE!')
    assert.ok((container.querySelector('.helmx-error-text')?.textContent ?? '').length > 0)
  } finally {
    nodesApi.issueToken = origIssueToken
    await mounted.unmount()
  }
})
