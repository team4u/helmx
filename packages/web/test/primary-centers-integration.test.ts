import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { actClick, ensureHappyDom, flushMacrotask, withMountedRoot } from './helpers/dom-harness.js'
import { stubStoreActions } from './helpers/fixtures.js'

ensureHappyDom()

const React = (await import('react')).default
const { renderToString } = await import('react-dom/server')
const { parseLocationHash, formatLocationHash } = await import('../src/lib/url-hash-model.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ProfileCenter } = await import('../src/profiles/ProfileCenter.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')
const { NodeCenter } = await import('../src/nodes/NodeCenter.js')
const { ModelCenter } = await import('../src/models/ModelCenter.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')

const e = React.createElement

function spyOpenTarget(store: import('../src/lib/helmx-store.js').HelmxExternalStore, opened: unknown[]): void {
  stubStoreActions(store, {
    openTarget: (target) => {
      opened.push(target)
      if (typeof target !== 'string') store.navActions.applyPrimaryTarget(target)
    },
  })
}

test('Sidebar & OmniboxModal: settings-space entries highlight/dispatch uniformly and palette items navigate & close', async () => {
  const sidebarTargets = [
    { kind: 'profiles' as const, label: 'Profile' },
    { kind: 'models' as const, label: 'Models & credentials' },
    { kind: 'skills' as const, label: 'Skills' },
    { kind: 'nodes' as const, label: 'Compute nodes' },
    { kind: 'plugins' as const, label: 'Plugin Center' },
  ]
  for (const { kind, label } of sidebarTargets) {
    const html = renderToString(e(HostStoreProviders, { value: makeTestStore({ primaryTarget: { kind } }) }, e(Sidebar)))
    assert.ok(html.includes('nav-item-active') && html.includes('aria-current="page"'), `${label}/${kind}`)
  }

  const opened: unknown[] = []
  const store = makeTestStore({ primaryTarget: { kind: 'profiles' } })
  spyOpenTarget(store, opened)
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(Sidebar)), async ({ host }) => {
    for (const { label } of sidebarTargets) {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button.nav-item-main')].find((el) => el.textContent?.includes(label))
      assert.ok(btn, label)
      await actClick(btn)
    }
    assert.deepEqual(opened, sidebarTargets.map((t) => ({ kind: t.kind })))
  })

  for (const item of [
    { title: 'Open agent profile center', kind: 'profiles' },
    { title: 'Open models and credentials center', kind: 'models' },
    { title: 'Open skills center', kind: 'skills' },
    { title: 'Open compute nodes center', kind: 'nodes' },
  ] as const) {
    const paletteOpened: unknown[] = []
    let closed = false
    const pStore = makeTestStore({ activeModal: { kind: 'command-palette' } })
    spyOpenTarget(pStore, paletteOpened)
    await withMountedRoot(e(HostStoreProviders, { value: pStore }, e(OmniboxModal, { onClose: () => { closed = true } })), async () => {
      await flushMacrotask(0)
      const row = [...document.querySelectorAll<HTMLButtonElement>('[data-idx].nav-item')].find((el) => el.textContent?.includes(item.title))
      assert.ok(row, item.title)
      await actClick(row)
      assert.equal(closed, true)
      assert.deepEqual(paletteOpened, [{ kind: item.kind }])
    })
  }
})

test('URL hash contract & four-center SSR main-stage + drawer auto-open wiring', () => {
  for (const [hash, expected] of [
    ['#/settings/profiles', { kind: 'profiles' }],
    ['#/settings/profiles/watchdog', { kind: 'profiles', profileId: 'watchdog' }],
    ['#/settings/skills', { kind: 'skills' }],
    ['#/settings/skills/helmx-cli', { kind: 'skills', skillId: 'helmx-cli' }],
    ['#/settings/nodes', { kind: 'nodes' }],
    ['#/settings/nodes/local', { kind: 'nodes', nodeId: 'local' }],
    ['#/settings/models', { kind: 'models' }],
    ['#/settings/models/anthropic', { kind: 'models', providerId: 'anthropic' }],
    ['#/settings/models/defaults', { kind: 'models', tab: 'defaults' }],
    ['#/settings/models/anthropic/defaults', { kind: 'models', providerId: 'anthropic', tab: 'defaults' }],
  ] as const) {
    const parsed = parseLocationHash(hash)
    assert.deepEqual(parsed.primaryTarget, expected, hash)
    assert.equal(formatLocationHash(parsed), hash)
  }

  const baseStore = makeTestStore()
  const renderCenter = (el: React.ReactElement, store = baseStore) => renderToString(e(HostStoreProviders, { value: store }, el))

  const profileHtml = renderCenter(e(ProfileCenter))
  for (const s of ['pane-topbar', 'screen-toolbar-bar', 'Agent Profile Center', 'New profile', 'btn-primary']) assert.ok(profileHtml.includes(s))
  const skillHtml = renderCenter(e(SkillCenter))
  for (const s of ['pane-topbar', 'Skills Center', 'screen-toolbar']) assert.ok(skillHtml.includes(s))
  assert.ok(!skillHtml.includes('btn-primary'))
  const nodeHtml = renderCenter(e(NodeCenter))
  for (const s of ['pane-topbar', 'screen-toolbar-bar', 'Compute Nodes Center', 'Connect node', 'btn-primary']) assert.ok(nodeHtml.includes(s))
  const modelHtml = renderCenter(e(ModelCenter))
  for (const s of ['pane-topbar', 'screen-toolbar-bar', 'Models &amp; Credentials Center', 'btn-primary']) assert.ok(modelHtml.includes(s))

  const drawerCases: Array<[React.ReactElement, Parameters<typeof makeTestStore>[0], string[]]> = [
    [e(ProfileCenter, { inlineDrawer: true }), { profiles: [{ id: 'superagent', name: 'SuperAgent 中枢', description: '总控', tags: [] }], primaryTarget: { kind: 'profiles', profileId: 'superagent' } }, ['primary-drawer-content', 'SuperAgent 中枢']],
    [e(SkillCenter, { inlineDrawer: true }), { skills: [{ id: 'helmx-cli', name: 'Helmx CLI', description: '命令行', references: [] }], primaryTarget: { kind: 'skills', skillId: 'helmx-cli' } }, ['primary-drawer-content']],
    [e(NodeCenter, { inlineDrawer: true }), { nodes: [{ id: 'local', kind: 'local', online: true, platform: 'linux', version: '0.1.0' }], primaryTarget: { kind: 'nodes', nodeId: 'local' } }, ['primary-drawer-content', 'System overview']],
    [e(ModelCenter, { inlineDrawer: true }), { primaryTarget: { kind: 'models', providerId: 'anthropic' } }, ['primary-drawer-content', 'Credentials and connection settings']],
  ]
  for (const [el, opts, expected] of drawerCases) {
    const html = renderCenter(el, makeTestStore(opts))
    for (const s of expected) assert.ok(html.includes(s), s)
  }
})
