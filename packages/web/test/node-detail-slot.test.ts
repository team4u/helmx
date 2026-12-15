import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NODE_DETAIL_SECTION_SLOT, type PluginUiContribution } from '@helmx/protocol'
import { NodeDetailDrawer } from '../src/nodes/NodeDetailDrawer.js'
import type { NodeInfo } from '../src/nodes/node-center-model.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const remoteNode = (overrides: Partial<NodeInfo> = {}): NodeInfo => ({
  id: 'worker-gpu-1', kind: 'byom', online: true, label: 'GPU 推理集群节点 A',
  platform: 'linux', arch: 'arm64', os: 'linux', version: '0.2.1',
  hostname: 'gpu-server-01', cwd: '/opt/helmx-worker', hubUrl: 'http://192.168.1.100:3202',
  tools: ['bash', 'read', 'write', 'edit'], ...overrides,
})

const slotContribution = (pluginId: string, id: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId, surface: 'plugin.slot', spec: { id, target: NODE_DETAIL_SECTION_SLOT, ...extra },
})

const renderDrawer = (contributions: PluginUiContribution[], props: { node: NodeInfo | null; isNew?: boolean }): string =>
  renderToStaticMarkup(e(
    HostStoreProviders, { value: makeTestStore({ uiContributions: contributions }) },
    e(NodeDetailDrawer, { node: props.node, isNew: props.isNew ?? false, open: true, onClose: () => {}, inline: true }),
  ))

const opsContribution = (): PluginUiContribution => {
  seedPluginClientModule('demo:ops', 'NodeOpsSection.tsx', {
    NodeOpsSection: (props: Record<string, unknown>) => e('section', { className: 'section-flat', 'data-probe': 'NodeOpsSection' }, JSON.stringify(props)),
  })
  return slotContribution('demo:ops', 'node-ops', { client: { module: 'NodeOpsSection.tsx', export: 'NodeOpsSection' } })
}

test('node slot: client track props, mount boundaries, disable removal, node switch hygiene, offline state, and credential boundary', () => {
  const contrib = opsContribution()

  // Existing online remote node + exact 4 protocol fields + no credentials/emoji
  const html = renderDrawer([contrib], { node: remoteNode() })
  assert.match(html, /data-probe="NodeOpsSection"/)
  assert.doesNotMatch(html, EMOJI_RE)
  const probeJson = html.match(/data-probe="NodeOpsSection">([\s\S]*?)<\/section>/)![1]!
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  const parsed = JSON.parse(probeJson) as Record<string, unknown>
  assert.deepEqual(Object.keys(parsed).sort(), ['isLocal', 'isNew', 'isOnline', 'nodeId'])
  assert.deepEqual(parsed, { nodeId: 'worker-gpu-1', isLocal: false, isOnline: true, isNew: false })
  assert.doesNotMatch(probeJson, /token|secret|credential|guide/i)

  // Real slotProps component rendering
  seedPluginClientModule('demo:ops', 'node-data.tsx', {
    NodeData: (p: Record<string, unknown>) => e('section', { 'data-node-data': String(p['nodeId'] ?? '') }, `node ${String(p['nodeId'] ?? '')} online=${String(p['isOnline'])}`),
  })
  assert.match(renderDrawer([slotContribution('demo:ops', 'node-data', { client: { module: 'node-data.tsx', export: 'NodeData' } })], { node: remoteNode() }), /node worker-gpu-1 online=true/)

  // Mount boundaries: isNew and null node omit slot
  assert.doesNotMatch(renderDrawer([contrib], { node: null, isNew: true }), /data-probe="NodeOpsSection"/)
  const emptyHtml = renderDrawer([contrib], { node: null })
  assert.ok(emptyHtml.includes('No node selected') && !emptyHtml.includes('data-probe="NodeOpsSection"'))

  // Disabled plugin vanishes while drawer body remains intact
  const disabled = renderDrawer([], { node: remoteNode() })
  assert.ok(!disabled.includes('data-probe="NodeOpsSection"') && disabled.includes('System overview'))

  // Node switch hygiene: switching to local carries no stale worker-gpu-1
  const localHtml = renderDrawer([contrib], { node: remoteNode({ id: 'local', kind: 'local', label: 'Local kernel', online: true }) })
  assert.ok(localHtml.includes('&quot;nodeId&quot;:&quot;local&quot;') && localHtml.includes('&quot;isLocal&quot;:true') && !localHtml.includes('worker-gpu-1'))

  // Offline node honestly passes isOnline=false
  const offlineHtml = renderDrawer([contrib], { node: remoteNode({ id: 'worker-offline', online: false, status: 'offline', connected: false }) })
  assert.ok(offlineHtml.includes('&quot;nodeId&quot;:&quot;worker-offline&quot;') && offlineHtml.includes('&quot;isOnline&quot;:false') && offlineHtml.includes('Offline'))
})

test('node slot: multiple contributions sort by priority desc then order asc', () => {
  for (const [plugin, file, mark] of [['demo:a', 'a1.tsx', 'A'], ['demo:b', 'b1.tsx', 'B'], ['demo:c', 'c1.tsx', 'C']] as const) {
    seedPluginClientModule(plugin, file, { [mark]: () => e('section', { 'data-mark': mark }, `contrib-${mark}`) })
  }
  const html = renderDrawer([
    slotContribution('demo:a', 'a1', { client: { module: 'a1.tsx', export: 'A' } }),
    slotContribution('demo:b', 'b1', { client: { module: 'b1.tsx', export: 'B' }, priority: 10 }),
    slotContribution('demo:c', 'c1', { client: { module: 'c1.tsx', export: 'C' }, priority: 10, order: 5 }),
  ], { node: remoteNode() })
  const [posC, posB, posA] = ['contrib-C', 'contrib-B', 'contrib-A'].map((s) => html.indexOf(s))
  assert.ok(posC! !== -1 && posC! < posB! && posB! < posA!)
})
