// After pnpm build: node packages/web/test/browser/topic-drafts.mjs [--reuse] [--only desktop|mobile|workbench]
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { startHub } from '@helmx/hub-http'
import { makeFauxProvider } from '@helmx/kernel/testing'
import { createNotesPlugin, createTerminalPlugin } from '@helmx/plugins'
import { assembleHub } from '../../../hub/dist/app.js'

const { values: { reuse, only, terminal } } = parseArgs({ options: {
  reuse: { type: 'boolean', default: false }, only: { type: 'string' }, terminal: { type: 'boolean' },
} })
const layouts = ['desktop', 'mobile', 'workbench']
assert.ok(only === undefined || layouts.includes(only), '--only desktop|mobile|workbench')
const run = promisify(execFile)
const home = join(homedir(), '.helmx')
await mkdir(home, { recursive: true })
const output = await mkdtemp(join(home, 'topic-evidence-'))
const webDistDir = fileURLToPath(new URL('../../dist', import.meta.url))
const report = { reuse, revision: (await run('git', ['rev-parse', 'HEAD'])).stdout.trim(), scenarios: [] }
console.log('Evidence', output)

// Attach only to the page opened by this agent-browser session. Read cumulative counters without tracing.
async function performanceProbe(browser, origin, mobile) {
  const endpoint = new URL(await browser('get', 'cdp-url'))
  const pages = await (await fetch(`http://${endpoint.host}/json/list`)).json()
  const page = pages.find(p => p.type === 'page' && new URL(p.url).origin === origin)
  assert.ok(page, 'Missing isolated Hub page')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
  let id = 0
  async function call(method, params = {}) {
    socket.send(JSON.stringify({ id: ++id, method, params }))
    const signal = AbortSignal.timeout(5000)
    while (true) {
      const [event] = await once(socket, 'message', { signal })
      const response = JSON.parse(event.data)
      if (response.id !== id) continue
      assert.ifError(response.error)
      return response.result
    }
  }
  if (mobile) await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await call('Performance.enable')
  return {
    close: () => socket.close(),
    async read() {
      const { metrics } = await call('Performance.getMetrics')
      return Object.fromEntries(metrics.map(m => [m.name, m.value]))
    },
  }
}

async function scenario(layout) {
  const mobile = layout === 'mobile'
  const workbench = layout === 'workbench'
  const { stdout } = await run('agent-browser', ['session', 'id', '--scope', 'worktree', '--prefix', `draft-${layout}-${process.pid}`])
  const root = await mkdtemp(join(home, 'topic-hub-'))
  const cwd = join(root, 'workspace')
  process.env.HELMX_DATA_DIR = process.env.TMPDIR = root
  const browser = async (...args) => (await run('agent-browser', ['--session', stdout.trim(), ...args], {
    timeout: 20_000, env: { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: '8000' },
  })).stdout.trim()
  const evaluate = code => browser('eval', '-b', Buffer.from(code).toString('base64')).then(JSON.parse)
  const wait = code => browser('wait', '--fn', code)
  const screenshot = name => browser('screenshot', join(output, `${layout}-${name}.png`))
  const trace = { layout, phases: [] }
  report.scenarios.push(trace)
  const alternate = reuse && layout === 'desktop' ? join(root, 'other') : undefined
  const faux = makeFauxProvider({ tokenSize: { min: 16, max: 16 }, ...(alternate && { models: [{ id: 'faux-1' }, { id: 'alternate' }] }) })
  if (alternate) faux.provider.getModels().find(m => m.id === 'alternate').helmxDefaultCwd = alternate
  const reply = '本地验收完成'
  faux.setResponses([{ role: 'assistant', content: [{ type: 'text', text: reply }], stopReason: 'stop', timestamp: Date.now() }])
  let app, hub, probe
  try {
    await mkdir(cwd)
    if (alternate) await mkdir(alternate)
    app = await assembleHub({ dataDir: root, cwd, externalSkillRoots: [], autoUpgradeNodes: false,
      providers: [faux.provider], model: 'faux/faux-1',
    }, terminal && workbench ? [createNotesPlugin, createTerminalPlugin] : [createNotesPlugin])
    const { conversations, profiles } = app.kernel
    await profiles.save({ id: 'writer', name: 'Writer', skills: [] })
    const initial = conversations.listConversations()
    assert.equal(initial.length, 1)
    const anchor = `c/${initial[0].id}`
    hub = await startHub({ kernel: app.kernel, hostname: '127.0.0.1', port: 3202, webDistDir })
    const requests = []
    hub.server.on('request', (req, res) => {
      const path = req.url.split('?')[0]
      if (!path.startsWith('/api/')) return
      const entry = { method: req.method, path }
      requests.push(entry)
      res.on('finish', () => { entry.status = res.statusCode })
    })
    if (mobile) await browser('set', 'device', 'iPhone 14')
    else await browser('set', 'viewport', '1480', '920')
    await browser('open', `${hub.url}/#/${anchor}`)
    await browser('wait', '.auth-gate input[autocomplete="new-password"]')
    probe = await performanceProbe(browser, new URL(hub.url).origin, mobile)
    trace.device = await evaluate(`({ width: innerWidth, height: innerHeight, touch: navigator.maxTouchPoints, language: document.documentElement.lang, ua: navigator.userAgent })`)
    assert.equal(trace.device.width <= 860, mobile)
    assert.equal(trace.device.language, 'zh-CN')
    await evaluate(`(() => {
      const value = crypto.randomUUID();
      for (const input of document.querySelectorAll('.auth-gate input[type="password"]')) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      document.querySelector('.auth-gate form').requestSubmit();
      return true;
    })()`)
    await browser('wait', '.composer-textarea')
    // Fixed observation tail includes menu animations and debounced updates. No networkidle on the SSE page.
    const settle = () => evaluate(`new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))), 400))`)
    await settle()
    let actions
    async function phase(name, act) {
      console.log(layout, name)
      actions = []
      const start = requests.length
      const before = await probe.read()
      await act()
      await settle()
      const after = await probe.read()
      const delta = key => after[key] - before[key]
      const api = requests.slice(start)
      const state = await evaluate(`({
        hash: location.hash,
        tabs: [...document.querySelectorAll('[role="tab"][data-tab-key]')].filter(e => e.checkVisibility()).map(e => e.innerText),
        editors: [...document.querySelectorAll('.agent-standby-pane textarea')].filter(e => e.checkVisibility()).map(e => e.value),
      })`)
      const result = { name, steps: actions.length, actions, apiCount: api.length, api,
        layouts: delta('LayoutCount'), styles: delta('RecalcStyleCount'),
        layoutMs: +((delta('LayoutDuration') + delta('RecalcStyleDuration')) * 1000).toFixed(3),
        conversations: conversations.listConversations().length, calls: faux.state.callCount, ...state }
      trace.phases.push(result)
      console.log(result.hash, result.steps, result.apiCount, result.layouts, result.styles, result.layoutMs)
      assert.ok(Number.isFinite(result.layoutMs))
      assert.ok(api.every(r => r.status >= 200 && r.status < 400), JSON.stringify(api))
      const sent = trace.phases.some(p => p.name === 'send') ? 1 : 0
      assert.equal(result.conversations, initial.length + sent)
      assert.equal(result.calls, sent)
      return result
    }
    const click = async (label, selector) => {
      actions.push(label)
      await browser('click', selector)
    }
    const choose = async label => {
      actions.push(label)
      await browser('find', 'text', label, 'click', '--exact')
    }
    const panel = right => `[data-helmx-panel="${right ? 'split' : 'primary'}"]`
    const editor = right => `${panel(right)} .agent-standby-pane textarea.composer-textarea`
    const expectText = (text, right = workbench) => wait(`[...document.querySelectorAll('${editor(right)}')].some(e => e.checkVisibility() && e.value === ${JSON.stringify(text)})`)
    const bar = right => right ? '.right-stage-tab-bar' : '.workspace-tab-bar'
    const switchTo = async (label, selector) => {
      if (mobile) await click('标签页', '[data-testid="mobile-nav-tabs"]')
      await click(label, mobile ? `.helmx-tab-switcher-row${selector} .helmx-tab-switcher-item` : `.workspace-tab-bar [role="tab"]${selector}`)
    }
    const move = async (right, text) => {
      await evaluate(`(() => {
        const input = [...document.querySelectorAll('${editor(!right)}')].find(e => e.checkVisibility());
        input.setSelectionRange(1, 3, 'backward');
        window.movingInput = input;
        return true;
      })()`)
      await click('标签操作', `${bar(!right)} .helmx-tab-strip-menu-btn`)
      await choose(right ? '移至工作台' : '移至主标签页')
      await expectText(text, right)
      const retained = await evaluate(`(() => {
        const input = [...document.querySelectorAll('${editor(right)}')].find(e => e.checkVisibility());
        return [input === window.movingInput, input.selectionStart, input.selectionEnd, input.selectionDirection];
      })()`)
      assert.deepEqual(retained, [true, 1, 3, 'backward'])
      trace.retainedMoves = (trace.retainedMoves ?? 0) + 1
    }
    const type = async text => {
      const visible = await evaluate(`Array.from(document.querySelectorAll('${editor(workbench)}'), e => e.checkVisibility())`)
      assert.equal(visible.filter(Boolean).length, 1)
      if (!await evaluate(`document.activeElement.matches('${editor(workbench)}')`)) await click('聚焦输入框', editor(workbench))
      actions.push(`输入 ${text}`)
      await browser('keyboard', 'inserttext', text)
      await expectText(text)
    }
    if (workbench) await phase('overview', async () => {
      await click('打开工作台', '.workspace-tab-split-picker-btn')
      await choose('任务总览')
      await browser('wait', `${panel(true)} .overview-newtopic-btn`)
    })
    const startTopic = async () => {
      if (mobile) {
        await click('新建', '[data-testid="mobile-nav-new"]')
        await click('新建会话', '.helmx-mobile-action-sheet-item[aria-label="新建会话"]')
      } else await click('新话题', workbench ? `${panel(true)} .overview-newtopic-btn` : '.sidebar-new-topic-btn')
    }
    const opened = await phase('new', async () => {
      await startTopic()
      await expectText('')
    })
    function target(hash, right = workbench) {
      const main = new URL(hash.slice(2), hub.url)
      const token = main.searchParams.get('right')
      main.searchParams.delete('right')
      if (!right) return main
      assert.ok(token, `No workbench in ${hash}`)
      return new URL(token, hub.url)
    }
    const first = target(opened.hash)
    assert.match(first.pathname, /^\/a\//)
    assert.match(first.searchParams.get('draft') ?? '', /^[a-f0-9]{32}$/)
    const a = '甲稿记录'
    await phase('input', () => type(a))
    await screenshot('draft')
    await phase('away', async () => {
      if (workbench) await click('收起工作台', '.right-stage-collapse-btn')
      else await switchTo(anchor, `[data-tab-key="${anchor}"]`)
      await wait(`location.hash === '#/${anchor}'`)
    })
    const back = await phase('back', async () => {
      if (workbench) await click('展开工作台', '.workspace-tab-split-expand-btn')
      else await switchTo('草稿', '[data-tab-key^="agent:"]')
      await expectText(a)
    })
    assert.equal(target(back.hash).href, first.href)
    if (workbench) {
      const left = await phase('toMain', () => move(false, a))
      assert.equal(target(left.hash, false).href, first.href)
      const right = await phase('toRight', () => move(true, a))
      assert.equal(target(right.hash).href, first.href)
      await screenshot('moved')
      await phase('lock', async () => {
        await click('标签操作', `${bar(true)} .helmx-tab-strip-menu-btn`)
        await choose('锁定工作台（切换主标签时保持显示）')
        await browser('wait', '.right-stage-lock-btn')
      })
      await phase('resize', async () => {
        for (const width of [390, 1480]) {
          actions.push(`视口 ${width}`)
          await browser('set', 'viewport', String(width), '920')
          await wait(`window.movingInput?.checkVisibility() && !!window.movingInput.closest('.right-stage-overlay-dialog') === ${width < 1024}`)
        }
      })
      await phase('unlock', async () => {
        await click('解锁工作台', '.right-stage-lock-btn')
        await wait(`!document.querySelector('.right-stage-lock-btn') && window.movingInput?.checkVisibility()`)
      })
    }
    if (reuse && !workbench) {
      const again = await phase('reuse', async () => {
        await startTopic()
        await expectText(a)
      })
      assert.equal(target(again.hash).href, first.href)
      assert.deepEqual(again.editors, [a])
      assert.equal(again.apiCount, 0)
      await browser('reload')
      await expectText(a)
      await settle()
      assert.equal(target(await evaluate('location.hash')).href, first.href)
      trace.reloadVerified = true
      await screenshot('reused')
    }
    if (alternate) {
      await phase('switchModel', async () => {
        await click('会话模型', '.composer-model-button')
        await choose('alternate')
        await wait(`document.querySelector('.agent-standby-directory')?.textContent === ${JSON.stringify(alternate)}`)
      })
      const other = await phase('defaultDraft', async () => {
        await startTopic()
        await expectText('')
        await type('乙稿记录')
      })
      assert.notEqual(target(other.hash).href, first.href)
      const reset = await phase('resetConflict', async () => {
        await switchTo('甲稿', `[data-tab-key="agent:draft:${first.searchParams.get('draft')}"]`)
        await expectText(a)
        await click('会话模型', '.composer-model-button')
        await click('跟随角色默认', '.composer-model-reset')
        await browser('wait', '--text', '目标已有草稿')
        await screenshot('reset-conflict')
        await click('新话题', '.workspace-tab-add-btn')
        await expectText(a)
      })
      assert.equal(target(reset.hash).href, first.href)
      assert.equal(reset.apiCount, 0)
    }
    const sent = await phase('send', async () => {
      await click('发送', `${panel(workbench)} .agent-standby-pane .btn-send:not(:disabled)`)
      await wait(`document.querySelector('${panel(workbench)}').innerText.includes('${reply}')`)
    })
    const [created] = conversations.listConversations().filter(c => c.id !== initial[0].id)
    assert.equal(target(sent.hash).pathname, `/c/${created.id}`)
    assert.ok(!target(sent.hash).searchParams.has('draft'))
    assert.equal(await conversations.getLastAssistantText(created.id), reply)
    const detail = await conversations.getConversationDetail(created.id, { limit: 10 })
    assert.deepEqual(detail.entries.filter(e => e.kind === 'helmx.input').map(e => e.data.text), [a])
    assert.equal(sent.api.filter(r => r.method === 'POST' && r.path === '/api/conversations').length, 1)
    assert.equal(sent.api.filter(r => r.method === 'POST' && r.path === `/api/conversations/${created.id}/input`).length, 1)
    await screenshot('sent')
    if (alternate) {
      assert.equal(created.cwd, alternate)
      assert.equal(created.model, 'faux/alternate')
      trace.created = { model: created.model, cwd: created.cwd }
      await phase('returnToDefault', async () => { await startTopic(); await expectText('乙稿记录') })
    }
    if (workbench && terminal) {
      const { item: { id } } = await app.kernel.plugins.invokeAction('builtin:terminal', 'create', {
        nodeId: 'local', cwd, presetId: 'shell', command: '/bin/sh', title: 'Workspace test',
      })
      try {
        let connections = 0
        hub.server.on('upgrade', () => { connections++ })
        await evaluate(`location.hash = '#/views/builtin%3Aterminal/workspace?sp.id=${encodeURIComponent(id)}'`)
        const viewport = `[data-terminal-id="${id}"][data-input-locked="false"] .xterm`
        await wait(`document.querySelector('${viewport}')?.checkVisibility()`)
        await settle()
        assert.ok(connections > 0)
        const initialConnections = connections
        await evaluate(`!!(window.terminalCanvas = document.querySelector('${viewport}'))`)
        for (const split of [true, false]) {
          await phase(split ? 'terminalToRight' : 'terminalToMain', async () => {
            await click('标签操作', `${bar(!split)} .helmx-tab-strip-menu-btn`)
            await choose(split ? '移至工作台' : '移至主标签页')
            await wait(`document.querySelector('${panel(split)} ${viewport}')?.checkVisibility()`)
          })
          assert.ok(await evaluate(`document.querySelector('${viewport}') === window.terminalCanvas`))
          assert.equal(connections, initialConnections)
        }
        trace.terminal = { initialConnections, connections, retained: true }
      } finally {
        await app.kernel.plugins.invokeAction('builtin:terminal', 'close', { id })
      }
    }
  } catch (error) {
    if (hub) {
      console.error(await browser('snapshot', '-i').catch(() => ''))
      await screenshot('failure').catch(() => {})
    }
    throw error
  } finally {
    probe?.close()
    await browser('close').catch(() => {})
    await hub?.closeIngress()
    await app?.close()
    await hub?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 2 })
  }
}

try {
  for (const layout of only ? [only] : layouts) await scenario(layout)
  report.passed = true
} finally {
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
}
