import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createServer } from 'vite'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../../', import.meta.url))
const { stdout } = await run('agent-browser', ['session', 'id', '--scope', 'worktree', '--prefix', 'window-viewport'], { cwd: root })
const session = stdout.trim()
const browser = async (...args) => (await run('agent-browser', ['--session', session, ...args], { cwd: root, timeout: 15_000, env: { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: '7000' } })).stdout.trim()
const server = await createServer({
  root,
  server: { host: '127.0.0.1', port: 3201, strictPort: true },
  plugins: [{
    name: 'window-viewport-fixture',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => html.replace('/src/main.tsx', '/test/browser/window-viewport.tsx'),
    },
  }],
})

const click = (name) => browser('find', 'role', 'button', 'click', '--name', name, '--exact')
const clickAt = async (x, y) => {
  await browser('mouse', 'move', String(x), String(y))
  await browser('mouse', 'down', 'left')
  await browser('mouse', 'up', 'left')
}
const rect = (selector) => browser('eval', `(() => {
  const { top, bottom, left, right } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
  return { top, bottom, left, right };
})()`).then(JSON.parse)
const verticalBounds = async (selector) => {
  const { top, bottom } = await rect(selector)
  return { top, bottom }
}
const insideWindow = async (selector, top, height) => {
  await browser('wait', selector)
  const box = await rect(selector)
  assert.ok(box.top >= top - 0.5 && box.bottom > box.top && box.bottom <= height + 0.5,
    `${selector} spans ${box.top}–${box.bottom}, expected within ${top}–${height}`)
}
const expectSheet = async (selector, width, height) => {
  await browser('wait', `${selector}.helmx-mobile-sheet`)
  const box = await rect(selector)
  assert.ok(box.top >= height * 0.12 - 0.5 && box.bottom === height && box.left === 0 && box.right === width,
    `${selector} expected bottom sheet at ${width}×${height}, got ${JSON.stringify(box)}`)
  return box
}
const insideTitlebar = async (selector, titlebar) => {
  if (!titlebar) return
  const box = await rect(selector)
  assert.ok(box.left >= titlebar.x - 0.5 && box.right <= titlebar.x + titlebar.width + 0.5,
    `${selector} spans ${box.left}–${box.right}, expected within ${titlebar.x}–${titlebar.x + titlebar.width}`)
}
const clearsControls = async (selector, titlebar, height) => {
  await insideWindow(selector, 0, height)
  if (titlebar && (await rect(selector)).top < titlebar.y + titlebar.height - 0.5) {
    await insideTitlebar(selector, titlebar)
  }
}
const closePreview = async (name) => {
  await click(name)
  await browser('wait', '--fn', `!document.querySelector('.helmx-modal-fullscreen')`)
}

try {
  await server.listen()
  const cases = [
    { width: 1100, height: 360, titlebar: { x: 0, y: 0, width: 956, height: 36 } },
    { width: 640, height: 360, titlebar: { x: 72, y: 2, width: 568, height: 42 } },
    { width: 420, height: 740 },
  ]
  for (const { width, height, titlebar } of cases) {
    const top = titlebar ? titlebar.y + titlebar.height : 0
    const params = new URLSearchParams(titlebar)
    await browser('open', `http://127.0.0.1:3201/?${params}`)
    await browser('set', 'viewport', String(width), String(height))
    await browser('wait', '.msg-md-table-expand-btn')
    assert.deepEqual(await verticalBounds('#root'), { top: 0, bottom: height })
    const tabBar = '.workspace-tab-bar'
    const tabBox = await verticalBounds(tabBar)
    assert.deepEqual(tabBox, { top: 0, bottom: Math.max(36, top) })
    if (titlebar) {
      assert.deepEqual(await rect('#helmx-window-titlebar'), {
        top: titlebar.y, bottom: top, left: titlebar.x, right: titlebar.x + titlebar.width,
      })
      await insideTitlebar(`${tabBar} .helmx-tab-strip-list`, titlebar)
      await insideTitlebar(`${tabBar} .helmx-tab-strip-overflow-btn`, titlebar)
      assert.equal(await browser('eval', `getComputedStyle(document.querySelector('${tabBar}')).webkitAppRegion === 'drag'`), 'true')
      assert.equal(await browser('eval', `getComputedStyle(document.querySelector('${tabBar} button')).webkitAppRegion === 'no-drag'`), 'true')
    } else {
      assert.equal(await browser('eval', `getComputedStyle(document.querySelector('#helmx-window-titlebar')).display === 'none'`), 'true')
    }

    const tabItem = (key) => `${tabBar} .helmx-tab-strip-item[data-tab-key="${key}"]`
    const activeTab = (key) => `${tabItem(key)} [role="tab"][aria-selected="true"]`
    const { left, right } = await rect(`${tabItem(1)} .helmx-tab-strip-close`)
    await clickAt((left + right) / 2, tabBox.top)
    await browser('wait', activeTab(1))
    const nextTabLeft = (await rect(tabItem(1))).left
    const previousTabRight = (await rect(tabItem(0))).right
    await clickAt((nextTabLeft + previousTabRight) / 2, tabBox.top)
    assert.equal(await browser('get', 'count', activeTab(1)), '1')
    await click('Close Conversation tab 0')
    assert.equal(await browser('get', 'count', tabItem(0)), '0')

    await click('All open tabs')
    await clearsControls('.helmx-tab-strip-popover', titlebar, height)
    await browser('scrollintoview', '.helmx-tab-strip-popover-list .helmx-tab-strip-popover-row:last-child button')
    await click('Conversation tab 24')
    await browser('wait', activeTab(24))
    const scrolledTab = await rect(tabItem(23))
    const scrollport = await rect(`${tabBar} .helmx-tab-strip-list`)
    assert.ok(scrolledTab.left >= scrollport.left && scrolledTab.right <= scrollport.right)
    await clickAt((scrolledTab.left + scrolledTab.right) / 2, tabBox.top)
    await browser('wait', activeTab(23))

    if (width > 860) {
      await click('Open tab switcher')
      const tabs = await rect('.helmx-tab-switcher')
      assert.ok(tabs.left > 0 && Math.abs(tabs.left + tabs.right - width) < 1)
      assert.ok(Math.abs((tabs.top + tabs.bottom) / 2 - (height + top) / 2) < 1)
      await click('Close')
    } else {
      await click('Open compact split preview')
      await browser('wait', '.preview-surface-toolbar button')
      await clearsControls('.preview-surface-toolbar button', titlebar, height)
      if (height > 600) {
        await click('Inspect steps')
        await browser('wait', '.helmx-mobile-sheet-body')
        await browser('mouse', 'move', '210', '420')
        await browser('mouse', 'wheel', '200')
        await browser('wait', '--fn', `document.querySelector('.helmx-mobile-sheet-body').scrollTop > 0`)
        assert.equal(await browser('eval', `document.elementFromPoint(200, 50).matches('.helmx-mobile-sheet-backdrop')`), 'true')
        await clickAt(200, 50)
        await browser('wait', '--fn', `!document.querySelector('.helmx-mobile-sheet')`)
      }
      await click('Return from split')
      await click('Open tab switcher')
      await insideWindow('.helmx-mobile-sheet', top, height)
      await click('Close')
    }
    await click('Open search layout')
    assert.deepEqual(await verticalBounds('.palette-backdrop'), { top: 0, bottom: height })
    await insideWindow('.palette-modal', top, height)
    await browser('scrollintoview', '.palette-modal button:last-child')
    await click('Result 24')

    await click('Expand table')
    assert.deepEqual(await verticalBounds('.helmx-modal-fullscreen'), { top: 0, bottom: height })
    await insideTitlebar('.helmx-modal-header-actions button:last-child', titlebar)
    await click('Wrap cells')
    assert.equal(await browser('get', 'attr', '.msg-md-table-modal-scroll', 'data-wrap-cells'), 'true')
    await closePreview('Close')

    await click('Open diagram')
    assert.deepEqual(await verticalBounds('.helmx-modal-fullscreen'), { top: 0, bottom: height })
    await insideTitlebar('.helmx-modal-header-actions button:last-child', titlebar)
    await click('Zoom in (+)')
    await browser('wait', '--text', '120%')
    if (width <= 860) {
      await click('Suspend preview')
      await browser('click', '[data-resume-preview]')
      await browser('wait', '.helmx-modal-fullscreen')
      await browser('wait', '--text', '120%')
    }
    await closePreview('Close (Esc)')

    await click('Open details')
    const details = '.helmx-modal-backdrop > .helmx-modal-lg'
    await browser('wait', details)
    await browser('wait', '--fn', `document.activeElement?.getAttribute('aria-label') === 'Draft'`)
    if (width <= 680) {
      const box = await expectSheet(details, width, height)
      if (height > 600) {
        assert.ok(box.top > height / 2)
        await click('Browse directory')
        await browser('wait', '.dir-picker-breadcrumbs')
        await browser('fill', '.dir-picker-search input', 'comp')
        // Simulate a keyboard that shrinks and pans the visual viewport without resizing the page.
        await browser('eval', `(() => {
          Object.defineProperties(visualViewport, {
            height: { value: 240, configurable: true }, offsetTop: { value: 12, configurable: true },
          })
          visualViewport.dispatchEvent(new Event('resize'))
        })()`)
        await insideWindow('.dir-picker-modal', 12, 252)
        await insideWindow('.dir-picker-footer button', 12, 252)
        const results = await rect('.dir-picker-body')
        assert.ok(results.bottom - results.top >= 48)
        await browser('press', 'Escape')
        await browser('press', 'Escape')
        await browser('wait', '--fn', `!document.querySelector('.dir-picker-modal')`)
        await insideWindow(details, 12, 252)
        await insideWindow(`${details} .helmx-modal-footer button`, 12, 252)
        await browser('eval', `(() => {
          delete visualViewport.height
          delete visualViewport.offsetTop
          visualViewport.dispatchEvent(new Event('resize'))
        })()`)
        assert.deepEqual(await rect(details), box)
        await click('Confirm from details')
        const confirm = await rect('[role="alertdialog"]')
        assert.ok(Math.abs((confirm.top + confirm.bottom) / 2 - height / 2) < 1)
        await browser('press', 'Escape')
        await browser('wait', '--fn', `!document.querySelector('[role="alertdialog"]')`)
      }
      await insideTitlebar(`${details} .helmx-modal-header-actions button`, titlebar)
    } else {
      const centered = await rect(details)
      assert.equal(centered.right - centered.left, 960)
      assert.ok(Math.abs((centered.left + centered.right) / 2 - width / 2) < 1)
      assert.ok(Math.abs((centered.top + centered.bottom) / 2 - (top + height) / 2) < 1)
      await browser('fill', 'input[aria-label="Draft"]', 'Unsaved value')
      await browser('set', 'viewport', '680', String(height))
      await expectSheet(details, 680, height)
      assert.equal(await browser('get', 'value', 'input[aria-label="Draft"]'), 'Unsaved value')
      await browser('set', 'viewport', String(width), String(height))
    }
    await browser('find', 'role', 'combobox', 'click', '--name', 'Choice')
    await insideWindow('.helmx-select-popover', top, height)
    await browser('press', 'Escape')
    await browser('wait', '--fn', `!document.querySelector('.helmx-select-popover')`)
    await click('Open menu')
    await insideWindow('.helmx-dropdown-content', top, height)
    await browser('find', 'role', 'menuitem', 'click', '--name', 'Menu item')
    await click('Done')
    await browser('wait', '--fn', `!document.querySelector(${JSON.stringify(details)})`)
    await browser('wait', '--fn', `document.activeElement?.textContent === 'Open details'`)
    if (height > 600 && width <= 680) {
      await click('Dismiss')
      await click('Open details')
      const swipeDown = selector => browser('eval', `(() => {
        const target = document.querySelector(${JSON.stringify(selector)})
        const init = { pointerId: 42, pointerType: 'touch', isPrimary: true, bubbles: true }
        target.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientY: 480 }))
        target.dispatchEvent(new PointerEvent('pointerup', { ...init, clientY: 575 }))
      })()`)
      await swipeDown('.helmx-mobile-sheet-body')
      await expectSheet(details, width, height)
      await swipeDown('.helmx-mobile-sheet-header')
      await browser('wait', '--fn', `!document.querySelector('.helmx-mobile-sheet')`)
    }

    await click('Open popover')
    await insideWindow('.helmx-popover-content', top, height)
    if (titlebar) {
      const tallerTop = top + 16
      await browser('eval', `document.documentElement.style.setProperty('--helmx-titlebar-height', '${titlebar.height + 16}px')`)
      assert.deepEqual(await verticalBounds('#root'), { top: 0, bottom: height })
      await browser('wait', '--fn', `document.querySelector('${tabBar}').getBoundingClientRect().bottom === ${tallerTop}`)
      assert.deepEqual(await verticalBounds(tabBar), { top: 0, bottom: tallerTop })
      await insideWindow('.helmx-popover-content', tallerTop, height)
      const shifted = { ...titlebar, x: titlebar.x === 0 ? 48 : 0 }
      await browser('eval', `(() => {
        document.documentElement.style.setProperty('--helmx-titlebar-x', '${shifted.x}px');
        navigator.windowControlsOverlay.dispatchEvent(new Event('geometrychange'));
      })()`)
      await insideTitlebar(`${tabBar} .helmx-tab-strip-list`, shifted)
    }
    await browser('press', 'Escape')
    await browser('wait', '--fn', `!document.querySelector('.helmx-popover-content')`)
    await click('Open point menu')
    await insideWindow('.helmx-context-menu-content', titlebar ? top + 16 : top, height)
    await browser('find', 'role', 'menuitem', 'click', '--name', 'Point item')
    await click('Show selection actions')
    await insideWindow('.helmx-selection-ask-bar', titlebar ? top + 16 : top, height)
    await click('Ask AI')
    console.log(`Window viewport ${width}×${height}, titlebar inset ${top}px: passed`)
  }
  await browser('open', 'http://127.0.0.1:3201/')
  await browser('set', 'viewport', '1280', '800')
  await click('Archive conversation')
  const toast = '.toast-overlay'
  const visibleToast = `${toast}:not([hidden])`
  const toastIsHidden = async () => {
    await browser('wait', '--fn', `(() => {
      const toast = document.querySelector('.toast-overlay[hidden][inert]');
      return toast?.getAttribute('aria-live') === 'off' && getComputedStyle(toast).display === 'none';
    })()`)
    assert.doesNotMatch(await browser('snapshot', '-i'), /Undo archive/)
  }
  await browser('wait', visibleToast)
  const toastButton = await rect('.toast-custom-action-btn')
  await click('Open details')
  await toastIsHidden()
  assert.equal(await browser('eval', `Boolean(document.elementFromPoint(${(toastButton.left + toastButton.right) / 2}, ${(toastButton.top + toastButton.bottom) / 2})?.closest('.helmx-modal-backdrop'))`), 'true')
  await click('Confirm from details')
  await browser('wait', '[role="alertdialog"]')
  assert.doesNotMatch(await browser('snapshot'), /Background update/)
  await browser('press', 'Escape')
  await browser('wait', '--fn', `!document.querySelector('[role="alertdialog"]')`)
  await toastIsHidden()
  await click('Done')
  await browser('wait', visibleToast)
  assert.match(await browser('snapshot'), /Background update/)
  await browser('focus', '.toast-custom-action-btn')
  await browser('press', 'Enter')
  await browser('wait', '--text', 'Archive undone')

  await click('Open diagram')
  await browser('wait', '.helmx-modal-fullscreen')
  await toastIsHidden()
  await closePreview('Close (Esc)')
  await browser('wait', visibleToast)
  await click('Open provider configuration')
  await toastIsHidden()
  await browser('wait', '[role="dialog"] .helmx-editor-submit button.btn-primary:disabled')
  await browser('click', '[role="dialog"] button[role="checkbox"]')
  await click('Save')
  await browser('wait', '--text', 'Saved provider configuration for Fixture provider')
  assert.match(await browser('snapshot', '-s', '[role="dialog"]'), /Saved provider configuration for Fixture provider/)
  await click('Close')
  await browser('wait', visibleToast)
  assert.doesNotMatch(await browser('snapshot', '-s', visibleToast), /Saved provider configuration for Fixture provider/)
  console.log('Toast modal, local save, keyboard Undo and preview dismissal: passed')

  await browser('open', 'http://127.0.0.1:3201/?notice=0.14.1#/settings/models/defaults')
  await browser('wait', '.model-defaults-panel')
  for (const [width, height, scrollable] of [[1440, 1100, false], [1280, 560, true], [390, 700, true]]) {
    await browser('set', 'viewport', String(width), String(height))
    const bounds = JSON.parse(await browser('eval', `(() => {
      const body = document.querySelector('[data-view="model-center"] .screen-host-body');
      const footer = body.querySelector('.helmx-editor-actions[data-sticky]');
      const distance = body.scrollHeight - body.clientHeight;
      const offsets = [0, 0.5, 1].map(fraction => {
        body.scrollTop = distance * fraction;
        return footer.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
      });
      return { distance, offsets, overflow: body.scrollWidth - body.clientWidth };
    })()`))
    assert.equal(bounds.distance > 0, scrollable)
    assert.equal(bounds.overflow, 0)
    assert.ok(bounds.offsets.every(offset => Math.abs(offset) <= 1), `Model defaults at ${width}×${height}: ${JSON.stringify(bounds)}`)
  }
  console.log('Model defaults footer stays at the bottom of the host scroll area: passed')

  // Mount the real app and reproduce the update notice with system chrome at either edge.
  for (const { width, height, titlebar } of cases) {
    const desktop = width > 860
    const params = new URLSearchParams({ ...titlebar, notice: `0.14.${width}` })
    await browser('open', `http://127.0.0.1:3201/?${params}#/a/assistant`)
    await browser('set', 'viewport', String(width), String(height))
    const notice = '[data-notice="hub-upgraded"]'
    await browser('wait', notice)
    const titlebarBottom = titlebar ? titlebar.y + titlebar.height : 0
    if (desktop) {
      await browser('wait', '.workspace-tab-bar')
      assert.deepEqual(await verticalBounds('.workspace-tab-bar'), { top: 0, bottom: 36 })
    }
    await insideWindow(notice, titlebarBottom, height)
    assert.equal(await browser('eval', `(() => {
      const toast = document.querySelector('.toast-overlay');
      return !toast || toast.getBoundingClientRect().top >= document.querySelector('${notice}').getBoundingClientRect().bottom;
    })()`), 'true')
    await clearsControls(`${notice} button:first-child`, titlebar, height)
    await clearsControls(`${notice} button:last-child`, titlebar, height)
    assert.equal(await browser('eval', `document.querySelectorAll('.global-notice').length`), '1')
    if (width === 640) {
      await click('Dismiss update notice')
    } else {
      await browser('click', `${notice} button:first-child`)
      await browser('wait', '.hub-changelog-modal')
      if (!desktop) await expectSheet('.hub-changelog-modal', width, height)
      if (desktop) {
        await click('Fullscreen')
        await browser('wait', '.hub-changelog-modal.helmx-modal-fullscreen')
        await clearsControls('.hub-changelog-modal .helmx-modal-header-actions button:last-child', titlebar, height)
      }
      await click('Close changelog')
    }
    await browser('wait', '--fn', `!document.querySelector('${notice}')`)
    if (desktop) {
      assert.deepEqual(await verticalBounds('.workspace-tab-bar'), { top: 0, bottom: 36 })
      await browser('click', '[data-testid="workspace-activity-trigger"]')
      await browser('wait', '.palette-modal')
      assert.deepEqual(await verticalBounds('.palette-backdrop'), { top: 0, bottom: height })
      assert.equal(await browser('eval', `(() => {
        const tab = document.querySelector('.workspace-tab-bar [role="tab"]').getBoundingClientRect();
        return document.elementFromPoint(tab.left + tab.width / 2, tab.top + tab.height / 2)?.matches('.palette-backdrop');
      })()`), 'true')
      await clearsControls('.palette-close-btn', titlebar, height)
      await browser('click', '.palette-close-btn')
      await browser('wait', '--fn', `!document.querySelector('.palette-modal')`)
    } else if (titlebar) {
      await browser('click', '.mobile-nav-toggle')
      await browser('wait', '.sidebar-backdrop')
      assert.deepEqual(await verticalBounds('.sidebar-backdrop'), { top: 0, bottom: height })
      await browser('press', 'Escape')
      await browser('wait', '--fn', `!document.querySelector('.sidebar-backdrop')`)
    }
    console.log(`App update notice at ${width}×${height}: passed`)
  }

  await browser('set', 'viewport', '420', '740')
  await browser('open', 'http://127.0.0.1:3201/?notice=0.14.420#/a/assistant?modal=skill&id=reader')
  await browser('wait', '.skill-reader-doc')
  const historyLength = await browser('eval', 'history.length')
  const reader = '.skill-preview-modal'
  const sheet = await expectSheet(reader, 420, 740)
  await browser('eval', `(() => {
    const scroller = document.querySelector('.skill-reader-scroll');
    scroller.scrollTop = 200;
    const range = document.createRange();
    range.selectNodeContents(scroller.querySelector('p'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  })()`)
  await click('Fullscreen')
  assert.deepEqual(await rect(reader), { top: 0, bottom: 740, left: 0, right: 420 })
  await click('Exit fullscreen')
  assert.deepEqual(await expectSheet(reader, 420, 740), sheet)
  assert.equal(await browser('eval', `document.querySelector('.skill-reader-scroll').scrollTop`), '200')
  assert.match(await browser('eval', 'getSelection().toString()'), /Reading guide/)
  await browser('eval', `document.querySelector('.skill-reader-scroll').scrollTop = 1e5`)
  const atEnd = `(() => { const el = document.querySelector('.skill-reader-scroll'); return el.scrollHeight - el.scrollTop - el.clientHeight <= 1 })()`
  const expectReaderEnd = async (stage) => {
    try { await browser('wait', '--fn', atEnd) } catch (error) {
      const position = await browser('eval', `(() => { const el = document.querySelector('.skill-reader-scroll'); return [el.scrollTop, el.scrollHeight, el.clientHeight] })()`)
      throw new Error(`Skill reader lost the last page ${stage}: ${position}`, { cause: error })
    }
  }
  await expectReaderEnd('in the sheet')
  await click('Fullscreen')
  await expectReaderEnd('after expanding')
  await click('Exit fullscreen')
  await expectReaderEnd('after restoring the sheet')
  await clickAt(200, 50)
  await browser('wait', '--fn', `!document.querySelector('.skill-preview-modal') && !location.hash.includes('modal=skill')`)
  assert.equal(await browser('eval', 'history.length'), historyLength)
  console.log('Mobile skill preview, fullscreen, reading position, selection and backdrop dismissal: passed')

  const sendNotice = async (title) => {
    await browser('wait', '--fn', `document.documentElement.dataset.fixtureEvents === 'ready'`)
    await browser('eval', `window.dispatchEvent(new CustomEvent('fixture-notice', { detail: ${JSON.stringify(title)} }))`)
  }
  const assertNoticeIn = async (owner, title) => {
    await browser('wait', `${owner} ${visibleToast}`)
    assert.match(await browser('snapshot'), new RegExp(title))
    assert.equal(await browser('eval', `!document.querySelector('${owner} .toast-overlay').closest('[aria-hidden="true"], [inert]')`), 'true')
  }
  await browser('set', 'viewport', '420', '740')
  await browser('open', 'http://127.0.0.1:3201/?notice=0.14.420#/a/assistant')
  await browser('wait', '.mobile-nav-toggle')
  await sendNotice('Mobile notice')
  await browser('wait', visibleToast)
  await browser('click', '.mobile-nav-toggle')
  await assertNoticeIn('.helmx-sidebar[role="dialog"]', 'Mobile notice')
  await browser('press', 'Escape')
  await assertNoticeIn('.helmx-shell', 'Mobile notice')

  await browser('open', 'http://127.0.0.1:3201/?notice=0.14.420#/a/assistant?right=overview')
  await browser('wait', '.right-stage-overlay-dialog')
  await sendNotice('Workbench notice')
  await assertNoticeIn('.right-stage-overlay-dialog', 'Workbench notice')
  await browser('press', 'Escape')
  await browser('wait', '--fn', `!document.querySelector('.right-stage-overlay-dialog')`)
  await assertNoticeIn('.helmx-shell', 'Workbench notice')
  console.log('Toast mobile navigation and narrow workbench: passed')

  // A header may need a second line when less than a usable row fits beside the system buttons.
  await browser('open', 'http://127.0.0.1:3201/?x=0&y=0&width=132&height=36')
  await browser('set', 'viewport', '360', '430')
  await browser('wait', '.workspace-tab-bar[data-window-header="below"]')
  assert.deepEqual(await verticalBounds('#root'), { top: 0, bottom: 430 })
  assert.equal((await rect('.workspace-tab-bar')).top, 0)
  assert.ok((await rect('.helmx-tab-strip-overflow-btn')).top >= 36)
  await browser('eval', `document.querySelector('.workspace-tab-bar').style.top = '-16px'`)
  await browser('wait', '--fn', `document.querySelector('.workspace-tab-bar').style.getPropertyValue('--helmx-window-header-band') === '52px'`)
  assert.ok((await rect('.helmx-tab-strip-overflow-btn')).top >= 36)
  await click('Show conversation header')
  await browser('wait', '.pane-topbar[data-window-header="below"]')
  assert.ok((await rect('.pane-topbar .pane-actions button')).top >= 36)
  await click('Close conversation header')
  await click('Expand table')
  await browser('wait', '.helmx-modal-header[data-window-header="below"]')
  assert.ok((await rect('.helmx-modal-header-actions button:last-child')).top >= 36)
  await closePreview('Close')
  console.log('Narrow titlebar fallback: passed')
} catch (error) {
  console.error(await browser('errors').catch(() => ''), await browser('snapshot', '-i').catch(() => ''))
  throw error
} finally {
  try { await browser('close') } finally { await server.close() }
}
