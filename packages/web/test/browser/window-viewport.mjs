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
const closePreview = async (name) => {
  await click(name)
  await browser('wait', '--fn', `!document.querySelector('.helmx-modal-fullscreen, .helmx-modal-docked')`)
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
    assert.deepEqual(await verticalBounds('#root'), { top, bottom: height })
    if (titlebar) {
      assert.deepEqual(await rect('.helmx-window-drag-region'), {
        top: titlebar.y, bottom: top, left: titlebar.x, right: titlebar.x + titlebar.width,
      })
    } else {
      assert.equal(await browser('eval', `getComputedStyle(document.querySelector('#helmx-window-titlebar')).display === 'none'`), 'true')
    }

    await click('All open tabs')
    await insideWindow('.helmx-tab-strip-popover', top, height)
    await browser('scrollintoview', '.helmx-tab-strip-popover-list .helmx-tab-strip-popover-row:last-child button')
    await click('Conversation tab 24')

    if (width <= 860) {
      await click('Open tab switcher')
      await insideWindow('.helmx-mobile-sheet', top, height)
      await click('Close')
    }
    await click('Open search layout')
    await insideWindow('.palette-modal', top, height)
    await browser('scrollintoview', '.palette-modal button:last-child')
    await click('Result 24')

    await click('Expand table')
    assert.deepEqual(await verticalBounds('.helmx-modal-fullscreen'), { top, bottom: height })
    await click('Wrap cells')
    assert.equal(await browser('get', 'attr', '.msg-md-table-modal-scroll', 'data-wrap-cells'), 'true')
    await closePreview('Close')

    await click('Open diagram')
    assert.deepEqual(await verticalBounds('.helmx-modal-fullscreen'), { top, bottom: height })
    await click('Zoom in (+)')
    await browser('wait', '--text', '120%')
    if (width > 860) {
      await click('Dock to side')
      assert.deepEqual(await verticalBounds('.helmx-modal-docked'), { top, bottom: height })
      await click('Minimize')
      await browser('click', '[data-modal-restore-id]')
      await browser('wait', '.helmx-modal-docked')
      await browser('wait', '--text', '120%')
    }
    await closePreview('Close (Esc)')

    await click('Open details')
    await browser('wait', '.primary-drawer-content')
    assert.deepEqual(await verticalBounds('.primary-drawer-content'), { top, bottom: height })
    await browser('find', 'role', 'combobox', 'click', '--name', 'Choice')
    await insideWindow('.helmx-select-popover', top, height)
    await browser('press', 'Escape')
    await browser('wait', '--fn', `!document.querySelector('.helmx-select-popover')`)
    await click('Open menu')
    await insideWindow('.helmx-dropdown-content', top, height)
    await browser('find', 'role', 'menuitem', 'click', '--name', 'Menu item')
    await click('Close')
    await browser('wait', '--fn', `!document.querySelector('.primary-drawer-content')`)

    await click('Open popover')
    await insideWindow('.helmx-popover-content', top, height)
    if (titlebar) {
      const tallerTop = top + 16
      await browser('eval', `document.documentElement.style.setProperty('--helmx-titlebar-height', '${titlebar.height + 16}px')`)
      assert.deepEqual(await verticalBounds('#root'), { top: tallerTop, bottom: height })
      await insideWindow('.helmx-popover-content', tallerTop, height)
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
} catch (error) {
  console.error(await browser('errors').catch(() => ''), await browser('snapshot', '-i').catch(() => ''))
  throw error
} finally {
  try { await browser('close') } finally { await server.close() }
}
