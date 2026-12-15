import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act, type ComponentProps } from 'react'
import { renderToStaticMarkup, renderToString } from 'react-dom/server'
import { buildNodeConnectGuide, type HubAccessInfo } from '@helmx/protocol/browser'
import { actClick, actType, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { mountWithTestStore, type MountedCenterHandle } from './helpers/center-harness.js'
import {
  buildNodeCategoryCounts, canRetryNodeAutoUpgrade, describeNodeAutoUpgrade, describeNodeAutoUpgradeBadge,
  filterNodes, formatNodePlatformArch, getNodeDisplayName, isNodeLocal, isNodeOnline, type NodeInfo,
} from '../src/nodes/node-center-model.js'
import { NodeCard } from '../src/nodes/NodeCard.js'
import { NodeDetailDrawer } from '../src/nodes/NodeDetailDrawer.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { resolveHubEndpointOptions, validateNodeIdInput } from '../src/modals/nodes-modal-model.js'
import { nodesApi } from '../src/lib/api.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

ensureHappyDom()

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')

const WILDCARD_HUB: HubAccessInfo = {
  listenHost: '0.0.0.0', listenPort: 3202, wildcard: true, loopbackOnly: false,
  endpoints: [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
    { url: 'http://172.17.0.1:3202', host: '172.17.0.1', kind: 'virtual', interface: 'docker0' },
    { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
  ],
}
const LOOPBACK_HUB: HubAccessInfo = {
  listenHost: '127.0.0.1', listenPort: 3202, wildcard: false, loopbackOnly: true,
  endpoints: [{ url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' }],
}

const G = 1024 ** 3
const mockNodes = (): Array<NodeInfo & { kind: 'local' | 'byom'; online: boolean }> => [
  {
    id: 'local', kind: 'local', label: '本机开发微内核', online: true, platform: 'linux', arch: 'x64', os: 'linux',
    version: '0.1.0', hostname: 'dev-box', cwd: '/root/code/helm', hubUrl: 'ipc:///tmp/helmx.sock', tools: ['bash', 'read', 'write', 'edit'],
    health: { collectedAt: Date.now(), uptimeSec: 86400, loadAvg: [0.45, 0.32, 0.28], cpuUsagePercent: 12, load1: 0.45, load5: 0.32, load15: 0.28, memFreeBytes: 8 * G, memTotalBytes: 16 * G, diskFreeBytes: 80 * G, diskTotalBytes: 256 * G },
  },
  {
    id: 'worker-gpu-1', kind: 'byom', label: 'GPU 推理集群节点 A', online: true, status: 'online', platform: 'linux', arch: 'arm64', os: 'linux',
    version: '0.2.1', hostname: 'gpu-server-01', cwd: '/opt/helmx-worker', hubUrl: 'http://192.168.1.100:3202', tools: ['bash', 'read', 'write', 'edit', 'env_exec'],
    health: { collectedAt: Date.now(), uptimeSec: 3600 * 72, loadAvg: [3.12, 2.85, 2.14], cpuUsagePercent: 68, load1: 3.12, load5: 2.85, load15: 2.14, memFreeBytes: 32 * G, memTotalBytes: 64 * G, diskFreeBytes: 500 * G, diskTotalBytes: 1024 * G },
  },
  {
    id: 'worker-offline', kind: 'byom', label: '离线备用计算节点', online: false, connected: false, status: 'offline',
    platform: 'darwin', arch: 'arm64', os: 'darwin', version: '0.1.8', hostname: 'mac-mini-m2', cwd: '/Users/admin/helmx', tools: ['bash', 'read'],
  },
]

const renderHtml = (el: React.ReactElement, storeOpts?: TestStoreOverrides, asString = false) => {
  const tree = e(HostStoreProviders, { value: makeTestStore(storeOpts) }, el)
  return asString ? renderToString(tree) : renderToStaticMarkup(tree)
}
const drawerEl = (props: Partial<ComponentProps<typeof NodeDetailDrawer>>) => e(NodeDetailDrawer, { node: null, open: true, inline: true, onClose: () => {}, ...props })
const buttonMatching = (root: ParentNode, re: RegExp, sel = 'button') => [...root.querySelectorAll<HTMLButtonElement>(sel)].find((b) => re.test(b.textContent ?? ''))
const assertHas = (text: string, patterns: ReadonlyArray<string | RegExp>) => {
  for (const p of patterns) typeof p === 'string' ? assert.ok(text.includes(p), `missing: ${p}`) : assert.match(text, p)
}
async function withMounted(el: React.ReactElement, opts: TestStoreOverrides, fn: (m: MountedCenterHandle) => Promise<void>) {
  const m = await mountWithTestStore(el, opts)
  try { await fn(m) } finally { await m.unmount() }
}
async function withNodesApiStubs<T>(stubs: Partial<Pick<typeof nodesApi, 'issueToken' | 'checkUpgrade' | 'remove' | 'retryAutoUpgrade'>>, fn: () => Promise<T>): Promise<T> {
  const orig = { issueToken: nodesApi.issueToken, checkUpgrade: nodesApi.checkUpgrade, remove: nodesApi.remove, retryAutoUpgrade: nodesApi.retryAutoUpgrade }
  Object.assign(nodesApi, stubs)
  try { return await fn() } finally { Object.assign(nodesApi, orig) }
}

// 1. Pure model tests

test('node-center-model, Hub endpoints, ID validation, and autoUpgrade projections', () => {
  for (const [node, online] of [
    [{ id: 'a', online: true }, true], [{ id: 'b', status: 'online' }, true], [{ id: 'c', connected: true }, true],
    [{ id: 'd', online: false, status: 'offline', connected: false }, false], [{ id: 'e' }, false],
  ] as const) assert.equal(isNodeOnline(node as NodeInfo), online)

  assert.deepEqual([isNodeLocal({ id: 'local' }), isNodeLocal({ id: 'any-id', kind: 'local' }), isNodeLocal({ id: 'worker-1', kind: 'byom' })], [true, true, false])
  assert.deepEqual(
    [getNodeDisplayName({ id: 'local', label: '工作区核心' }, enT), getNodeDisplayName({ id: 'local' }, enT), getNodeDisplayName({ id: 'node-x' }, enT), getNodeDisplayName({ id: 'local' }, zhT), getNodeDisplayName({ id: '' }, zhT), getNodeDisplayName({ id: 'x', label: '  GPU 推理集群节点 A  ' }, zhT)],
    ['工作区核心', 'Local kernel', 'node-x', '本机内核', '未知节点', 'GPU 推理集群节点 A'],
  )
  assert.deepEqual(
    [formatNodePlatformArch({ id: '1', platform: 'linux', arch: 'x64' }), formatNodePlatformArch({ id: '2', os: 'darwin', arch: 'arm64' }), formatNodePlatformArch({ id: '3', platform: 'win32' }), formatNodePlatformArch({ id: '4' })],
    ['linux / x64', 'darwin / arm64', 'win32', '--'],
  )

  const nodes = mockNodes()
  assert.deepEqual(buildNodeCategoryCounts(nodes), { all: 3, local: 1, remote: 2, online: 2, offline: 1 })
  assert.equal(filterNodes(nodes, { query: '', categoryTab: 'all' }).length, 3)
  assert.deepEqual(filterNodes(nodes, { query: '', categoryTab: 'local' }).map((n) => n.id), ['local'])
  assert.ok(filterNodes(nodes, { query: '', categoryTab: 'remote' }).every((n) => n.id !== 'local') && filterNodes(nodes, { query: '', categoryTab: 'remote' }).length === 2)
  assert.ok(filterNodes(nodes, { query: '', categoryTab: 'online' }).every(isNodeOnline) && filterNodes(nodes, { query: '', categoryTab: 'online' }).length === 2)
  assert.deepEqual(filterNodes(nodes, { query: '', categoryTab: 'offline' }).map((n) => n.id), ['worker-offline'])
  for (const [query, categoryTab, expected] of [
    ['worker-gpu', 'all', 1], ['推理集群', 'all', 1], ['darwin', 'all', 1], ['arm64', 'all', 2],
    ['0.2.1', 'all', 1], ['dev-box', 'all', 1], ['non-existing-keyword', 'all', 0], ['arm64', 'offline', 1],
  ] as const) assert.equal(filterNodes(nodes, { query, categoryTab }).length, expected, `${query}/${categoryTab}`)
  assert.deepEqual([validateNodeIdInput('worker-1', enT).ok, validateNodeIdInput('new', enT).ok, validateNodeIdInput('local', enT).ok], [true, false, false])

  const fromLocal = resolveHubEndpointOptions({ hubAccess: WILDCARD_HUB, browserOrigin: 'http://127.0.0.1:3202' })
  assert.deepEqual([fromLocal.defaultUrl, fromLocal.loopbackWarning, fromLocal.listenSummary], ['http://192.168.1.10:3202', false, '0.0.0.0:3202'])
  assert.deepEqual(fromLocal.primary.map((o) => o.url), ['http://192.168.1.10:3202', 'http://100.88.1.5:3202', 'http://dev-box.local:3202'])
  assert.deepEqual(fromLocal.more.map((o) => o.url), ['http://172.17.0.1:3202', 'http://127.0.0.1:3202'])
  const fromProxy = resolveHubEndpointOptions({ hubAccess: WILDCARD_HUB, browserOrigin: 'https://hub.example.com/' })
  assert.deepEqual([fromProxy.defaultUrl, fromProxy.primary[0]?.kind, fromProxy.primary[0]?.displayLabel], ['https://hub.example.com', 'current', 'https://hub.example.com'])
  const fromSameLan = resolveHubEndpointOptions({ hubAccess: WILDCARD_HUB, browserOrigin: 'http://192.168.1.10:3202' })
  assert.deepEqual([fromSameLan.primary[0]?.kind, fromSameLan.primary[0]?.interface, fromSameLan.all.filter((o) => o.url === 'http://192.168.1.10:3202').length], ['current', 'eth0', 1])
  const loopbackOnly = resolveHubEndpointOptions({ hubAccess: LOOPBACK_HUB, browserOrigin: 'http://127.0.0.1:3202' })
  assert.deepEqual([loopbackOnly.defaultUrl, loopbackOnly.loopbackWarning], ['http://127.0.0.1:3202', true])

  // Auto-upgrade descriptions, retry eligibility & badges
  const au = (status: NonNullable<NodeInfo['autoUpgrade']>['status'], extra: Partial<NonNullable<NodeInfo['autoUpgrade']>> = {}): NonNullable<NodeInfo['autoUpgrade']> => ({
    status, targetVersion: '0.6.0', attempts: 0, updatedAt: 1, ...extra,
  })
  const upgrading = describeNodeAutoUpgrade(au('upgrading', { attempts: 1, reason: 'upgrading from 0.5.0 to 0.6.0' }), enT)
  assert.deepEqual({ tone: upgrading.tone, role: upgrading.role, title: upgrading.title, detail: upgrading.detail }, { tone: 'info', role: 'status', title: 'Auto-upgrading to v0.6.0', detail: 'upgrading from 0.5.0 to 0.6.0' })
  const pending = describeNodeAutoUpgrade(au('pending', { targetVersion: 'v0.6.0' }), zhT)
  assert.deepEqual({ tone: pending.tone, role: pending.role, title: pending.title, detail: pending.detail }, { tone: 'info', role: 'status', title: '已排期自动升级至 v0.6.0', detail: undefined })
  const retrying = describeNodeAutoUpgrade(au('failed', { attempts: 2, reason: 'transient network error' }), enT)
  assert.ok(retrying.tone === 'warn' && retrying.role === 'status' && /attempt 2/.test(retrying.title))
  const deferredZero = describeNodeAutoUpgrade(au('failed', { reason: 'node sleeping' }), zhT)
  assert.ok(deferredZero.tone === 'warn' && deferredZero.role === 'status' && /暂缓/.test(deferredZero.title) && !/0 次/.test(deferredZero.title))
  const exhausted = describeNodeAutoUpgrade(au('failed', { attempts: 3, exhausted: true, reason: 'spawn npm ENOENT' }), zhT)
  assert.ok(exhausted.tone === 'err' && exhausted.role === 'alert' && /连续失败 3 次/.test(exhausted.title) && exhausted.detail === 'spawn npm ENOENT')
  const skipped = [describeNodeAutoUpgrade(au('not_supported', { attempts: 1 }), enT), describeNodeAutoUpgrade(au('source_skipped'), enT), describeNodeAutoUpgrade(au('unknown_mode'), zhT)]
  assert.deepEqual(skipped.map((s) => s.tone), ['warn', 'info', 'info'])
  for (const item of [upgrading, pending, retrying, exhausted, ...skipped]) assert.doesNotMatch(`${item.title} ${item.detail ?? ''}`, EMOJI_RE)

  for (const [node, expected] of [
    [{ id: 'mac-1', kind: 'byom', online: true, autoUpgrade: au('failed', { attempts: 3, exhausted: true }) }, true],
    [{ id: 'mac-1', kind: 'byom', online: true, autoUpgrade: au('failed', { attempts: 1 }) }, true],
    [{ id: 'mac-1', kind: 'byom', online: false, autoUpgrade: au('failed', { attempts: 3, exhausted: true }) }, false],
    [{ id: 'mac-1', kind: 'byom', online: true, autoUpgrade: au('pending') }, false],
    [{ id: 'mac-1', kind: 'byom', online: true, autoUpgrade: au('unknown_mode') }, false],
    [{ id: 'local', kind: 'local', online: true, autoUpgrade: au('failed', { attempts: 1 }) }, false],
  ] as const) assert.equal(canRetryNodeAutoUpgrade(node as NodeInfo), expected)

  const base: NodeInfo = { id: 'mac', kind: 'byom', online: true, version: '0.5.0' }
  assert.deepEqual(describeNodeAutoUpgradeBadge({ ...base, online: false, autoUpgrade: au('not_supported') }, zhT), { tone: 'warn', label: '需手动升级', title: '节点不支持自动升级至 v0.6.0' })
  assert.deepEqual([describeNodeAutoUpgradeBadge({ ...base, autoUpgrade: au('failed', { attempts: 4, exhausted: true }) }, enT)?.tone, describeNodeAutoUpgradeBadge({ ...base, autoUpgrade: au('failed', { attempts: 4, exhausted: true }) }, enT)?.label], ['err', 'Upgrade failed'])
  assert.deepEqual([describeNodeAutoUpgradeBadge({ ...base, online: true, autoUpgrade: au('upgrading', { attempts: 1 }) }, zhT)?.tone, describeNodeAutoUpgradeBadge({ ...base, online: true, autoUpgrade: au('upgrading', { attempts: 1 }) }, zhT)?.label], ['accent', '升级中'])
  for (const quiet of [
    { ...base, online: false, autoUpgrade: au('upgrading', { attempts: 1 }) }, { ...base, autoUpgrade: au('failed', { attempts: 1 }) },
    { ...base, autoUpgrade: au('source_skipped') }, { id: 'local', kind: 'local', online: true, autoUpgrade: au('not_supported') },
  ] as NodeInfo[]) assert.equal(describeNodeAutoUpgradeBadge(quiet, enT), null)
  const badgeHtml = renderHtml(e(NodeCard, { node: { ...base, online: false, autoUpgrade: au('not_supported') }, onSelect: () => {} }), { locale: 'zh-CN' })
  assert.ok(badgeHtml.includes('需手动升级') && !EMOJI_RE.test(badgeHtml))
})

// 2. SSR tests: NodeCard, NodeDetailDrawer, NodeCenter

test('NodeCard, NodeDetailDrawer & NodeCenter SSR: states, unreported tools honesty, callouts, split/empty/zh-CN', async () => {
  const [localNode, remoteNode, offlineNode] = mockNodes()
  const localHtml = renderHtml(e(NodeCard, { node: localNode!, selected: false, onSelect: () => {} }))
  assertHas(localHtml, [/helmx-select-card/, '本机开发微内核', 'local', 'linux / x64', 'Online', 'bash', 'read', /helmx-select-card-status[\s\S]*?helmx-status-light-done[\s\S]*?Online/])
  assert.ok(!localHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  const bodyIdx = localHtml.indexOf('helmx-card-body')
  const footerIdx = localHtml.indexOf('helmx-card-footer')
  assert.ok(bodyIdx > 0 && footerIdx > bodyIdx && /bash[\s\S]*read/.test(localHtml.slice(bodyIdx, footerIdx)) && /linux \/ x64[\s\S]*dev-box/.test(localHtml.slice(footerIdx)) && !EMOJI_RE.test(localHtml))

  const selectedHtml = renderHtml(e(NodeCard, { node: remoteNode!, selected: true, onSelect: () => {} }))
  assertHas(selectedHtml, ['is-selected', 'aria-pressed="true"', 'GPU 推理集群节点 A', 'worker-gpu-1', 'linux / arm64', 'helmx-select-card-icon'])
  assert.ok(!selectedHtml.includes('helmx-select-card-desc') && !EMOJI_RE.test(selectedHtml))

  const offlineHtml = renderHtml(e(NodeCard, { node: offlineNode!, selected: false, onSelect: () => {} }))
  assert.ok(offlineHtml.includes('离线') && !offlineHtml.includes('status-dot-done') && !EMOJI_RE.test(offlineHtml))

  const undefTools: NodeInfo = { ...remoteNode!, id: 'worker-undef-tools', label: 'Undefined Tools Node' }
  delete (undefTools as { tools?: string[] }).tools
  for (const cand of [{ ...remoteNode!, id: 'worker-no-tools', label: 'Unreported Tools Node', tools: [] }, undefTools]) {
    const cardEn = renderHtml(e(NodeCard, { node: cand, selected: false, onSelect: () => {} }), { locale: 'en' })
    const drawerZh = renderHtml(drawerEl({ node: cand }), { locale: 'zh-CN' })
    assert.ok(cardEn.includes('No tools reported') && drawerZh.includes('未上报工具能力'))
    for (const fake of ['bash', 'read', 'write', 'edit']) assert.ok(!new RegExp(`Tool:\\s*${fake}`).test(cardEn) && !new RegExp(`工具:\\s*${fake}`).test(drawerZh))
  }

  let selectCount = 0
  await withMounted(e(NodeCard, { node: localNode!, selected: false, onSelect: () => { selectCount++ } }), {}, async ({ container }) => {
    const card = container.querySelector<HTMLElement>('.helmx-select-card')!
    const trigger = card.querySelector<HTMLButtonElement>('.helmx-select-card-trigger')!
    assert.deepEqual([card.tagName, trigger.tagName, trigger.getAttribute('type'), trigger.getAttribute('aria-pressed')], ['ARTICLE', 'BUTTON', 'button', 'false'])
    await actClick(trigger); await actClick(card)
    assert.equal(selectCount, 2)
  })

  const nodes = mockNodes()
  const detailHtml = renderHtml(drawerEl({ node: nodes[1]! }))
  assertHas(detailHtml, [
    'role="dialog"', 'primary-drawer-content', 'GPU 推理集群节点 A', 'worker-gpu-1', 'Online', 'System overview', 'Operating system',
    'CPU architecture', 'arm64', 'gpu-server-01', '/opt/helmx-worker', 'Health check and resource load', 'Health check', 'CPU usage',
    '68%', 'System load', 'Controlled machine enrollment command', 'npm install -g @helmx/node', 'helmx-node start -d', '--token',
    'Issue access token', 'helmx-node service install', 'helmx-node doctor', 'Registered tools', 'env_exec',
  ])
  assert.doesNotMatch(detailHtml, EMOJI_RE)

  assertHas(renderHtml(drawerEl({ isNew: true })), ['Connect a new compute node', 'Node ID', 'Issue access token'])
  for (const [props, expected] of [[{ node: nodes[0]! }, false], [{ node: null, isNew: true }, false], [{ node: nodes[1]! }, true]] as const) {
    const html = renderHtml(drawerEl(props), { locale: 'en', nodes: nodes as never })
    assert.ok(html.includes('Delete node') === expected && !EMOJI_RE.test(html))
  }

  const exhaustedNode: NodeInfo = { ...nodes[2]!, autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 3, updatedAt: 1, exhausted: true, reason: 'Node mac upgrade failed (unknown): spawn npm ENOENT' } }
  assertHas(renderHtml(drawerEl({ node: exhaustedNode })), ['callout-error', 'role="alert"', 'Auto-upgrade to v0.6.0 stopped after 3 failed attempts', 'spawn npm ENOENT'])
  assertHas(renderHtml(drawerEl({ node: { ...nodes[2]!, autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 1, updatedAt: 1, reason: 'transient network lag' } } })), ['callout-warn', 'role="status"', 'transient network lag'])
  const cleanHtml = renderHtml(drawerEl({ node: nodes[2]! }))
  assert.ok(!cleanHtml.includes('Auto-upgrade') && cleanHtml.includes('loginctl enable-linger') && !EMOJI_RE.test(cleanHtml))
  assert.equal(renderHtml(drawerEl({ node: exhaustedNode, isNew: true })).includes('Auto-upgrade'), false)
  assert.ok(renderHtml(drawerEl({ node: nodes[2]! }), { locale: 'zh-CN' }).includes('loginctl enable-linger'))

  const centerHtml = renderHtml(e(NodeCenter, { inlineDrawer: true }), { nodes: nodes as never, primaryTarget: { kind: 'nodes' } })
  assertHas(centerHtml, ['screen-pane', 'node-center', 'Compute Nodes Center', 'Connect node', 'btn-primary', 'screen-toolbar-bar', 'search-box-toolbar', 'helmx-tab-count', 'Search node ID, name, platform, version or OS', 'tabs-pill', 'All', '本机', 'Remote', 'Online', '离线', 'helmx-card-grid', '本机开发微内核', 'GPU 推理集群节点 A', '离线备用计算节点'])
  assert.doesNotMatch(centerHtml, EMOJI_RE)
  assert.match(renderHtml(e(NodeCenter, { isSplit: true, inlineDrawer: true }), { nodes: nodes as never, primaryTarget: { kind: 'nodes' } }), /is-split/)
  assertHas(renderHtml(e(NodeCenter, { inlineDrawer: true }), { nodes: nodes as never, primaryTarget: { kind: 'nodes', nodeId: 'worker-gpu-1' } }), ['role="dialog"', 'GPU 推理集群节点 A', 'System overview'])
  assertHas(renderHtml(e(NodeCenter, { inlineDrawer: true }), { nodes: [], primaryTarget: { kind: 'nodes' } }), ['empty-state-prominent', 'No matching compute nodes'])
  assertHas(renderHtml(e(NodeCenter, { inlineDrawer: true }), { locale: 'zh-CN', nodes: nodes as never, primaryTarget: { kind: 'nodes', nodeId: 'worker-gpu-1' } }, true), ['计算节点中心', '接入节点', '搜索节点 ID、名称、平台架构、版本或操作系统…', '全部', '本机', '远端', '在线', '离线', '系统概览', '操作系统', '注册工具能力'])
})

// 3. Interactive NodeCenter & NodeDetailDrawer tests

test('NodeCenter & NodeDetailDrawer: live locale switch, health check 503, and token binding/stale discard', async () => {
  await withMounted(e(NodeCenter, { inlineDrawer: true }), { locale: 'en', nodes: mockNodes() as never, primaryTarget: { kind: 'nodes' } }, async ({ container, store }) => {
    assertHas(container.textContent ?? '', ['Compute Nodes Center', 'Remote'])
    await act(async () => { store.setLocale('zh-CN') })
    assertHas(container.textContent ?? '', ['计算节点中心', '远端'])
    await act(async () => { store.setLocale('en') })
    assertHas(container.textContent ?? '', ['Compute Nodes Center', 'Remote'])
    localStorage.removeItem('helmx:locale')
  })

  await withFetchStub(async () => new Response(JSON.stringify({ error: '节点内核离线' }), { status: 503 }), async () => {
    await withMounted(drawerEl({ node: mockNodes()[1]! }), { nodes: mockNodes() as never }, async ({ container }) => {
      assert.ok(container.querySelector('.btn-icon-sm'))
      await actClick(buttonByText(container, 'Health check')!)
      await act(async () => {})
      assert.ok(container.querySelector('.callout.callout-error'))
    })
  })

  const nodeA: NodeInfo = { id: 'node-alpha', kind: 'byom', online: true, os: 'linux', arch: 'x64' }
  const nodeB: NodeInfo = { id: 'node-beta', kind: 'byom', online: true, os: 'linux', arch: 'arm64' }
  const issued: string[] = []
  const calls: Array<{ nodeId: string; hubUrl?: string }> = []
  const access: HubAccessInfo = { listenHost: '0.0.0.0', listenPort: 3202, wildcard: true, loopbackOnly: false, endpoints: [{ url: 'http://192.168.1.42:3202', host: '192.168.1.42', kind: 'lan', interface: 'eth0' }] }
  const renderD = (p: Partial<ComponentProps<typeof NodeDetailDrawer>>) => drawerEl({ onTokenIssued: (tok) => issued.push(tok), ...p })

  await withNodesApiStubs(
    {
      issueToken: async (nodeId, hubUrl) => {
        calls.push({ nodeId, ...(hubUrl !== undefined ? { hubUrl } : {}) })
        return { nodeId, token: `tok-for-${nodeId}`, createdAt: 1000, ...(hubUrl !== undefined ? { connectGuide: buildNodeConnectGuide(hubUrl, { nodeId, token: `tok-for-${nodeId}` }) } : {}) }
      },
    },
    async () => {
      await withMounted(renderD({ node: nodeA, hubAccess: access }), { locale: 'en' }, async ({ container, rerender }) => {
        const issueBtn = () => buttonMatching(container, /Issue access token|Reissue token/i)!
        await actClick(issueBtn())
        assert.ok(container.textContent?.includes('tok-for-node-alpha'))
        assert.deepEqual([issued, calls[0]], [['tok-for-node-alpha'], { nodeId: 'node-alpha', hubUrl: 'http://192.168.1.42:3202' }])

        await rerender(renderD({ node: nodeB }))
        assert.ok(!container.textContent?.includes('tok-for-node-alpha') && container.textContent?.includes('<TOKEN>'))
        await actClick(issueBtn())
        assert.deepEqual(calls.at(-1), { nodeId: 'node-beta' })
        assert.ok(container.textContent?.includes('tok-for-node-beta'))

        await rerender(renderD({ node: nodeA, open: false }))
        await rerender(renderD({ node: nodeA, open: true }))
        assert.equal(container.textContent?.includes('tok-for-node-alpha'), false)

        const lateTok = deferred<{ nodeId: string; token: string; createdAt: number }>()
        const lateHealth = deferred<{ currentVersion: string; latestVersion: string; updateAvailable: boolean; platform: string; arch: string }>()
        nodesApi.issueToken = () => lateTok.promise
        nodesApi.checkUpgrade = () => lateHealth.promise
        await actClick(issueBtn())
        await actClick(buttonMatching(container, /Health check/i)!)
        await rerender(renderD({ node: nodeB }))
        assert.equal(issueBtn().disabled, false)
        await act(async () => {
          lateTok.resolve({ nodeId: 'node-alpha', token: 'late-secret-alpha', createdAt: 2000 })
          lateHealth.resolve({ currentVersion: '0.1.0', latestVersion: '9.9.9', updateAvailable: true, platform: 'linux', arch: 'x64' })
        })
        assert.ok(!container.textContent?.includes('late-secret-alpha') && !container.textContent?.includes('9.9.9'))
        assert.deepEqual(issued, ['tok-for-node-alpha', 'tok-for-node-beta'])

        nodesApi.issueToken = async (nodeId) => ({ nodeId, token: `new-tok-${nodeId}`, createdAt: 3000 })
        await rerender(renderD({ node: null, isNew: true }))
        const idInput = container.querySelector<HTMLInputElement>('#new-node-id-input')!
        await actType(idInput, 'worker-one')
        await actClick(issueBtn())
        assertHas(container.textContent ?? '', ['new-tok-worker-one', 'npm install -g @helmx/node', 'helmx-node service install'])
        await actType(idInput, 'worker-two')
        assert.equal(container.textContent?.includes('new-tok-worker-one'), false)
      })
    },
  )
})

test('NodeDetailDrawer: Hub address chips, custom URL/ID validation, tools filter, delete ConfirmDialog & retryAutoUpgrade', async () => {
  resetHappyDom()
  const remoteNode = { id: 'worker-gpu-1', kind: 'byom' as const, online: true, os: 'linux', arch: 'arm64', tools: Array.from({ length: 10 }, (_, i) => `node_tool_${i}`) } satisfies NodeInfo
  let issueCalls = 0
  await withNodesApiStubs({ issueToken: async (nodeId) => { issueCalls += 1; return { nodeId, token: 'tok', createdAt: 1 } } }, async () => {
    const renderAcc = (hubAccess?: HubAccessInfo) => drawerEl({ node: remoteNode, ...(hubAccess !== undefined ? { hubAccess } : {}) })
    await withMounted(renderAcc(), { locale: 'en', nodes: [{ id: 'local', kind: 'local', online: true, hubAccess: WILDCARD_HUB }, remoteNode] }, async ({ container, rerender }) => {
      const chip = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button.helmx-toggle-chip')].find((b) => b.textContent?.includes(text))!
      await actType(container.querySelector<HTMLInputElement>('input[aria-label="Filter registered tools…"]')!, 'node_tool_7')
      assert.ok(container.textContent?.includes('node_tool_7') && !container.textContent?.includes('node_tool_0'))

      assertHas(container.textContent ?? '', ['listening on 0.0.0.0:3202', 'helmx-node service install --hub http://192.168.1.10:3202 --token <TOKEN>', 'helmx-node start -d --hub http://192.168.1.10:3202 --token <TOKEN>'])
      assert.ok(!container.textContent?.includes('172.17.0.1:3202') && !container.textContent?.includes('127.0.0.1:3202') && !EMOJI_RE.test(container.textContent ?? ''))

      await actClick(chip('dev-box.local:3202'))
      assertHas(container.textContent ?? '', ['helmx-node service install --hub http://dev-box.local:3202 --token <TOKEN>', 'helmx-node start -d --hub http://dev-box.local:3202 --token <TOKEN>'])

      await actClick(buttonMatching(container, /More \(\d+\)/, '[role="group"] button')!)
      assertHas(container.textContent ?? '', ['172.17.0.1:3202', '127.0.0.1:3202'])
      await actClick(chip('127.0.0.1:3202'))
      assertHas(container.textContent ?? '', ['helmx-node service install --hub http://127.0.0.1:3202 --token <TOKEN>', 'helmx-node start -d --hub http://127.0.0.1:3202 --token <TOKEN>', 'Loopback address is selected'])

      await actClick(chip('Custom'))
      const customInput = container.querySelector<HTMLInputElement>('input[aria-label="Custom Hub URL"]')!
      await actType(customInput, 'ftp://invalid-hub')
      assert.ok(/must be a valid http:\/\/ or https:\/\/ URL/.test(container.textContent ?? '') && issueCalls === 0)
      await actType(customInput, 'https://hub.example.com')
      assertHas(container.textContent ?? '', ['helmx-node service install --hub https://hub.example.com --token <TOKEN>', 'helmx-node start -d --hub https://hub.example.com --token <TOKEN>'])
      assert.equal(container.textContent?.includes('Loopback address is selected'), false)

      await rerender(renderAcc(LOOPBACK_HUB))
      await actClick(chip('127.0.0.1:3202'))
      assert.ok(container.textContent?.includes('Hub is listening on loopback only') && !EMOJI_RE.test(container.textContent ?? ''))

      await rerender(drawerEl({ node: null, isNew: true, hubAccess: WILDCARD_HUB }))
      await actType(container.querySelector<HTMLInputElement>('#new-node-id-input')!, 'INVALID NODE!')
      assert.ok((container.querySelector('.helmx-error-text')?.textContent ?? '').length > 0)
    })
  })

  // Retry auto-upgrade + delete ConfirmDialog
  const removedCalls: string[] = []
  const retryCalls: string[] = []
  let closeCount = 0
  let refreshCount = 0
  const failedNode: NodeInfo = { ...mockNodes()[1]!, online: true, autoUpgrade: { status: 'failed', targetVersion: '0.6.0', attempts: 3, exhausted: true, updatedAt: 1, reason: 'stopped after 3 attempts' } }
  const otherNode: NodeInfo = { ...mockNodes()[2]!, online: true, autoUpgrade: { status: 'pending', targetVersion: '0.6.0', attempts: 0, updatedAt: 1, reason: 'waiting for connection' } }
  const renderFor = (node: NodeInfo) => drawerEl({ node, onClose: () => { closeCount += 1 }, onRefresh: async () => { refreshCount += 1 } })

  await withNodesApiStubs(
    {
      remove: async (id) => { removedCalls.push(id); return { ok: true } },
      retryAutoUpgrade: async (id) => { retryCalls.push(id); throw new Error('node is busy') },
    },
    async () => {
      await withMounted(renderFor(failedNode), { locale: 'en', nodes: [mockNodes()[0]!, failedNode, otherNode] as never }, async ({ container, rerender }) => {
        const findRetry = () => buttonMatching(container, /Retry upgrade/)
        const retryBtn = findRetry()!
        assert.ok(!retryBtn.classList.contains('btn-primary') && retryBtn.classList.contains('btn-sm'))
        await actClick(retryBtn)
        assert.ok(retryCalls.join() === failedNode.id && refreshCount === 0 && [...container.querySelectorAll('.callout.callout-error [role="alert"]')].some((el) => (el.textContent ?? '').includes('node is busy')))

        const lateRetry = deferred<never>()
        nodesApi.retryAutoUpgrade = () => lateRetry.promise
        await actClick(findRetry()!)
        await rerender(renderFor(otherNode))
        assert.equal(findRetry(), undefined)
        await act(async () => { lateRetry.reject(new Error('stale retry error')) })
        assert.ok(!container.textContent?.includes('stale retry error'))

        nodesApi.retryAutoUpgrade = async (id) => { retryCalls.push(id); return { ok: true, autoUpgrade: { status: 'upgrading', targetVersion: '0.6.0', attempts: 1, updatedAt: 2 } } }
        await rerender(renderFor(failedNode))
        await actClick(findRetry()!)
        assert.equal(refreshCount, 1)

        const deleteBtn = buttonMatching(container, /^Delete node$/)!
        assert.ok(deleteBtn.classList.contains('btn-danger') && deleteBtn.classList.contains('btn-sm') && !deleteBtn.classList.contains('text-err'))
        await actClick(deleteBtn)
        const dialog = container.querySelector('[role="alertdialog"]')!
        assert.ok(dialog !== null && dialog.textContent?.includes(failedNode.id) && removedCalls.length === 0)
        await actClick(buttonMatching(dialog, /^Cancel$/)!)
        assert.ok(container.querySelector('[role="alertdialog"]') === null && removedCalls.length === 0)

        nodesApi.remove = async () => { throw new Error('delete permission denied') }
        await actClick(buttonMatching(container, /^Delete node$/)!)
        await actClick(container.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!)
        assert.ok(closeCount === 0 && container.querySelector('.callout.callout-error')?.textContent?.includes('delete permission denied'))

        nodesApi.remove = async (id) => { removedCalls.push(id); return { ok: true } }
        await actClick(buttonMatching(container, /^Delete node$/)!)
        await actClick(container.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!)
        assert.deepEqual([removedCalls, closeCount, refreshCount], [[failedNode.id], 1, 2])
      })
    },
  )
})
