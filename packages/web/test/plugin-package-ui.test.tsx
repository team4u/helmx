/**
 * 插件包管理 Web 交互测试 (plugin-package-ui)
 * 覆盖 PluginInstallModal、PluginDetailDrawer（受管包更新/卸载/换源）与 PluginCenter 集成。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginInstallResult, PluginRemoveResult, PluginSummary, PluginUpdateResult } from '@helmx/protocol'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { mountWithTestStore } from './helpers/center-harness.js'
import { ApiClientError, pluginsApi } from '../src/lib/api.js'
import { makeTestStore } from './helpers/store.js'
import type { ResolvedTarget } from '../src/lib/types.js'

ensureHappyDom()
const e = React.createElement
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { PluginInstallModal } = await import('../src/plugins/PluginInstallModal.js')
const { PluginDetailDrawer } = await import('../src/plugins/PluginDetailDrawer.js')
const { PluginCard } = await import('../src/plugins/PluginCard.js')
const { PluginCenter } = await import('../src/plugins/PluginCenter.js')

function makeManagedPlugin(partial: Partial<PluginSummary> = {}): PluginSummary {
  return makePlugin({
    id: 'my-plugin',
    name: '我的外部插件',
    version: '1.0.0',
    enabled: false,
    managed: {
      source: { kind: 'npm', raw: 'npm:my-plugin@1.0.0', spec: 'my-plugin@1.0.0' },
      installId: 'rec-1',
      installedVersion: '1.0.0',
      installedAt: Date.UTC(2026, 0, 15, 8, 30, 0),
    },
    ...partial,
  })
}

function installResult(pluginId: string): PluginInstallResult {
  return {
    record: {
      id: 'rec-1',
      pluginId,
      source: { kind: 'npm', raw: `npm:${pluginId}@1.0.0`, spec: `${pluginId}@1.0.0` },
      installPath: `/data/plugins/${pluginId}`,
      version: '1.0.0',
      installedAt: Date.now(),
      updatedAt: Date.now(),
    },
    summary: makeManagedPlugin({ id: pluginId }),
  }
}

function updateResult(
  id: string,
  opts: { version?: string; raw?: string; spec?: string; changed?: boolean } = {},
): PluginUpdateResult {
  const version = opts.version ?? '1.0.0'
  return {
    record: {
      id: `rec-${id}`,
      pluginId: id,
      source: { kind: 'npm', raw: opts.raw ?? `npm:${id}@${version}`, spec: opts.spec ?? `${id}@${version}` },
      installPath: `/data/plugins/${id}`,
      version,
      installedAt: 1,
      updatedAt: 2,
    },
    summary: makeManagedPlugin({ id, version }),
    changed: opts.changed ?? version !== '1.0.0',
    previousVersion: '1.0.0',
  }
}

function drawerEl(props: Partial<ComponentProps<typeof PluginDetailDrawer>> = {}): React.ReactElement {
  return e(PluginDetailDrawer, {
    plugin: makeManagedPlugin(),
    open: true,
    inline: true,
    onClose: () => {},
    onToggleEnabled: async () => {},
    toggling: false,
    ...props,
  })
}

function modalEl(props: Partial<ComponentProps<typeof PluginInstallModal>> = {}): React.ReactElement {
  return e(PluginInstallModal, { open: true, inline: true, onClose: () => {}, onInstalled: () => {}, ...props })
}

function primaryInstallBtn(root: ParentNode): HTMLButtonElement {
  const btn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent?.includes('Install') && b.className.includes('btn-primary'),
  )
  assert.ok(btn !== undefined, 'expected primary Install button')
  return btn
}

async function withPluginsApiStubs<T>(
  stubs: Partial<Pick<typeof pluginsApi, 'install' | 'list' | 'getConfig' | 'setConfig' | 'update' | 'remove'>>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = {
    install: pluginsApi.install,
    list: pluginsApi.list,
    getConfig: pluginsApi.getConfig,
    setConfig: pluginsApi.setConfig,
    update: pluginsApi.update,
    remove: pluginsApi.remove,
  }
  Object.assign(pluginsApi, stubs)
  try {
    return await fn()
  } finally {
    Object.assign(pluginsApi, orig)
  }
}

const emptyConfig = async () => ({ values: {}, schema: {} })

// 1. PluginInstallModal：SSR 与来源识别
test('PluginInstallModal：SSR 渲染安全提示、来源输入与安装后启用开关', () => {
  const html = renderToString(modalEl())
  for (const re of [
    /Install plugin/,
    /run inside the Hub process/,
    /not sandboxed/,
    /Enable after install/,
    /helmx-modal-backdrop/,
    /helmx-modal-header/,
    /helmx-modal-footer/,
    /plugin-install-modal/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /helmx-field-horizontal/)
  assert.doesNotMatch(html, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)
})

test('PluginInstallModal：输入旁来源识别提示随输入实时变化', async () => {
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
    assert.equal(hint.getAttribute('data-source-kind'), 'unknown')
    assert.match(hint.className, /is-unknown/)
    assert.equal(primaryInstallBtn(container).disabled, true)
  })
})

// 2. PluginInstallModal：安装请求、失败诊断与 422 doctor 检查
test('PluginInstallModal：安装请求携带 source 与 enable，成功后回调并关闭', async () => {
  let capturedSource = ''
  let capturedEnable: boolean | undefined
  let installedId: string | null = null
  let closeCount = 0

  await withPluginsApiStubs(
    {
      install: async (source, enable) => {
        capturedSource = source
        capturedEnable = enable
        return installResult('my-plugin')
      },
    },
    () =>
      withMountedRoot(
        modalEl({ onClose: () => { closeCount++ }, onInstalled: (id) => { installedId = id } }),
        async ({ container }) => {
          await actType(container.querySelector<HTMLInputElement>('#plugin-install-source')!, 'npm:my-plugin@1.0.0')
          await actClick(container.querySelector<HTMLButtonElement>('button[role="switch"]')!)
          await actClick(primaryInstallBtn(container))
          assert.equal(capturedSource, 'npm:my-plugin@1.0.0')
          assert.equal(capturedEnable, true)
          assert.equal(installedId, 'my-plugin')
          assert.ok(closeCount >= 1)
        },
      ),
  )
})

test('PluginInstallModal：默认不启用（enable 不上送），失败展示错误诊断', async () => {
  let capturedEnable: boolean | undefined
  await withPluginsApiStubs(
    {
      install: async (_source, enable) => {
        capturedEnable = enable
        throw new ApiClientError('install_failed', 'registry unreachable', 502)
      },
    },
    () =>
      withMountedRoot(modalEl(), async ({ container }) => {
        assert.ok(container.querySelector('.helmx-modal-backdrop .plugin-install-modal'))
        await actType(
          container.querySelector<HTMLInputElement>('#plugin-install-source')!,
          'git:https://github.com/u/r.git@main',
        )
        await actClick(primaryInstallBtn(container))
        assert.equal(capturedEnable, false)
        assert.match(container.querySelector('.callout-error')?.textContent ?? '', /registry unreachable/)
      }),
  )
})

test('PluginInstallModal：真实 Hub 422 失败时从 details.report 结构化渲染 doctor 检查', async () => {
  await withPluginsApiStubs(
    {
      install: async () => {
        throw new ApiClientError('plugin_package_doctor_failed', '插件包安装预检失败', 422, {
          source: { kind: 'local', raw: '/plugins/foo', path: '/plugins/foo' },
          staging: '/data/plugins/.staging/abc',
          report: {
            dir: '/data/plugins/.staging/abc',
            ok: false,
            checks: [
              { id: 'manifest', label: '清单检查' },
              { id: 'backend', label: '后端加载', error: { code: 'entry_missing', message: 'dist/index.js 不存在' } },
            ],
          },
        })
      },
    },
    () =>
      withMountedRoot(modalEl(), async ({ container }) => {
        assert.ok(container.querySelector('.helmx-modal-backdrop .plugin-install-modal'))
        await actType(container.querySelector<HTMLInputElement>('#plugin-install-source')!, '/plugins/foo')
        await actClick(primaryInstallBtn(container))
        const doctorBox = container.querySelector('.plugin-install-doctor')!
        assert.equal(doctorBox.getAttribute('data-doctor-ok'), 'false')
        const checks = doctorBox.querySelectorAll('.plugin-doctor-check')
        assert.equal(checks.length, 2)
        assert.equal(checks[0]?.classList.contains('is-failed'), false)
        assert.equal(checks[1]?.classList.contains('is-failed'), true)
        assert.match(doctorBox.textContent ?? '', /清单检查/)
        assert.match(doctorBox.textContent ?? '', /entry_missing: dist\/index\.js 不存在/)
      }),
  )
})

// 3. PluginDetailDrawer：受管包元数据、更新、卸载与 409
test('PluginDetailDrawer：managed 受管插件展示来源徽章、来源原文与包管理操作', () => {
  const html = renderToString(drawerEl())
  for (const re of [
    /Package/,
    /npm:my-plugin@1\.0\.0/,
    /data-source-kind="npm"/,
    /Update plugin/,
    /Change source/,
    /Uninstall plugin/,
  ]) {
    assert.match(html, re)
  }
})

test('PluginDetailDrawer：内置或未受管插件不展示包管理区块', () => {
  const html = renderToString(drawerEl({ plugin: makePlugin({
    id: 'builtin:workflow',
    name: '工作流引擎',
    version: '1.2.0',
  }) }))
  assert.doesNotMatch(html, /Package|Uninstall plugin/)
})

test('PluginDetailDrawer：更新操作调用 update 并回调刷新，changed=false 如实回显', async () => {
  let updatedId = ''
  let packageChangedCount = 0
  await withPluginsApiStubs(
    {
      getConfig: emptyConfig,
      update: async (id) => {
        updatedId = id
        return updateResult(id, { changed: false })
      },
    },
    async () => {
      const mounted = await mountWithTestStore(drawerEl({ onPackageChanged: () => { packageChangedCount++ } }))
      try {
        await actClick(buttonByText(mounted.container, 'Update plugin')!)
        assert.equal(updatedId, 'my-plugin')
        assert.equal(packageChangedCount, 1)
        assert.equal(mounted.store.getNotices().length, 1)
        assert.match(mounted.store.getNotices()[0]?.body ?? '', /Source unchanged/)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginDetailDrawer：卸载需 AlertDialog 确认，成功后关闭抽屉并刷新列表', async () => {
  let removedId = ''
  let closeCount = 0
  let packageChangedCount = 0
  await withPluginsApiStubs(
    {
      getConfig: emptyConfig,
      remove: async (id): Promise<PluginRemoveResult> => {
        removedId = id
        return { pluginId: id, installPath: '/data/plugins/my-plugin', wasEnabled: false, installId: 'rec-1' }
      },
    },
    () =>
      withMountedRoot(
        drawerEl({
          plugin: makeManagedPlugin({ enabled: true }),
          onClose: () => { closeCount++ },
          onPackageChanged: () => { packageChangedCount++ },
          onRemoved: () => { closeCount++ },
        }),
        async ({ container }) => {
          await actClick(buttonByText(container, 'Uninstall plugin')!)
          const confirmBox = container.querySelector('[role="alertdialog"]')!
          assert.ok(container.querySelector('.helmx-modal-backdrop .plugin-remove-confirm'))
          assert.match(confirmBox.textContent ?? '', /cannot be undone/)
          assert.equal(removedId, '')

          await actClick(buttonByText(confirmBox, 'Confirm uninstall')!)
          assert.equal(removedId, 'my-plugin')
          assert.ok(closeCount >= 1)
          assert.equal(packageChangedCount, 1)
        },
      ),
  )
})

test('PluginDetailDrawer：卸载 409 在途任务展示清晰诊断，不关闭抽屉', async () => {
  let removedCallbackCount = 0
  await withPluginsApiStubs(
    {
      getConfig: emptyConfig,
      remove: async () => { throw new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409) },
    },
    () =>
      withMountedRoot(drawerEl({ onRemoved: () => { removedCallbackCount++ } }), async ({ container }) => {
        await actClick(buttonByText(container, 'Uninstall plugin')!)
        await actClick(buttonByText(container.querySelector('[role="alertdialog"]')!, 'Confirm uninstall')!)
        const callout = container.querySelector('.callout-error')!
        assert.match(callout.textContent ?? '', /plugin_has_live_tasks/)
        assert.match(callout.textContent ?? '', /live tasks/)
        assert.equal(removedCallbackCount, 0)
        assert.ok(container.querySelector('.primary-drawer-content'))
      }),
  )
})

// 4. PluginCenter 集成与批量更新
test('PluginCenter 集成：安装成功后 syncPlugins 刷新列表并导航至新插件详情抽屉', async () => {
  const builtinPlugin = makePlugin({ id: 'builtin:mentions', name: '角色点名', version: '1.0.0' })
  let serverPlugins: PluginSummary[] = [builtinPlugin]
  const syncedLists: PluginSummary[][] = []
  const openedTargets: unknown[] = []

  await withPluginsApiStubs(
    { install: async () => installResult('my-plugin'), list: async () => serverPlugins },
    async () => {
      const mounted = await mountWithTestStore(e(PluginCenter, { inlineDrawer: true }), {
        plugins: [builtinPlugin],
        primaryTarget: { kind: 'plugins' },
      })
      const { container, store } = mounted
      const realSync = store.actions.syncPlugins
      ;(store.actions as unknown as { syncPlugins: (l: PluginSummary[]) => void }).syncPlugins = (l) => {
        syncedLists.push(l)
        realSync(l)
      }
      ;(store.actions as unknown as { openTarget: (t: unknown) => void }).openTarget = (t) => {
        openedTargets.push(t)
        store.navActions.applyPrimaryTarget(typeof t === 'string' ? { kind: 'plugins' } : (t as ResolvedTarget))
      }
      try {
        await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="Install plugin"]')!)
        const modal = container.querySelector('.helmx-modal-backdrop .plugin-install-modal')!
        serverPlugins = [builtinPlugin, makeManagedPlugin()]
        await actType(modal.querySelector<HTMLInputElement>('#plugin-install-source')!, 'npm:my-plugin@1.0.0')
        await actClick(primaryInstallBtn(modal))

        assert.deepEqual(openedTargets.at(-1), { kind: 'plugins', pluginId: 'my-plugin' })
        assert.equal(syncedLists.length, 1)
        assert.equal(syncedLists[0]?.length, 2)
        assert.ok(container.querySelector('.plugin-install-modal') === null)
        const notice = store.getNotices().find((n) => n.title === 'Plugin installed')!
        assert.equal(notice.level, 'info')
        assert.match(notice.body ?? '', /my-plugin/)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginInstallModal & PluginDetailDrawer：zh-CN locale 渲染中文安装模态与包管理区块', () => {
  const zhStore = makeTestStore({ locale: 'zh-CN' })
  const installHtml = renderToString(e(HostStoreProviders, { value: zhStore }, modalEl()))
  for (const re of [/安装插件/, /安装来源/, /安装后启用/, /安装后保持停用/, /插件在 Hub 进程内运行/, /取消/]) {
    assert.match(installHtml, re)
  }
  assert.doesNotMatch(installHtml, /Install plugin/)

  const drawerHtml = renderToString(
    e(
      HostStoreProviders,
      { value: zhStore },
      drawerEl({ plugin: makeManagedPlugin({ name: { en: 'My Plugin', 'zh-CN': '我的外部插件' } }) }),
    ),
  )
  for (const re of [/包管理/, /来源/, /更换来源/, /已安装版本/, /安装时间/, /更新插件/, /卸载插件/]) {
    assert.match(drawerHtml, re)
  }
  assert.doesNotMatch(drawerHtml, /Update plugin/)
})

test('PluginDetailDrawer：更换来源提交新 source 更新并支持 422 doctor 诊断展示', async () => {
  const capturedCalls: Array<{ id: string; source?: string }> = []
  let failDoctor = false
  await withPluginsApiStubs(
    {
      getConfig: emptyConfig,
      update: async (id, opts) => {
        capturedCalls.push({ id, source: opts?.source })
        if (failDoctor) {
          throw new ApiClientError('plugin_package_doctor_failed', 'doctor failed', 422, {
            report: {
              dir: '/staging/p',
              ok: false,
              checks: [
                { id: 'manifest', label: 'Manifest check' },
                { id: 'backend', label: 'Backend load', error: { code: 'bad_entry', message: 'broken' } },
              ],
            },
          })
        }
        return updateResult(id, { version: '2.0.0', raw: opts?.source, spec: 'my-plugin@^2.0.0', changed: true })
      },
    },
    async () => {
      const mounted = await mountWithTestStore(drawerEl())
      const { container } = mounted
      try {
        await actClick(buttonByText(container, 'Change source')!)
        await actType(
          container.querySelector<HTMLInputElement>('input[aria-label="Change source"]')!,
          'npm:my-plugin@^2.0.0',
        )
        await actClick(buttonByText(container, 'Update plugin')!)
        assert.deepEqual(capturedCalls[0], { id: 'my-plugin', source: 'npm:my-plugin@^2.0.0' })
        assert.ok(container.querySelector('input[aria-label="Change source"]') === null)

        failDoctor = true
        await actClick(buttonByText(container, 'Update plugin')!)
        assert.match(container.querySelector('.plugin-install-doctor')?.textContent ?? '', /bad_entry: broken/)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginCard：仅受管插件渲染快捷更新图标按钮，点击不触发卡片选中', async () => {
  const builtinHtml = renderToString(
    e(PluginCard, {
      plugin: makeManagedPlugin({ id: 'builtin:workflow', managed: undefined }),
      selected: false,
      onSelect: () => {},
      onToggle: () => {},
      onUpdate: () => {},
    }),
  )
  assert.doesNotMatch(builtinHtml, /plugin-card-update-btn/)

  let selectCount = 0
  let updateCount = 0
  await withMountedRoot(
    e(PluginCard, {
      plugin: makeManagedPlugin(),
      selected: false,
      onSelect: () => { selectCount++ },
      onToggle: () => {},
      onUpdate: () => { updateCount++ },
    }),
    async ({ container }) => {
      await actClick(container.querySelector<HTMLButtonElement>('.plugin-card-update-btn')!)
      assert.equal(updateCount, 1)
      assert.equal(selectCount, 0)
    },
  )
})

test('PluginCenter：顶栏「全部更新」顺序更新、汇总通知、部分失败处理与卡片单插件更新', async () => {
  const builtinPlugin = makePlugin({ id: 'builtin:mentions', name: 'Mentions', version: '1.0.0' })
  const managedA = makeManagedPlugin({ id: 'ext-a', name: 'Ext A', version: '1.0.0' })
  const managedB = makeManagedPlugin({ id: 'ext-b', name: 'Ext B', version: '1.0.0' })

  assert.doesNotMatch(
    renderToString(e(
      HostStoreProviders,
      { value: makeTestStore({ plugins: [builtinPlugin], primaryTarget: { kind: 'plugins' } }) },
      e(PluginCenter),
    )),
    /Update all/,
  )

  const updateOrder: string[] = []
  let failB = false
  let listCalls = 0
  await withPluginsApiStubs(
    {
      list: async () => {
        listCalls += 1
        return [builtinPlugin, managedA, managedB]
      },
      update: async (id) => {
        updateOrder.push(id)
        if (id === 'ext-b' && failB) throw new ApiClientError('plugin_has_live_tasks', 'busy', 409)
        return updateResult(id, { version: id === 'ext-a' ? '2.0.0' : '1.0.0', changed: id === 'ext-a' })
      },
    },
    async () => {
      const mounted = await mountWithTestStore(e(PluginCenter, { inlineDrawer: true }), {
        plugins: [builtinPlugin, managedA, managedB],
        primaryTarget: { kind: 'plugins' },
      })
      const { container, store } = mounted
      try {
        const updateAllBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Update all managed plugins"]')!
        assert.match(updateAllBtn.textContent ?? '', /Update all \(2\)/)

        await actClick(updateAllBtn)
        assert.deepEqual(updateOrder, ['ext-a', 'ext-b'])
        assert.equal(listCalls, 1)
        assert.equal(store.getNotices().at(-1)?.level, 'info')
        assert.match(store.getNotices().at(-1)?.body ?? '', /1 updated, 1 unchanged/)

        failB = true
        updateOrder.length = 0
        await actClick(updateAllBtn)
        assert.deepEqual(updateOrder, ['ext-a', 'ext-b'])
        assert.equal(listCalls, 2)
        assert.equal(store.getNotices().at(-1)?.level, 'error')
        assert.match(store.getNotices().at(-1)?.body ?? '', /1 updated, 1 failed/)

        updateOrder.length = 0
        await actClick(container.querySelector<HTMLButtonElement>('[data-plugin-id="ext-a"] .plugin-card-update-btn')!)
        assert.deepEqual(updateOrder, ['ext-a'])
        assert.equal(listCalls, 3)
        assert.equal(store.getNotices().at(-1)?.level, 'info')
        assert.match(store.getNotices().at(-1)?.body ?? '', /Ext A: Updated to 2\.0\.0/)
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginInstallModal & PluginDetailDrawer keyboard: auto-focus source input, IME-guarded Enter, and Mod+Enter submit', async () => {
  const installCalls: string[] = []
  const setConfigCalls: Array<{ id: string; values: Record<string, unknown> }> = []
  const updateCalls: string[] = []

  await withPluginsApiStubs(
    {
      install: async (source) => { installCalls.push(source); return installResult('my-plugin') },
      getConfig: async () => ({
        values: { endpoint: 'https://old.example' },
        schema: { endpoint: { type: 'string', label: 'Endpoint' } },
      }),
      setConfig: async (id, values) => { setConfigCalls.push({ id, values }); return { ok: true } },
      update: async (id) => { updateCalls.push(id); return updateResult(id, { version: '2.0.0', changed: true }) },
    },
    async () => {
      const mounted = await mountWithTestStore(modalEl())
      const { container } = mounted
      try {
        const sourceInput = container.querySelector<HTMLInputElement>('#plugin-install-source')!
        assert.ok(document.activeElement === sourceInput)
        await actType(sourceInput, 'npm:my-plugin@1.0.0')
        const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        Object.defineProperty(imeEnter, 'isComposing', { value: true })
        await act(async () => { sourceInput.dispatchEvent(imeEnter) })
        assert.equal(installCalls.length, 0)
        await actKey(sourceInput, 'Enter')
        assert.deepEqual(installCalls, ['npm:my-plugin@1.0.0'])

        await mounted.rerender(drawerEl())
        await actKey(container.querySelector<HTMLInputElement>('.config-fields input')!, 'Enter', { ctrlKey: true })
        assert.equal(setConfigCalls.length, 1)

        await actClick(buttonByText(container, 'Change source')!)
        const editSource = container.querySelector<HTMLInputElement>('input[aria-label="Change source"]')!
        await actType(editSource, 'npm:my-plugin@2.0.0')
        const imeSourceEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        Object.defineProperty(imeSourceEnter, 'isComposing', { value: true })
        await act(async () => { editSource.dispatchEvent(imeSourceEnter) })
        assert.equal(updateCalls.length, 0)
        await actKey(editSource, 'Enter')
        assert.deepEqual(updateCalls, ['my-plugin'])
      } finally {
        await mounted.unmount()
      }
    },
  )
})
