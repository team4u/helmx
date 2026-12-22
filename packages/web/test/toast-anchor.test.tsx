import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { useToastAnchor } from '../src/shell/use-toast-anchor.js'
import { ensureHappyDom, makeRect, mustQuery, resetHappyDom, stubResizeObserver, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'

const anchorProperty = '--helmx-toast-anchor-bottom'

function ToastAnchor(props: Parameters<typeof useToastAnchor>[0]) {
  useToastAnchor(props)
  return null
}

function mockRect(element: HTMLElement, top: number, bottom: number) {
  element.getBoundingClientRect = () => makeRect(300, bottom - top, { top })
  return element
}

function setupShell(markup: string) {
  const shell = document.createElement('div')
  shell.className = 'helmx-shell'
  shell.innerHTML = markup
  const host = document.createElement('div')
  host.className = 'helmx-toast-portal-host'
  shell.append(host)
  document.body.append(shell)
  return { shell, host, read: () => host.style.getPropertyValue(anchorProperty) }
}

beforeEach(() => ensureHappyDom())
afterEach(() => resetHappyDom())

test('anchors below wrapped workspace chrome and the active screen toolbar as they resize or mount', async () => {
  const { shell, host, read } = setupShell(`
    <main class="helmx-main-stage">
      <div class="workspace-header"></div>
      <div class="helmx-panes">
        <div class="helmx-primary-pane">
          <div class="screen-window-stage">
            <div class="screen-window-frame"><div class="helmx-pane">
              <div class="pane-topbar"></div>
              <div class="screen-host-toolbar-slot"></div>
              <div class="screen-host-body"><section><div role="toolbar" id="content-toolbar"></div></section></div>
            </div></div>
            <div class="screen-window-frame" hidden><div class="helmx-pane"><div class="pane-topbar" id="background-topbar"></div></div></div>
          </div>
        </div>
      </div>
    </main>
  `)
  const workspace = mockRect(mustQuery(shell, '.workspace-header'), 0, 74)
  const topbar = mockRect(mustQuery(shell, '.pane-topbar'), 74, 120)
  const content = mockRect(mustQuery(shell, '#content-toolbar'), 350, 400)
  const background = mockRect(mustQuery(shell, '#background-topbar'), 74, 380)
  const observer = stubResizeObserver()
  try {
    await withMountedRoot(<ToastAnchor shell={shell} host={host} drawerOpen={false} rightOverlay={null} />, async () => {
      assert.equal(read(), '120px')
      assert.ok(!observer.observed.includes(content) && !observer.observed.includes(background))

      mockRect(workspace, 0, 100)
      mockRect(topbar, 100, 146)
      observer.triggerEl(workspace)
      assert.equal(read(), '146px')

      const toolbar = mockRect(document.createElement('div'), 146, 219.5)
      toolbar.className = 'screen-toolbar-bar'
      mustQuery(shell, '.screen-host-toolbar-slot').append(toolbar)
      await waitForCondition(() => read() === '219.5px')
      assert.ok(observer.observed.includes(toolbar))

      mockRect(topbar, 100, 143)
      mockRect(toolbar, 143, 204)
      window.dispatchEvent(new Event('resize'))
      assert.equal(read(), '204px')

      toolbar.remove()
      await waitForCondition(() => read() === '143px')
    })
    assert.equal(read(), '')
  } finally {
    observer.restore()
  }
})

test('uses the lowest visible split control and follows a workbench toolbar through frame switches and a portalled right stage', async () => {
  const { shell, host, read } = setupShell(`
    <main class="helmx-main-stage"><div class="helmx-panes">
      <div class="helmx-primary-pane"><div class="helmx-pane"><div class="pane-topbar" id="primary-topbar"></div></div></div>
      <div class="helmx-right-pane"><div class="right-stage-shell"><div class="right-stage-stage-slot">
        <div class="right-stage-stage-host"><div class="right-stage-stage-content">
          <div class="right-stage-tab-bar"></div>
          <div class="right-stage-body">
            <div class="right-stage-frame" id="workbench"><div class="right-stage-wb-frame">
              <div class="helmx-workbench-view"><div class="workbench-surface-container"><div class="workbench-body">
                <div class="workbench-plugin-body"><div data-plugin-id="sample" style="display: contents"><div>
                  <div class="helmx-pane-toolbar" id="workbench-toolbar"></div>
                  <div><div class="helmx-pane-toolbar" id="nested-toolbar"></div></div>
                </div></div></div>
              </div></div></div>
            </div></div>
            <div class="right-stage-frame" id="preview" hidden><div class="right-stage-target-frame"><div class="helmx-pane">
              <div class="helmx-pane-toolbar" id="preview-toolbar"></div>
            </div></div></div>
          </div>
        </div></div>
      </div></div></div>
    </div></main>
  `)
  const primary = mockRect(mustQuery(shell, '#primary-topbar'), 36, 82)
  const splitTabs = mockRect(mustQuery(shell, '.right-stage-tab-bar'), 36, 92)
  mockRect(mustQuery(shell, '#workbench-toolbar'), 102, 150)
  mockRect(mustQuery(shell, '#nested-toolbar'), 350, 400)
  const previewToolbar = mockRect(mustQuery(shell, '#preview-toolbar'), 92, 127)
  const stageHost = mustQuery(shell, '.right-stage-stage-host')
  const overlay = document.createElement('div')
  document.body.append(overlay)

  await withMountedRoot(<ToastAnchor shell={shell} host={host} drawerOpen={false} rightOverlay={null} />, async ({ rerender }) => {
    assert.equal(read(), '150px')

    mustQuery(shell, '#workbench').setAttribute('hidden', '')
    mustQuery(shell, '#preview').removeAttribute('hidden')
    await waitForCondition(() => read() === '127px')

    const rightPane = mustQuery(shell, '.helmx-right-pane')
    rightPane.hidden = true
    await waitForCondition(() => read() === '82px')

    overlay.append(stageHost)
    mockRect(splitTabs, 0, 46)
    mockRect(previewToolbar, 46, 78)
    mockRect(primary, 36, 180)
    await rerender(<ToastAnchor shell={shell} host={host} drawerOpen={false} rightOverlay={overlay} />)
    assert.equal(read(), '78px')
    assert.ok(host.parentElement === shell)
  })
})

test('follows a nested detail toolbar opted into the top layout', async () => {
  const { shell, host, read } = setupShell(`
    <main class="helmx-main-stage"><div class="helmx-pane">
      <div class="pane-topbar"></div>
      <div class="screen-container"><div data-helmx-toast-layout>
        <div class="helmx-master-detail"><div class="helmx-master-detail-detail">
          <div data-helmx-toast-layout><div role="toolbar"></div></div>
        </div></div>
      </div></div>
    </div></main>
  `)
  mockRect(mustQuery(shell, '.pane-topbar'), 0, 46)
  mockRect(mustQuery(shell, '[role="toolbar"]'), 46, 90)
  await withMountedRoot(<ToastAnchor shell={shell} host={host} drawerOpen={false} rightOverlay={null} />, async () => {
    assert.equal(read(), '90px')
  })
})

test('switches from the mobile toggle to a late-mounted drawer header on the persistent toast host', async () => {
  const { shell, host, read } = setupShell(`
    <button class="mobile-nav-toggle"></button>
    <aside class="helmx-sidebar" inert><div class="sidebar-context"><div class="sidebar-header"></div></div></aside>
    <main class="helmx-main-stage"><div class="workspace-header"></div></main>
  `)
  mockRect(mustQuery(shell, '.mobile-nav-toggle'), 10, 54)
  mockRect(mustQuery(shell, '.sidebar-header'), 50, 96)
  const drawer = document.createElement('aside')
  drawer.className = 'helmx-sidebar'
  drawer.setAttribute('role', 'dialog')
  drawer.innerHTML = '<div class="sidebar-context"><div class="sidebar-header"></div></div>'
  mockRect(mustQuery(drawer, '.sidebar-header'), 20, 66)

  const anchor = (drawerOpen: boolean) => <ToastAnchor shell={shell} host={host} drawerOpen={drawerOpen} rightOverlay={null} />
  await withMountedRoot(anchor(false), async ({ rerender }) => {
    assert.equal(read(), '54px')

    await rerender(anchor(true))
    shell.append(drawer)
    drawer.append(host)
    await waitForCondition(() => read() === '66px')
    assert.ok(host.parentElement === drawer)

    shell.append(host)
    drawer.remove()
    await rerender(anchor(false))
    assert.equal(read(), '54px')
    assert.ok(host.parentElement === shell)
  })
})
