/**
 * 插件中心 Screen 快捷打开测试：
 * PluginCard / PluginDetailDialog 快捷主屏与分屏打开、停用/无 Screen/无 Provider 隐藏、enabled+failed 恢复路径。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import type { PluginManifestProjection, PluginSummary } from '@helmx/protocol'
import { actClick, ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { withFetchJson } from './helpers/fetch-stub.js'
import { makePlugin } from './helpers/fixtures.js'
import { PluginCard } from '../src/plugins/PluginCard.js'
import { pluginHasOpenableScreen } from '../src/plugins/plugin-card-model.js'
import { PluginDetailDialog } from '../src/plugins/PluginDetailDialog.js'
import { makeTestStore } from './helpers/store.js'
import { withStoreRoot } from './helpers/host-store.js'
import type { HelmxStoreValue } from '../src/lib/types.js'

ensureHappyDom()
afterEach(resetHappyDom)
const e = React.createElement

const APP_PLUGIN = makePlugin({ id: 'todo-app', name: '待办应用', version: '1.0.0', enabled: true })
const SCREEN_UI: HelmxStoreValue['uiContributions'] = [
  { pluginId: 'todo-app', surface: 'screen', spec: { id: 'main', label: '待办台', client: { module: 'index.tsx', export: 'Main' } } },
  { pluginId: 'todo-app', surface: 'screen', spec: { id: 'stats', label: '统计', client: { module: 'index.tsx', export: 'Stats' } } },
] as HelmxStoreValue['uiContributions']

const drawerRoutes = (plugin: PluginSummary) => {
  const manifest: PluginManifestProjection = {
    id: plugin.id, name: plugin.name, enabled: plugin.enabled, status: plugin.status ?? 'active',
    dependencies: [], hooks: [], actions: [], tools: [], ui: [], routes: [], docs: [],
    configFields: [], providers: [], services: [], clientModules: [],
  }
  return { [`/api/plugins/${plugin.id}/config`]: { pluginId: plugin.id, schema: { type: 'object', additionalProperties: false, properties: {} }, values: {} }, [`/api/plugins/${plugin.id}/manifest`]: manifest }
}

test('PluginCard：enabled+Screen 渲染主屏/分屏按钮且阻止冒泡；停用/无 Screen/无 Provider 不渲染', async () => {
  const selections: string[] = []
  const store = makeTestStore({ plugins: [APP_PLUGIN], uiContributions: SCREEN_UI })
  await withStoreRoot(store, e(PluginCard, { plugin: APP_PLUGIN, selected: false, onSelect: () => selections.push('card'), onToggle: () => {} }), async ({ host }) => {
    const openBtn = host.querySelector<HTMLButtonElement>('.plugin-card-open-btn')!
    const splitBtn = host.querySelector<HTMLButtonElement>('.plugin-card-split-btn')!
    assert.ok(splitBtn.classList.contains('split-toggle-btn'))

    await actClick(splitBtn)
    assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'todo-app', screenId: 'main' })
    assert.deepEqual(selections, [])

    await actClick(openBtn)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'todo-app', screenId: 'main' })
    assert.equal(store.getRightTarget(), null)
    assert.deepEqual(selections, [])
  })

  for (const plugin of [makePlugin({ id: 'todo-app', enabled: false }), APP_PLUGIN]) {
    await withStoreRoot(
      makeTestStore({ plugins: [plugin], uiContributions: plugin.enabled ? [] : SCREEN_UI }),
      e(PluginCard, { plugin, selected: false, onSelect: () => {}, onToggle: () => {} }),
      ({ host }) => { assert.ok(host.querySelector('.plugin-card-open-btn') === null && host.querySelector('.plugin-card-split-btn') === null) },
    )
  }

  await withMountedRoot(e(PluginCard, { plugin: APP_PLUGIN, selected: false, onSelect: () => {}, onToggle: () => {} }), ({ host }) => {
    assert.ok(host.querySelector('.plugin-card-open-btn') === null && host.querySelector('.plugin-card-split-btn') === null)
  })
})

test('PluginDetailDialog 主/分屏打开与 enabled=true+failed 故障态隐藏入口并保留停用恢复', async () => {
  const store = makeTestStore({ plugins: [APP_PLUGIN], uiContributions: SCREEN_UI })
  await withFetchJson(drawerRoutes(APP_PLUGIN), () =>
    withStoreRoot(store, e(PluginDetailDialog, { plugin: APP_PLUGIN, open: true, inline: true, onClose: () => {}, onToggleEnabled: async () => {}, toggling: false }), async ({ host }) => {
      const bar = host.querySelector('.plugin-dialog-screen-actions')!
      const splitBtn = bar.querySelector<HTMLButtonElement>('.plugin-dialog-split-btn')!
      const primaryBtn = [...bar.querySelectorAll<HTMLButtonElement>('button')].find((b) => b !== splitBtn)!
      await actClick(splitBtn)
      const rightAfterSplit = store.getRightTarget()
      await actClick(primaryBtn)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'todo-app', screenId: 'main' })
      assert.deepEqual(rightAfterSplit, { kind: 'screen', pluginId: 'todo-app', screenId: 'main' })
    }),
  )

  const failedPlugin = makePlugin({
    id: 'todo-app', name: '待办应用', version: '1.0.0', enabled: true, status: 'failed',
    error: { code: 'plugin_dependency_not_enabled', message: 'Dependency base was force-disabled', stage: 'enable' },
  })
  const failedStore = makeTestStore({ plugins: [failedPlugin], uiContributions: SCREEN_UI })
  assert.equal(pluginHasOpenableScreen(failedStore.getGroupedUi(), failedPlugin), false)

  const toggled: boolean[] = []
  await withFetchJson(drawerRoutes(failedPlugin), () =>
    withStoreRoot(
      failedStore,
      e(React.Fragment, null,
        e(PluginCard, { plugin: failedPlugin, selected: false, onSelect: () => {}, onToggle: (next) => { toggled.push(next) } }),
        e(PluginDetailDialog, { plugin: failedPlugin, open: true, inline: true, onClose: () => {}, onToggleEnabled: async () => {}, toggling: false }),
      ),
      async ({ host }) => {
        const card = host.querySelector('.plugin-card')!
        assert.ok(!card.classList.contains('is-enabled') && card.classList.contains('is-disabled') && card.classList.contains('is-failed'))
        assert.ok(host.querySelector('.plugin-card-open-btn') === null && host.querySelector('.plugin-card-split-btn') === null)
        const sw = host.querySelector<HTMLButtonElement>('[role="switch"]')!
        assert.equal(sw.getAttribute('aria-checked'), 'true')
        await actClick(sw)
        assert.deepEqual(toggled, [false])

        const bar = host.querySelector('.plugin-dialog-screen-actions')!
        assert.ok(bar.querySelector('.plugin-dialog-split-btn') === null)
        assert.deepEqual([...bar.querySelectorAll('button')].map((b) => b.textContent?.trim()), ['Disable plugin'])
        assert.equal(host.querySelectorAll('.plugin-diagnostic-message').length, 1)
      },
    ),
  )
})
