/**
 * 插件包管理 Web 交互测试 (plugin-package-ui)：PluginInstallModal / PluginDetailDialog / PluginCard / PluginCenter。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React, { act, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginInstallResult, PluginRemoveResult, PluginSummary, PluginUpdateResult } from '@helmx/protocol'
import { withApiStubs } from './helpers/fetch-stub.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makePlugin } from './helpers/fixtures.js'
import { ApiClientError, pluginsApi } from '../src/lib/api.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import type { ResolvedTarget } from '../src/lib/types.js'

ensureHappyDom()
const e = React.createElement
const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { PluginInstallModal } = await import('../src/plugins/PluginInstallModal.js')
const { PluginDetailDialog } = await import('../src/plugins/PluginDetailDialog.js')
const { PluginCard } = await import('../src/plugins/PluginCard.js')
const { PluginCenter } = await import('../src/plugins/PluginCenter.js')

afterEach(resetHappyDom)

const makeManagedPlugin = (partial: Partial<PluginSummary> = {}): PluginSummary =>
  makePlugin({ id: 'my-plugin', name: '我的外部插件', version: '1.0.0', enabled: false, managed: { source: { kind: 'npm', raw: 'npm:my-plugin@1.0.0', spec: 'my-plugin@1.0.0' }, installId: 'rec-1', installedVersion: '1.0.0', installedAt: Date.UTC(2026, 0, 15, 8, 30, 0) }, ...partial })

const installResult = (pluginId: string): PluginInstallResult => ({
  record: { id: 'rec-1', pluginId, source: { kind: 'npm', raw: `npm:${pluginId}@1.0.0`, spec: `${pluginId}@1.0.0` }, installPath: `/data/plugins/${pluginId}`, version: '1.0.0', installedAt: Date.now(), updatedAt: Date.now() },
  summary: makeManagedPlugin({ id: pluginId }),
})

const updateResult = (id: string, opts: { version?: string; raw?: string; spec?: string; changed?: boolean } = {}): PluginUpdateResult => {
  const version = opts.version ?? '1.0.0'
  return { record: { id: `rec-${id}`, pluginId: id, source: { kind: 'npm', raw: opts.raw ?? `npm:${id}@${version}`, spec: opts.spec ?? `${id}@${version}` }, installPath: `/data/plugins/${id}`, version, installedAt: 1, updatedAt: 2 }, summary: makeManagedPlugin({ id, version }), changed: opts.changed ?? version !== '1.0.0', previousVersion: '1.0.0' }
}

const drawerEl = (props: Partial<ComponentProps<typeof PluginDetailDialog>> = {}) =>
  e(PluginDetailDialog, { plugin: makeManagedPlugin(), open: true, inline: true, onClose: () => {}, onToggleEnabled: async () => {}, toggling: false, ...props })
const modalEl = (props: Partial<ComponentProps<typeof PluginInstallModal>> = {}) =>
  e(PluginInstallModal, { open: true, inline: true, onClose: () => {}, onInstalled: () => {}, ...props })
const primaryInstallBtn = (root: ParentNode): HTMLButtonElement =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Install') && b.className.includes('btn-primary'))!
const emptyConfig = async () => ({ values: {}, schema: { type: 'object', additionalProperties: false, properties: {} } })
const assertMatches = (text: string, patterns: ReadonlyArray<RegExp>): void => { for (const re of patterns) assert.match(text, re) }

test('PluginInstallModal & PluginDetailDialog：SSR 安全提示、包管理区块与 zh-CN 文案', () => {
  const modalHtml = renderToString(modalEl())
  assertMatches(modalHtml, [/Install plugin/, /run inside the Hub process/, /not sandboxed/, /Enable after install/, /helmx-modal-backdrop/, /helmx-modal-header/, /helmx-modal-footer/, /plugin-install-modal/])
  assert.doesNotMatch(modalHtml, /helmx-field-horizontal|[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)

  assertMatches(renderToString(drawerEl()), [/Package/, /npm:my-plugin@1\.0\.0/, /data-source-kind="npm"/, /Update plugin/, /Change source/, /Uninstall plugin/])
  assert.doesNotMatch(renderToString(drawerEl({ plugin: makePlugin({ id: 'builtin:workflow', name: '工作流引擎', version: '1.2.0' }) })), /Package|Uninstall plugin/)

  const zhStore = makeTestStore({ locale: 'zh-CN' })
  const zhInstall = renderToString(e(HostStoreProviders, { value: zhStore }, modalEl()))
  assertMatches(zhInstall, [/安装插件/, /安装来源/, /安装后启用/, /安装后保持停用/, /插件在 Hub 进程内运行/, /取消/])
  assert.doesNotMatch(zhInstall, /Install plugin/)

  const zhDrawer = renderToString(e(HostStoreProviders, { value: zhStore }, drawerEl({ plugin: makeManagedPlugin({ name: { en: 'My Plugin', 'zh-CN': '我的外部插件' } }) })))
  assertMatches(zhDrawer, [/包管理/, /来源/, /更换来源/, /已安装版本/, /安装时间/, /更新插件/, /卸载插件/])
  assert.doesNotMatch(zhDrawer, /Update plugin/)
})

test('PluginInstallModal：实时来源识别、安装提交（enable 开关）、502 失败与 422 doctor 检查', async () => {
  await withMountedRoot(modalEl(), async ({ container }) => {
    assert.ok(container.querySelector('.helmx-modal-backdrop .plugin-install-modal'))
    const input = container.querySelector<HTMLInputElement>('#plugin-install-source')!
    await actType(input, 'npm:pkg@1.0.0')
    assert.equal(container.querySelector('.plugin-source-hint')?.getAttribute('data-source-kind'), 'npm')
    assert.match(container.querySelector('.plugin-source-hint')?.textContent ?? '', /npm package/)
    await actType(input, '/abs/path')
    assert.equal(container.querySelector('.plugin-source-hint')?.getAttribute('data-source-kind'), 'local')
    await actType(input, 'garbage')
    const hint = container.querySelector('.plugin-source-hint')!
    assert.ok(hint.getAttribute('data-source-kind') === 'unknown' && /is-unknown/.test(hint.className) && primaryInstallBtn(container).disabled)
  })

  let captured: { source: string; enable?: boolean } = { source: '' }; let installedId: string | null = null; let closeCount = 0
  await withApiStubs(pluginsApi, { install: async (source, enable) => { captured = { source, enable }; return installResult('my-plugin') } }, () =>
    withMountedRoot(modalEl({ onClose: () => { closeCount++ }, onInstalled: (id) => { installedId = id } }), async ({ container }) => {
      await actType(container.querySelector<HTMLInputElement>('#plugin-install-source')!, 'npm:my-plugin@1.0.0')
      await actClick(container.querySelector<HTMLButtonElement>('button[role="switch"]')!)
      await actClick(primaryInstallBtn(container))
      assert.deepEqual([captured, installedId, closeCount >= 1], [{ source: 'npm:my-plugin@1.0.0', enable: true }, 'my-plugin', true])
    }),
  )

  let errMode: '502' | '422' = '502'; let defaultEnable: boolean | undefined
  await withApiStubs(pluginsApi, {
    install: async (_s, enable) => {
      defaultEnable = enable
      if (errMode === '502') throw new ApiClientError('install_failed', 'registry unreachable', 502)
      throw new ApiClientError('plugin_package_doctor_failed', '预检失败', 422, {
        source: { kind: 'local', raw: '/plugins/foo', path: '/plugins/foo' }, staging: '/data/plugins/.staging/abc',
        report: { dir: '/data/plugins/.staging/abc', ok: false, checks: [{ id: 'manifest', label: '清单检查' }, { id: 'backend', label: '后端加载', error: { code: 'entry_missing', message: 'dist/index.js 不存在' } }] },
      })
    },
  }, () => withMountedRoot(modalEl(), async ({ container }) => {
    const input = container.querySelector<HTMLInputElement>('#plugin-install-source')!
    await actType(input, 'git:https://github.com/u/r.git@main'); await actClick(primaryInstallBtn(container))
    assert.equal(defaultEnable, false)
    assert.match(container.querySelector('.callout-error')?.textContent ?? '', /registry unreachable/)

    errMode = '422'
    await actType(input, '/plugins/foo'); await actClick(primaryInstallBtn(container))
    const box = container.querySelector('.plugin-install-doctor')!
    const checks = box.querySelectorAll('.plugin-doctor-check')
    assert.deepEqual([box.getAttribute('data-doctor-ok'), checks.length, checks[0]?.classList.contains('is-failed'), checks[1]?.classList.contains('is-failed')], ['false', 2, false, true])
    assertMatches(box.textContent ?? '', [/清单检查/, /entry_missing: dist\/index\.js 不存在/])
  }))
})

test('PluginDetailDialog：受管包更新、换源与 422 诊断、卸载确认及 409 在途任务拦截', async () => {
  const updateCalls: Array<{ id: string; source?: string }> = []; let pkgChanged = 0; let mode: 'unchanged' | 'changed' | 'doctor' = 'unchanged'
  await withApiStubs(pluginsApi, {
    getConfig: emptyConfig,
    update: async (id, opts) => {
      updateCalls.push({ id, source: opts?.source })
      if (mode === 'doctor') throw new ApiClientError('plugin_package_doctor_failed', 'doctor failed', 422, { report: { dir: '/staging/p', ok: false, checks: [{ id: 'manifest', label: 'Manifest check' }, { id: 'backend', label: 'Backend load', error: { code: 'bad_entry', message: 'broken' } }] } })
      return updateResult(id, mode === 'unchanged' ? { changed: false } : { version: '2.0.0', raw: opts?.source, spec: 'my-plugin@^2.0.0', changed: true })
    },
  }, async () => {
    const store = makeTestStore()
    await withStoreRoot(store, drawerEl({ onPackageChanged: () => { pkgChanged++ } }), async ({ container }) => {
      await actClick(buttonByText(container, 'Update plugin')!)
      assert.deepEqual([updateCalls[0], pkgChanged], [{ id: 'my-plugin', source: undefined }, 1])
      assert.equal(container.querySelector('[role="dialog"] [role="status"]')?.textContent, '我的外部插件: Source unchanged at 1.0.0')
      assert.deepEqual(store.getNotices(), [])

      mode = 'changed'
      await actClick(buttonByText(container, 'Change source')!)
      await actType(container.querySelector<HTMLInputElement>('input[aria-label="Change source"]')!, 'npm:my-plugin@^2.0.0')
      await actClick(buttonByText(container, 'Update plugin')!)
      assert.deepEqual(updateCalls[1], { id: 'my-plugin', source: 'npm:my-plugin@^2.0.0' })
      assert.ok(container.querySelector('input[aria-label="Change source"]') === null)

      mode = 'doctor'
      await actClick(buttonByText(container, 'Update plugin')!)
      assert.match(container.querySelector('.plugin-install-doctor')?.textContent ?? '', /bad_entry: broken/)
    })
  })

  let removedId = ''; let closeCount = 0; let removeChanged = 0; let fail409 = false
  await withApiStubs(pluginsApi, {
    getConfig: emptyConfig,
    remove: async (id): Promise<PluginRemoveResult> => {
      if (fail409) throw new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409)
      removedId = id; return { pluginId: id, installPath: '/data/plugins/my-plugin', wasEnabled: false, installId: 'rec-1' }
    },
  }, async () => {
    await withMountedRoot(drawerEl({ plugin: makeManagedPlugin({ enabled: true }), onClose: () => { closeCount++ }, onPackageChanged: () => { removeChanged++ }, onRemoved: () => { closeCount++ } }), async ({ container }) => {
      await actClick(buttonByText(container, 'Uninstall plugin')!)
      const box = container.querySelector('[role="alertdialog"]')!
      assert.ok(container.querySelector('.helmx-modal-backdrop .plugin-remove-confirm') && /cannot be undone/.test(box.textContent ?? '') && removedId === '')
      await actClick(buttonByText(box, 'Confirm uninstall')!)
      assert.equal(removedId, 'my-plugin')
      assert.ok(closeCount >= 1 && removeChanged === 1)
    })

    fail409 = true; let removedCb = 0
    await withMountedRoot(drawerEl({ onRemoved: () => { removedCb++ } }), async ({ container }) => {
      await actClick(buttonByText(container, 'Uninstall plugin')!)
      await actClick(buttonByText(container.querySelector('[role="alertdialog"]')!, 'Confirm uninstall')!)
      assertMatches(container.querySelector('.callout-error')?.textContent ?? '', [/plugin_has_live_tasks/, /live tasks/])
      assert.ok(removedCb === 0 && container.querySelector('.helmx-modal') !== null)
    })
  })
})

test('PluginDetailDialog：更新与启停互斥，延迟更新结算后恢复按钮', async () => {
  const gate = deferred<PluginUpdateResult>()
  const pendingUpdate = deferred<PluginUpdateResult>()
  const store = makeTestStore({ locale: 'en' })
  let updates = 0
  let toggles = 0
  await withApiStubs(pluginsApi, {
    getConfig: emptyConfig,
    update: async () => { updates++; return updates === 1 ? gate.promise : pendingUpdate.promise },
  }, () => withStoreRoot(store, drawerEl({ onToggleEnabled: async () => { toggles++ } }), async ({ container, rerender }) => {
    const update = buttonByText(container, 'Update plugin')
    const enable = buttonByText(container, 'Enable plugin')
    await act(async () => {
      update.click()
      enable.click()
    })
    assert.equal(updates, 1)
    assert.equal(toggles, 0)
    assert.ok(enable.disabled)
    assert.ok(buttonByText(container, 'Updating').disabled)

    await act(async () => gate.resolve(updateResult('my-plugin')))
    assert.equal(buttonByText(container, 'Update plugin').disabled, false)
    await actClick(enable)
    assert.equal(toggles, 1)
    assert.deepEqual(store.getNotices(), [])

    await actClick(buttonByText(container, 'Update plugin'))
    await rerender(drawerEl({ open: false }))
    await act(async () => pendingUpdate.resolve(updateResult('my-plugin', { version: '2.0.0' })))
    const [result] = store.getNotices()
    assert.match(result?.title ?? '', /2\.0\.0/)
    assert.equal(store.getNotices().length, 1)
  }))
})

test('PluginDetailDialog：延迟停用期间拦截更新按钮和快捷提交，保留强制停用确认', async () => {
  const gate = deferred<void>()
  const forceFlags: Array<boolean | undefined> = []
  let updates = 0
  const plugin = makeManagedPlugin({ enabled: true })
  await withApiStubs(pluginsApi, {
    getConfig: emptyConfig,
    update: async () => { updates++; return updateResult(plugin.id) },
  }, () => withMountedRoot(drawerEl({
    plugin,
    onToggleEnabled: async (_plugin, _enabled, options) => {
      forceFlags.push(options?.force)
      if (!options?.force) await gate.promise
    },
  }), async ({ container }) => {
    await actClick(buttonByText(container, 'Change source'))
    const update = buttonByText(container, 'Update plugin')
    const disable = buttonByText(container, 'Disable plugin')
    await act(async () => {
      disable.click()
      update.click()
    })
    assert.ok(update.disabled)
    await actKey(container.querySelector('input[aria-label="Change source"]'), 'Enter', { ctrlKey: true })
    assert.equal(updates, 0)

    await act(async () => gate.reject(new ApiClientError('plugin_in_use', 'Plugin is in use', 409, {
      usages: [{ kind: 'cron_job', id: 'nightly', label: 'Nightly job' }],
    })))
    const confirmation = container.querySelector('.callout-warn')!
    assert.match(confirmation.textContent ?? '', /Nightly job/)
    await actClick(buttonByText(confirmation, 'Force disable'))
    assert.deepEqual(forceFlags, [undefined, true])
    assert.ok(container.querySelector('.callout-warn') === null)
    await actClick(update)
    assert.equal(updates, 1)
  }))
})

test('PluginCard、PluginCenter 集成（安装/全部更新/单卡更新）与键盘快捷键', async () => {
  assert.doesNotMatch(renderToString(e(PluginCard, { plugin: makeManagedPlugin({ id: 'builtin:workflow', managed: undefined }), selected: false, onSelect: () => {}, onToggle: () => {}, onUpdate: () => {} })), /plugin-card-update-btn/)
  let cardSelect = 0; let cardUpdate = 0
  await withMountedRoot(e(PluginCard, { plugin: makeManagedPlugin(), selected: false, onSelect: () => { cardSelect++ }, onToggle: () => {}, onUpdate: () => { cardUpdate++ } }), async ({ container }) => {
    await actClick(container.querySelector<HTMLButtonElement>('.plugin-card-update-btn')!)
    assert.deepEqual([cardUpdate, cardSelect], [1, 0])
  })

  const builtin = makePlugin({ id: 'builtin:mentions', name: '角色点名', version: '1.0.0' })
  const managedA = makeManagedPlugin({ id: 'ext-a', name: 'Ext A', version: '1.0.0' })
  const managedB = makeManagedPlugin({ id: 'ext-b', name: 'Ext B', version: '1.0.0' })
  assert.doesNotMatch(renderToString(e(HostStoreProviders, { value: makeTestStore({ plugins: [builtin], primaryTarget: { kind: 'plugins' } }) }, e(PluginCenter))), /Update all/)

  let serverPlugins: PluginSummary[] = [builtin]; const syncedLists: PluginSummary[][] = []; const openedTargets: unknown[] = []
  await withApiStubs(pluginsApi, { install: async () => installResult('my-plugin'), list: async () => serverPlugins }, async () => {
    const store = makeTestStore({ plugins: [builtin], primaryTarget: { kind: 'plugins' } })
    const realSync = store.actions.syncPlugins
    stubStoreActions(store, {
      syncPlugins: (l) => { syncedLists.push(l); realSync(l) },
      openTarget: (t) => { openedTargets.push(t); store.navActions.applyPrimaryTarget(typeof t === 'string' ? { kind: 'plugins' } : (t as ResolvedTarget)) },
    })
    await withStoreRoot(store, e(PluginCenter, { inlineDialog: true }), async ({ container }) => {
      await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="Install plugin"]')!)
      const modal = container.querySelector('.helmx-modal-backdrop .plugin-install-modal')!
      serverPlugins = [builtin, makeManagedPlugin()]
      await actType(modal.querySelector<HTMLInputElement>('#plugin-install-source')!, 'npm:my-plugin@1.0.0')
      await actClick(primaryInstallBtn(modal))
      assert.deepEqual([openedTargets.at(-1), syncedLists.length, syncedLists[0]?.length, container.querySelector('.plugin-install-modal')], [{ kind: 'plugins', pluginId: 'my-plugin' }, 1, 2, null])
      assert.deepEqual(store.getNotices().map(({ level, title, body }) => ({ level, title, body })), [
        { level: 'success', title: 'Installed my-plugin', body: undefined },
      ])
    })
  })

  const updateOrder: string[] = []
  const failures = new Map<string, ApiClientError>()
  let listCalls = 0
  await withApiStubs(pluginsApi, {
    list: async () => { listCalls += 1; return [builtin, managedA, managedB] },
    update: async (id) => {
      updateOrder.push(id)
      const error = failures.get(id)
      if (error) throw error
      return updateResult(id, { version: id === 'ext-a' ? '2.0.0' : '1.0.0', changed: id === 'ext-a' })
    },
  }, async () => {
    const store = makeTestStore({ plugins: [builtin, managedA, managedB], primaryTarget: { kind: 'plugins' } })
    await withStoreRoot(store, e(PluginCenter, { inlineDialog: true }), async ({ container }) => {
      const updateAll = container.querySelector<HTMLButtonElement>('button[aria-label="Update all managed plugins"]')!
      assert.match(updateAll.textContent ?? '', /Update all \(2\)/)
      await actClick(updateAll)
      assert.deepEqual([updateOrder, listCalls], [['ext-a', 'ext-b'], 1])
      const notices = () => store.getNotices().map(({ level, title, body }) => ({ level, title, body }))
      assert.deepEqual(notices(), [
        { level: 'success', title: 'Plugin batch update complete (1 updated, 1 unchanged)', body: undefined },
      ])

      failures.set('ext-b', new ApiClientError('plugin_has_live_tasks', 'busy', 409))
      updateOrder.length = 0
      await actClick(updateAll)
      assert.deepEqual(updateOrder, ['ext-a', 'ext-b'])
      assert.equal(notices().length, 2)
      assert.equal(notices()[1]?.level, 'warning')
      assert.match(notices()[1]?.title ?? '', /1 updated, 1 failed/)
      assert.match(notices()[1]?.body ?? '', /Ext B: .*plugin_has_live_tasks/)

      failures.set('ext-a', new ApiClientError('plugin_in_use', 'Required by another plugin', 409))
      await actClick(updateAll)
      assert.equal(notices().length, 3)
      assert.equal(notices()[2]?.level, 'error')
      assert.equal(notices()[2]?.title, 'All plugin updates failed (2)')
      assertMatches(notices()[2]?.body ?? '', [/Ext A: .*plugin_in_use: Required by another plugin/, /Ext B: .*plugin_has_live_tasks/])

      failures.clear()
      updateOrder.length = 0
      await actClick(container.querySelector<HTMLButtonElement>('[data-plugin-id="ext-a"] .plugin-card-update-btn')!)
      assert.deepEqual([updateOrder, listCalls], [['ext-a'], 4])
      assert.deepEqual(notices().at(-1), { level: 'success', title: 'Ext A: Updated to 2.0.0 (was 1.0.0)', body: undefined })
    })
  })

  // 键盘：自动聚焦、IME 拦截 Enter、Mod+Enter 保存配置
  const installCalls: string[] = []; const setConfigCalls: unknown[] = []; const kbUpdates: string[] = []
  await withApiStubs(pluginsApi, {
    install: async (s) => { installCalls.push(s); return installResult('my-plugin') },
    getConfig: async () => ({ values: { endpoint: 'https://old.example' }, schema: { type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string', title: 'Endpoint' } } } }),
    setConfig: async (id, values) => { setConfigCalls.push({ id, values }); return { ok: true } },
    update: async (id) => { kbUpdates.push(id); return updateResult(id, { version: '2.0.0', changed: true }) },
  }, () => withStoreRoot(makeTestStore(), modalEl(), async ({ container, rerender }) => {
    const imeEnter = async (el: HTMLElement) => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'isComposing', { value: true })
      await act(async () => { el.dispatchEvent(ev) })
    }
    const src = container.querySelector<HTMLInputElement>('#plugin-install-source')!
    assert.ok(document.activeElement === src)
    await actType(src, 'npm:my-plugin@1.0.0'); await imeEnter(src); assert.equal(installCalls.length, 0)
    await actKey(src, 'Enter'); assert.deepEqual(installCalls, ['npm:my-plugin@1.0.0'])

    await rerender(drawerEl())
    const endpoint = container.querySelector<HTMLInputElement>('input[aria-label="Endpoint"]')!
    await actKey(endpoint, 'Enter', { ctrlKey: true })
    assert.deepEqual(setConfigCalls, [])
    await actType(endpoint, 'https://new.example')
    await actKey(endpoint, 'Enter', { ctrlKey: true })
    assert.deepEqual(setConfigCalls, [{ id: 'my-plugin', values: { endpoint: 'https://new.example' } }])

    await actClick(buttonByText(container, 'Change source')!)
    const edit = container.querySelector<HTMLInputElement>('input[aria-label="Change source"]')!
    await actType(edit, 'npm:my-plugin@2.0.0'); await imeEnter(edit); assert.equal(kbUpdates.length, 0)
    await actKey(edit, 'Enter'); assert.deepEqual(kbUpdates, ['my-plugin'])
  }))
})
