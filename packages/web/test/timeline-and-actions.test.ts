/**
 * 时间线渲染裁决、插件多 settings.panel 渲染与 ConversationRowActionsMenu 门禁/本地化测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { createElement as e } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginUiContribution, SettingsPanelSpec } from '@helmx/protocol'
import { resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withApiStubs } from './helpers/fetch-stub.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'
import { groupUiContributions } from '../src/lib/types.js'
import { findToolView, matchTimelineRenderer, sortByPriorityDescStable } from '../src/conversation/timeline-plugins.js'
import { humanItemEntryKind } from '../src/conversation/timeline-input.js'
import { pluginsApi } from '../src/lib/api.js'
import { ConversationRowActionsMenu } from '../src/ui/ConversationRowActionsMenu.js'
import { PluginDetailDialog } from '../src/plugins/PluginDetailDialog.js'

afterEach(() => resetHappyDom())

const humanConv = makeConversation({ id: 10, title: '会话 10', profileId: 'coder', cwd: '/tmp', model: 'zhipu/glm-4.6' })
const helmxConv = makeConversation({ id: 21, title: '会话 21', profileId: 'coder', ownedBy: 'helmx', cwd: '/tmp', model: 'zhipu/glm-4.6' })
const entry = (id: number, kind: string, extra: Record<string, unknown> = {}) => ({ id, kind, ...extra }) as Parameters<typeof matchTimelineRenderer>[0]

test('sortByPriorityDescStable, findToolView, matchTimelineRenderer & humanItemEntryKind', () => {
  const items = [{ pluginId: 'a', spec: { id: 'a1', priority: 0 } }, { pluginId: 'b', spec: { id: 'b1', priority: 10 } }, { pluginId: 'c', spec: { id: 'c1' } }, { pluginId: 'd', spec: { id: 'd1', priority: 10 } }, { pluginId: 'e', spec: { id: 'e1', priority: -5 } }]
  assert.deepEqual(sortByPriorityDescStable(items).map((i) => i.pluginId), ['b', 'd', 'a', 'c', 'e'])
  assert.deepEqual(items.map((i) => i.pluginId), ['a', 'b', 'c', 'd', 'e'])

  const views = [{ pluginId: 'plugin-a', spec: { id: 'va', toolNames: ['bash'], priority: 0 } }, { pluginId: 'plugin-b', spec: { id: 'vb', toolNames: ['bash'], priority: 10 } }]
  assert.equal(findToolView('bash', views)?.pluginId, 'plugin-b')
  assert.equal(findToolView('bash', [views[0]!])?.pluginId, 'plugin-a')
  assert.equal(findToolView('bash', [{ pluginId: 'first', spec: { id: 'f', toolNames: ['bash'] } }, { pluginId: 'second', spec: { id: 's', toolNames: ['bash'], priority: 0 } }])?.pluginId, 'first')
  assert.equal(findToolView('read', views), undefined)

  const repHit = findToolView('bash', [{ pluginId: 'inline', spec: { id: 'v1', toolNames: ['bash'], priority: 0, replaceRow: true, client: { module: 'index.tsx', export: 'View' } } }, { pluginId: 'wrap', spec: { id: 'v2', toolNames: ['bash'], priority: -1 } }])
  assert.deepEqual([repHit?.pluginId, repHit?.spec.replaceRow], ['inline', true])

  const renderers = [{ pluginId: 'low', spec: { id: 'r0', matchMeta: { renderer: 'x' }, priority: 0 } }, { pluginId: 'high', spec: { id: 'r1', matchMeta: { renderer: 'x' }, priority: 5 } }]
  assert.equal(matchTimelineRenderer(entry(1, 'helmx.input', { data: { meta: { renderer: 'x' } } }), renderers)?.pluginId, 'high')
  assert.equal(matchTimelineRenderer(entry(2, 'helmx.input', { data: { meta: { renderer: 'x' } } }), [renderers[0]!, { pluginId: 'high', spec: { id: 'r1', kinds: ['pi.user'], matchMeta: { renderer: 'x' }, priority: 5 } }])?.pluginId, 'low')
  assert.equal(matchTimelineRenderer(entry(3, 'helmx.input', { data: { text: '普通' } }), renderers), undefined)

  assert.equal(humanItemEntryKind({ kind: 'human', key: 'k', entryId: 1, text: 't', origin: 'human', fallback: false }), 'helmx.input')
  assert.equal(humanItemEntryKind({ kind: 'human', key: 'k', entryId: 1, text: 't', origin: 'human', fallback: true }), 'pi.user')
})

test('groupedUi.settingsPanels, PluginDetailDialog 多面板与 ConversationRowActionsMenu 门禁/本地化', async () => {
  const contributions: PluginUiContribution[] = [
    { pluginId: 'plugin-c', surface: 'settings.panel', spec: { id: 'p2', label: '第二面板', order: 20 } satisfies SettingsPanelSpec },
    { pluginId: 'plugin-c', surface: 'settings.panel', spec: { id: 'p1', label: '第一面板', order: 10 } satisfies SettingsPanelSpec },
    { pluginId: 'plugin-c', surface: 'settings.panel', spec: { id: 'p0', label: '缺省顺序' } satisfies SettingsPanelSpec },
    { pluginId: 'plugin-d', surface: 'settings.panel', spec: { id: 'other', label: '其他插件' } satisfies SettingsPanelSpec },
  ]
  const grouped = groupUiContributions(contributions)
  assert.deepEqual(grouped.settingsPanels.filter((p) => p.pluginId === 'plugin-c').map((p) => p.spec.id), ['p1', 'p2', 'p0'])
  assert.equal(grouped.settingsPanels.filter((p) => p.pluginId === 'plugin-d').length, 1)

  await withApiStubs(pluginsApi, { getConfig: async () => ({ values: {}, schema: { type: 'object', additionalProperties: false, properties: {} } }) }, () =>
    withStoreRoot(
      makeTestStore({ uiContributions: contributions }),
      e(PluginDetailDialog, { plugin: makePlugin({ id: 'plugin-c', name: '多面板测试插件', version: '1.0.0', enabled: true }), open: true, inline: true, onClose: () => {}, onToggleEnabled: async () => {}, toggling: false }),
      ({ host }) => {
        const t = host.textContent ?? ''
        const [i1, i2, i0] = ['第一面板', '第二面板', '缺省顺序'].map((s) => t.indexOf(s))
        assert.ok(i1! >= 0 && i2! > i1! && i0! > i2! && !t.includes('其他插件'))
      },
    ),
  )

  assert.match(renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: [humanConv] }) }, e(ConversationRowActionsMenu, { conversation: humanConv }))), /Conversation actions/)
  assert.equal(renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: [helmxConv] }) }, e(ConversationRowActionsMenu, { conversation: helmxConv }))), '')
  assert.match(renderToString(e(HostStoreProviders, { value: makeTestStore({ locale: 'zh-CN', conversations: [humanConv] }) }, e(ConversationRowActionsMenu, { conversation: humanConv }))), /会话操作/)
})
