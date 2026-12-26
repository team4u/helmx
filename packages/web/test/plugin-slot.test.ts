/**
 * P3 Plugin-to-Plugin 子插槽测试：
 * plugin-slot-model 纯函数 + matchesUiScope + <PluginSlot /> 渲染/单选/回退/环保护/错误隔离/scope 回退。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { slotTargetIssue, type PluginUiContribution } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const React = await import('react')
const { PluginClientContext, createPluginClientContext, usePluginContext, PluginSlot } = await import('@helmx/plugin-client')
const { matchesUiScope } = await import('../src/lib/types.js')
const { collectSlotItems } = await import('../src/ui/plugin-slot-model.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { makeTestStore } = await import('./helpers/store.js')
const { withStoreRoot } = await import('./helpers/host-store.js')
const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')

afterEach(resetHappyDom)
const e = React.createElement

const slotContribution = (pluginId: string, id: string, target: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId, surface: 'plugin.slot', spec: { id, target, client: { module: 'x.tsx', export: 'X' }, ...extra },
})

function slotStore(uiContributions: PluginUiContribution[]) {
  const hashes = new Map<string, Record<string, string>>()
  for (const { pluginId, spec } of uiContributions) {
    const moduleRef = (spec as { client?: { module: string } }).client?.module
    if (!moduleRef) continue
    const clientHashes = hashes.get(pluginId) ?? {}
    clientHashes[moduleRef] = 'seeded'
    hashes.set(pluginId, clientHashes)
  }
  return makeTestStore({ uiContributions, plugins: Array.from(hashes, ([id, clientHashes]) => makePlugin({ id, clientHashes })) })
}

const withSlot = <T>(store: ReturnType<typeof makeTestStore>, slot: React.ReactElement, run: (host: HTMLElement) => T | Promise<T>): Promise<T> => {
  const owner = createPluginClientContext(createPluginClientHostPort(store), 'owner', undefined)
  return withStoreRoot(store, e(PluginClientContext.Provider, { value: owner }, slot), ({ host }) => run(host))
}

test('slotTargetIssue / collectSlotItems / matchesUiScope 纯函数契约', () => {
  assert.equal(slotTargetIssue('builtin:herdr/overview-header'), undefined)
  for (const bad of ['a/b/c', '/b', 'a/', 'ow ner/panel', 'owner/panel x', '']) {
    assert.notEqual(slotTargetIssue(bad), undefined)
  }

  const items = [
    { pluginId: 'p1', spec: { id: 'a', target: 'owner/zone', client: { module: 'a.tsx', export: 'A' } } },
    { pluginId: 'p2', spec: { id: 'b', target: 'owner/zone', client: { module: 'b.tsx', export: 'B' }, priority: 10 } },
    { pluginId: 'p3', spec: { id: 'c', target: 'owner/zone', client: { module: 'c.tsx', export: 'C' }, priority: 10, order: 5 } },
    { pluginId: 'p4', spec: { id: 'd', target: 'other/zone', client: { module: 'd.tsx', export: 'D' }, priority: 99 } },
    { pluginId: 'p5', spec: { id: 'e', target: 'owner/zone', client: { module: 'e.tsx', export: 'E' }, scope: { tags: ['worker'] } } },
  ]
  const all = (scope?: unknown) => scope === undefined
  assert.deepEqual(collectSlotItems(items as never, 'owner/zone', all).map((r) => r.spec.id), ['c', 'b', 'a'])
  assert.deepEqual(collectSlotItems(items as never, 'bad/target/name', all), [])
  assert.deepEqual(collectSlotItems([
    { pluginId: 'x', spec: { id: 'x1', target: 'o/z', client: { module: 'x.tsx', export: 'X' } } },
    { pluginId: 'y', spec: { id: 'y1', target: 'o/z', client: { module: 'y.tsx', export: 'Y' } } },
  ] as never, 'o/z', all).map((s) => s.spec.id), ['x1', 'y1'])

  const conv = makeConversation(1, { title: 'Scope fixture', profileId: 'assistant', tags: ['work'], model: 'example/group/nested-model' })
  const scope = { modelProviders: ['example'], profileIds: ['assistant'], tags: ['work'] }
  assert.equal(matchesUiScope(conv, scope), true)
  assert.equal(matchesUiScope({ ...conv, model: 'another/model' }, scope), false)
  assert.equal(matchesUiScope({ ...conv, profileId: 'another' }, scope), false)
  assert.equal(matchesUiScope({ ...conv, model: '' }, scope), false)
  assert.equal(matchesUiScope(conv, { modelProviders: [] }), false)
  assert.equal(matchesUiScope(undefined, scope), false)
  assert.equal(matchesUiScope(undefined, undefined), true)
})

test('PluginSlot 渲染：短名补全、贡献者上下文、single/fallback、环检测与 DOM 锚点/错误隔离', async () => {
  seedPluginClientModule('p2', 'zone.tsx', { ZoneBadge: (p: Record<string, unknown>) => e('div', { 'data-zone': String(p['zone']) }, `contributor:${usePluginContext().pluginId}`) })
  const badgeStore = slotStore([slotContribution('p2', 'badge', 'owner/zone', { client: { module: 'zone.tsx', export: 'ZoneBadge' } })])
  await withSlot(badgeStore, e(PluginSlot, { name: 'zone', slotProps: { zone: 'east' } }), (host) => {
    assert.equal(host.querySelector('[data-zone="east"]')?.textContent, 'contributor:p2')
  })

  seedPluginClientModule('p1', 'a.tsx', { ItemA: () => e('div', null, 'A') })
  seedPluginClientModule('p2', 'b.tsx', { ItemB: () => e('div', null, 'B') })
  const storeMulti = slotStore([
    slotContribution('p1', 'a', 'owner/zone', { client: { module: 'a.tsx', export: 'ItemA' } }),
    slotContribution('p2', 'b', 'owner/zone', { client: { module: 'b.tsx', export: 'ItemB' }, priority: 5 }),
  ])
  for (const [props, text] of [
    [{ name: 'zone', mode: 'single' }, 'B'],
    [{ name: 'empty-slot', fallback: e('div', null, 'nope') }, 'nope'],
  ] as const) {
    await withSlot(storeMulti, e(PluginSlot, props), (host) => assert.equal(host.textContent, text))
  }

  seedPluginClientModule('p2', 'cycle.tsx', { CycleItem: () => { usePluginContext(); return e(PluginSlot, { name: 'owner/loop' }) } })
  const cycleStore = slotStore([slotContribution('p2', 'cycle', 'owner/loop', { client: { module: 'cycle.tsx', export: 'CycleItem' } })])
  await withSlot(cycleStore, e(PluginSlot, { name: 'loop' }), (host) => assert.match(host.textContent ?? '', /Plugin slot cycle detected/))

  // DOM 锚点、display:contents、inline 与崩溃/缺失轨道错误隔离
  seedPluginClientModule('p-ok', 'ok.tsx', { OkItem: () => e('span', { 'data-ok': '1' }, 'ok-item') })
  seedPluginClientModule('p-boom', 'boom.tsx', { BoomItem: () => { throw new Error('slot child crashed') } })
  const resilientStore = slotStore([
    slotContribution('p-boom', 'boom', 'owner/resilient', { priority: 10, client: { module: 'boom.tsx', export: 'BoomItem' } }),
    { pluginId: 'p-missing', surface: 'plugin.slot', spec: { id: 'missing', target: 'owner/resilient', priority: 5 } },
    slotContribution('p-ok', 'ok', 'owner/resilient', { client: { module: 'ok.tsx', export: 'OkItem' } }),
  ])
  const prevErr = console.error
  console.error = () => {}
  try {
    const panes = e('div', null, e(PluginSlot, { name: 'resilient' }), e(PluginSlot, { name: 'resilient', className: 'slot-box' }), e(PluginSlot, { name: 'resilient', inline: true }))
    await withSlot(resilientStore, panes, (host) => {
      const anchors = [...host.querySelectorAll<HTMLElement>('[data-helmx-slot="owner/resilient"]')]
      assert.equal(anchors.length, 3)
      assert.ok(anchors[0]!.tagName === 'DIV' && anchors[0]!.style.display === 'contents')
      assert.ok(anchors[1]!.classList.contains('slot-box') && anchors[1]!.style.display === '')
      assert.ok(anchors[2]!.tagName === 'SPAN' && anchors[2]!.style.display === 'contents')
      assert.match(anchors[0]!.textContent ?? '', /slot child crashed/)
      assert.match(anchors[0]!.textContent ?? '', /declares no client component reference/)
      assert.ok(anchors[0]!.querySelector('[data-ok="1"]') !== null)
    })
  } finally {
    console.error = prevErr
  }
})

test('createPluginClientHostPort.slots.collectItems：回退 conversationDetails 与 standby scopeTarget 评估', () => {
  const detailConv = makeConversation(77, { title: 'Detail-only conv', tags: ['special'], model: 'example/m1' })
  const detailPort = createPluginClientHostPort(makeTestStore({
    conversations: [], conversationDetails: { 77: { ...detailConv, entries: [] } },
    uiContributions: [slotContribution('p1', 'scoped', 'owner/detail-scope', { scope: { tags: ['special'] } })],
  }))
  assert.deepEqual(detailPort.slots.collectItems('owner/detail-scope', 77).map((i) => i.contributionId), ['scoped'])
  assert.equal(detailPort.slots.collectItems('owner/detail-scope', 999).length, 0)

  const standbyPort = createPluginClientHostPort(makeTestStore({
    uiContributions: [slotContribution('p1', 'by-profile', 'builtin:composer/toolbar', { scope: { profileIds: ['coder'], modelProviders: ['openai'] } })],
  }))
  assert.equal(standbyPort.slots.collectItems('builtin:composer/toolbar', undefined, { profileId: 'coder', tags: [], ownedBy: 'human', model: 'openai/gpt-5' }).length, 1)
  assert.equal(standbyPort.slots.collectItems('builtin:composer/toolbar', undefined, { profileId: 'assistant', tags: [], ownedBy: 'human', model: 'openai/gpt-5' }).length, 0)
  assert.equal(standbyPort.slots.collectItems('builtin:composer/toolbar', undefined).length, 0)
})
