import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startHub } from '@helmx/hub-http'
import { makeFauxProvider } from '@helmx/kernel/testing'
import { createMentionsPlugin, createVisualPlugin } from '@helmx/plugins'
import { performanceProbe } from './performance-probe.mjs'
import { assembleHub } from '../../../hub/dist/app.js'

const run = promisify(execFile)
const { stdout } = await run('agent-browser', ['session', 'id', '--scope', 'worktree', '--prefix', `reading-position-${process.pid}`])
const session = stdout.trim()
const browser = async (...args) => (await run('agent-browser', ['--session', session, ...args], {
  timeout: 15_000, env: { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: '6500' },
})).stdout.trim()
const evaluate = (code) => browser('eval', '-b', Buffer.from(code).toString('base64')).then(JSON.parse)
const wait = (code) => browser('wait', '--fn', code).catch(error => { throw new Error(`${code} — ${error.message}`) })
const resize = (width) => browser('set', 'viewport', String(width), '920')
const root = await mkdtemp(join(homedir(), '.helmx', 'reading-position-'))
const cwd = join(root, 'workspace')
const markdown = Array.from({ length: 120 }, (_, n) => `## Section ${n + 1}\n\nParagraph ${n + 1}. ${'A paragraph wraps onto different lines as the viewport changes. '.repeat(4)}`).join('\n\n')
const body = '.right-stage-frame[data-right-frame-visible="true"] .preview-surface-body'
const modalBody = '.preview-modal .preview-modal-body'
const openHash = (hash) => evaluate(`location.hash=${JSON.stringify(hash)}`)
const markdownReady = (selector = body) => wait(`document.querySelector('${selector} .artifact-markdown-preview')?.clientHeight > 5000`)
const measure = (selector = body) => evaluate(`(async () => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const scroller = document.querySelector('${selector}');
  const top = scroller.getBoundingClientRect().top;
  const selector = '[data-md-start-line], .code-line[data-line]';
  const block = [...scroller.querySelectorAll(selector)].find(el => el.getBoundingClientRect().bottom > top + 4);
  return { top: scroller.scrollTop, line: Number(block?.dataset.mdStartLine ?? block?.dataset.line), text: block?.textContent?.trim(), same: window.original === scroller }
})()`)
const readSection = async (section, selector = body) => {
  await evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const scroller = document.querySelector('${selector}');
    const section = [...scroller.querySelectorAll('h2')].find(el => el.textContent === 'Section ${section}');
    scroller.scrollTop += section.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 8;
    window.original = scroller;
    return true;
  })()`)
  const position = await measure(selector)
  assert.equal(position.text, `Section ${section}`)
  return position
}
const assertSection = async (section, label, selector = body) => {
  const position = await measure(selector)
  assert.equal(position.text, `Section ${section}`, `${label}. Found line ${position.line} at ${position.top}px`)
  return position
}
const clickView = (mode) => browser('click', `.right-stage-frame[data-right-frame-visible="true"] .preview-surface-toolbar .helmx-tabs-segmented [role="tab"]:${mode === 'rich' ? 'first' : 'last'}-child`)
let app, hub, probe
try {
  process.env.HELMX_DATA_DIR = root
  process.env.TMPDIR = root
  await mkdir(cwd)
  for (let i = 1; i <= 7; i++) await writeFile(join(cwd, `paper${i}.md`), markdown)
  const faux = makeFauxProvider({ tokenSize: { min: 512, max: 512 } })
  app = await assembleHub({ dataDir: root, cwd, externalSkillRoots: [], autoUpgradeNodes: false, providers: [faux.provider], model: 'faux/faux-1' }, [createMentionsPlugin, createVisualPlugin])
  const { kernel } = app
  const a = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Reader A', cwd })
  const b = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Reader B', cwd })
  const artifact = await kernel.artifacts.writeUploaded(a.id, { name: 'report.md', mimeType: 'text/markdown', bytes: Buffer.from(markdown) })
  const c = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Reader C', cwd })
  const d = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Reader D', cwd })
  const seed = async (conversation, text) => {
    faux.setResponses([{ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now() }])
    await kernel.conversations.submitInput(conversation.id, 'Read')
    await kernel.conversations.waitForIdle(conversation.id)
  }
  const report = await kernel.artifacts.writeUploaded(b.id, { name: 'links.md', mimeType: 'text/markdown', bytes: Buffer.from(`[next](paper2.md)\n\n${markdown}`) })
  await writeFile(join(cwd, 'demo.html'), '<p>Static</p><script>window.top.postMessage("demo-ran", "*")</script>')
  await seed(c, `${markdown.slice(0, 4000)}\n\n[details](conversation:${d.id})\n\n${markdown.slice(4000, 8000)}`)
  await seed(d, `[return](conversation:${c.id}) [nested file](paper3.md)`)
  await seed(b, `[related](conversation:${c.id}) [document](artifact:${report.id}) [demo](demo.html)`)
  await seed(a, '```html-preview\n<html><body>Reorder<script>window.top.postMessage("card-ran", "*")</script></body></html>\n```')
  hub = await startHub({ kernel, hostname: '127.0.0.1', port: 3202, webDistDir: fileURLToPath(new URL('../../dist', import.meta.url)) })
  const requests = []
  hub.server.on('request', req => { if (req.url.startsWith('/api/')) requests.push(req.url.split('?')[0]) })
  const primaryTab = (id) => `.workspace-tab-bar [role="tab"][data-tab-key="c/${id}"]`
  const fileTab = (i) => `.right-stage-tab-bar [role="tab"][data-tab-key="file:${a.id}:paper${i}.md"]`
  const rightHash = (target) => `#/c/${a.id}?right=${encodeURIComponent(target)}`
  const openFile = async (i) => {
    await openHash(rightHash(`file@${a.id}?path=paper${i}.md`))
    await wait(`document.querySelector('[data-right-frame-visible="true"] [data-file-path="paper${i}.md"]') !== null`)
    await markdownReady()
  }
  await browser('open', `${hub.url}/#/c/${b.id}`)
  await resize(1480)
  await browser('wait', '.auth-gate input[autocomplete="new-password"]')
  await evaluate(`(() => {
    const value = crypto.randomUUID();
    for (const input of document.querySelectorAll('.auth-gate input[type="password"]')) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    document.querySelector('.auth-gate form').requestSubmit();
    return true;
  })()`)
  await browser('wait', primaryTab(b.id))
  probe = await performanceProbe(browser, new URL(hub.url).origin, false)
  const click = selector => browser('click', selector)
  const visible = selector => wait(`document.querySelector('${selector}')?.checkVisibility()`)
  const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
  const phase = async (name, act) => {
    const start = requests.length
    const before = await probe.read()
    await act()
    await settle()
    const after = await probe.read()
    const delta = key => after[key] - before[key]
    console.log(name, JSON.stringify({ requests: requests.slice(start), layout: delta('LayoutCount'), style: delta('RecalcStyleCount'), layoutMs: Math.round(1000 * (delta('LayoutDuration') + delta('RecalcStyleDuration'))) }))
  }
  const related = '.helmx-target-link'
  const reader = '.conversation-preview'
  const link = `${reader} .conversation-preview-page:not([inert]) ${related}`
  const sourceHash = await evaluate('location.hash')
  await visible(related)
  await phase('Related conversations', async () => {
    await evaluate(`window.trigger = document.querySelector('${related}'); true`)
    await click(related)
    await visible(link)
    await browser('fill', `${reader} .composer-textarea`, 'draft C')
    await evaluate(`window.reader = document.querySelector('${reader}'); window.child = document.querySelector('${link}'); child.scrollIntoView({ block: 'center' }); true`)
    await wait('child.getBoundingClientRect().top > 0 && child.getBoundingClientRect().bottom < innerHeight')
    await settle()
    const top = await evaluate('child.getBoundingClientRect().top')
    await click(link)
    await visible(`${reader} button[aria-label="返回上一层"]`)
    await browser('press', 'Escape')
    await visible(link)
    await settle()
    assert.ok(await evaluate(`reader === document.querySelector('${reader}') && reader.querySelector('.composer-textarea').value === 'draft C'`))
    const returned = await evaluate(`({ focus: document.activeElement === child, drift: child.getBoundingClientRect().top - ${top} })`)
    assert.ok(returned.focus && Math.abs(returned.drift) < 1, JSON.stringify(returned))
    console.log('Return', returned)
    await click(link)
    await visible(`${reader} button[aria-label="返回上一层"]`)
    await click(`${reader} .helmx-modal-header-actions button:has(.lucide-x)`)
    await wait('document.activeElement === trigger')
    assert.equal(await evaluate('location.hash'), sourceHash)
  })
  const docLink = `[data-preview-artifact="${report.id}"]`
  const next = '.preview-modal .attachment-chip'
  await phase('Document history', async () => {
    await click(docLink)
    await visible(next)
    await click('.preview-modal button:has(.lucide-maximize-2)')
    await evaluate('window.dialog = document.querySelector(".preview-modal"); true')
    await click(next)
    await wait('location.hash.includes("modal=file")')
    await markdownReady(modalBody)
    assert.ok(await evaluate(`dialog === document.querySelector('.preview-modal.helmx-modal-fullscreen')`))
    await browser('back')
    await visible(next)
    await browser('forward')
    await wait('location.hash.includes("modal=file")')
    await markdownReady(modalBody)
  })
  await browser('reload')
  await markdownReady(modalBody)
  await phase('File to workbench', async () => {
    await readSection(34, modalBody)
    await click('.preview-modal button:has(.lucide-panel-right)')
    await markdownReady()
    await assertSection(34, 'Promote workspace file')
    await wait('location.hash.includes("right=") && !location.hash.includes("modal=")')
    await browser('back')
    await wait(`location.hash === '${sourceHash}'`)
  })
  await phase('Command palette over document', async () => {
    await click(docLink)
    await visible(next)
    const address = await evaluate('({ hash: location.hash, length: history.length })')
    await browser('press', 'Control+k')
    await visible('.palette-header input')
    assert.deepEqual(await evaluate('({ hash: location.hash, length: history.length })'), address)
    await browser('press', 'Escape')
    await wait('!document.querySelector(".palette-header")')
    await settle()
    assert.deepEqual(await evaluate('({ hash: location.hash, length: history.length })'), address)
    await browser('press', 'Control+k')
    await browser('fill', '.palette-header input', 'paper3.md')
    const result = `[data-omnibox-id="workspace-file:${b.id}:paper3.md"]`
    await visible(result)
    await click(result)
    await wait('location.hash.includes("paper3.md")')
    await markdownReady(modalBody)
    await browser('back')
    await visible(next)
    await browser('press', 'Escape')
    await wait(`location.hash === '${sourceHash}'`)
  })
  await evaluate(`window.runs = 0; window.addEventListener('message', e => { if (e.data === 'demo-ran') window.runs++ }); true`)
  await resize(390)
  const runScript = '.preview-modal button:has(.lucide-play):enabled'
  await phase('Mobile HTML', async () => {
    await browser('find', 'text', 'demo', 'click', '--exact')
    await visible(runScript)
    await click(runScript)
    await visible('.preview-modal .lucide-square')
    await wait('window.runs === 1')
    await click('.preview-modal button:has(.lucide-minus)')
    await visible('[data-resume-preview]')
    await wait('!document.querySelector(".html-preview-stage iframe")')
    await resize(1480)
    await click('[data-resume-preview]')
    await visible(runScript)
    await visible('.html-preview-stage iframe')
    assert.equal(await evaluate('window.runs'), 1)
    await browser('press', 'Escape')
    await wait(`location.hash === '${sourceHash}'`)
  })
  await phase('HTML workbench breakpoint', async () => {
    await browser('find', 'text', 'demo', 'click', '--exact')
    await visible(runScript)
    await click('.preview-modal button:has(.lucide-panel-right)')
    const play = '[data-right-frame-visible="true"] button:has(.lucide-play):enabled'
    await visible(play)
    await click(play)
    await visible('[data-right-frame-visible="true"] .lucide-square')
    await wait('window.runs === 2')
    await resize(390)
    await visible('.right-stage-overlay-dialog .html-preview-stage iframe')
    await visible(play)
    await resize(1480)
    await visible(play)
    await settle()
    assert.ok(await evaluate(`document.querySelector('.html-preview-stage iframe').srcdoc.includes("script-src 'nonce-")`))
    assert.equal(await evaluate('window.runs'), 2, 'Only the two explicit runs executed scripts')
  })
  await phase('Nested file to workbench', async () => {
    await click(related)
    await visible(link)
    await click(link)
    const nested = `${reader} .conversation-preview-page:not([inert]) button.attachment-chip`
    await visible(nested)
    await click(nested)
    await markdownReady(modalBody)
    await browser('press', 'Escape')
    await wait(`document.activeElement === document.querySelector('${nested}')`)
    await click(nested)
    await markdownReady(modalBody)
    await click('.preview-modal button:has(.lucide-panel-right)')
    await markdownReady()
    await settle()
    await wait(`!document.querySelector('.conversation-preview') && document.activeElement.closest('[data-helmx-panel="split"]') !== null`)
  })
  await phase('Running HTML workbench tab reorder', async () => {
    await openHash(`#/c/${a.id}`)
    await visible('.visual-more')
    await click('.visual-more')
    await click('[role="menuitem"]:has(.lucide-pin)')
    const tab = '.right-stage-tab-bar [role="tab"][data-tab-key$="/visual-cards"]'
    const play = '.visual-panel button:has(.lucide-play):enabled'
    await visible(play)
    await openHash(rightHash('wb/artifacts'))
    await visible('.right-stage-tab-bar [data-tab-key$=":artifacts"]')
    await click(tab)
    await visible(play)
    await evaluate(`window.cardRuns = 0; window.addEventListener('message', e => { if (e.data === 'card-ran') window.cardRuns++ }); true`)
    await click(play)
    await wait('window.cardRuns === 1')
    await evaluate(`window.liveFrame = document.querySelector('.visual-panel iframe').contentWindow; document.querySelector('${tab}').focus(); true`)
    await browser('press', 'Alt+Shift+ArrowRight')
    await wait(`document.querySelectorAll('.right-stage-tab-bar [role="tab"]')[1] === document.querySelector('${tab}')`)
    await settle()
    assert.ok(await evaluate(`liveFrame === document.querySelector('.visual-panel iframe').contentWindow && cardRuns === 1`))
    await click('.right-stage-tab-bar [data-tab-key$=":artifacts"]')
    await click(tab)
    await visible(play)
    assert.equal(await evaluate('cardRuns'), 1)
  })
  await openFile(1)
  await openFile(2)
  await browser('click', fileTab(1))
  await markdownReady()
  const start = await readSection(28)
  await browser('click', fileTab(2))
  await browser('click', fileTab(1))
  await markdownReady()
  assert.equal((await assertSection(28, 'Switch back from the other workbench tab')).same, true)
  await browser('click', primaryTab(b.id))
  assert.equal(await evaluate('window.original.isConnected'), true)
  await browser('click', primaryTab(a.id))
  await markdownReady()
  assert.equal((await assertSection(28, 'Return to the workbench from another primary tab')).same, true)
  for (let i = 2; i <= 7; i++) await openFile(i)
  assert.equal(await evaluate('window.original.isConnected'), false)
  await evaluate(`document.querySelector('${fileTab(1)}').scrollIntoView({ inline: 'center' }); true`)
  await browser('click', fileTab(1))
  await markdownReady()
  assert.equal((await assertSection(28, 'Return after eviction')).same, false)
  console.log('Workbench and primary tab switching, shared budget and reload after eviction passed')

  for (const width of [1080, 980, 680, 1480]) {
    await resize(width)
    await markdownReady()
    await assertSection(28, `Resize to ${width}px`)
  }
  await clickView('source')
  await browser('wait', `${body} .preview-modal-code`)
  assert.equal((await measure()).line, start.line)
  await clickView('rich')
  await markdownReady()
  await assertSection(28, 'Return from source mode')
  await browser('reload')
  await markdownReady()
  await assertSection(28, 'Restore after browser reload')
  await writeFile(join(cwd, 'paper1.md'), `## Added introduction\n\n${'A new paragraph above the anchor. '.repeat(80)}\n\n${markdown}`)
  await wait(`document.querySelector('${body} h2')?.textContent === 'Added introduction'`)
  await assertSection(28, 'Update the document above the reading position')
  await evaluate(`(() => { document.querySelector('${body} h2').style.marginBlockEnd = '240px'; return true })()`)
  await assertSection(28, 'Late layout height change above the reading position')
  console.log('Resize, source mode alignment, browser reload and live document reflow passed')

  await openHash(`#/c/${a.id}?modal=artifact&conv=${a.id}&id=${encodeURIComponent(artifact.id)}`)
  await markdownReady(modalBody)
  await readSection(42, modalBody)
  await browser('click', '.preview-modal button:has(svg.lucide-panel-right)')
  await wait(`document.querySelector('[data-right-frame-visible="true"] [data-artifact-id="${artifact.id}"]') !== null`)
  await markdownReady()
  await assertSection(42, 'Promote from artifact modal to workbench')
  const lineHash = rightHash(`file@${a.id}?path=paper1.md&line=350`)
  await openHash(lineHash)
  await browser('wait', `${body} .code-line[data-line="350"][data-highlighted="true"]`)
  const located = await measure()
  assert.ok(located.line > 300 && located.line <= 350, 'Explicit line jump overrides the earlier reading position')
  await clickView('rich')
  await markdownReady()
  await readSection(24)
  await openHash(`${lineHash}&modal=artifact&conv=${a.id}&id=${encodeURIComponent(artifact.id)}`)
  await markdownReady(modalBody)
  await evaluate('history.back(); true')
  await wait('!location.hash.includes("modal=")')
  await assertSection(24, 'Closing an unrelated modal via Back keeps the current chapter')
  await evaluate(`document.querySelector('${body}').scrollTop = 0; true`)
  await measure()
  await browser('reload')
  await markdownReady()
  assert.equal((await measure()).top, 0, 'Reload at the top does not replay a consumed line jump')
  console.log('Artifact handoff, explicit line jumps, Back and top-of-document reload passed')
} catch (error) {
  console.error(error.stderr?.trim() || error.stack)
  console.error(await evaluate(`performance.getEntriesByType('resource').slice(-12).map(entry => [new URL(entry.name).pathname, entry.responseStatus])`).catch(() => ''))
  console.error((await browser('snapshot', '-i').catch(() => '')).slice(-1700))
  console.error(await evaluate(`({ hash: location.hash, previews: [...document.querySelectorAll('[data-right-frame-visible="true"] .preview-surface-body, .preview-modal-body')].map(el => ({ top: el.scrollTop, codeLines: el.querySelectorAll('.code-line').length, highlighted: el.querySelector('[data-highlighted="true"]')?.dataset.line, text: el.textContent.slice(0, 160) })) })`).catch(() => ''))
  process.exitCode = 1
} finally {
  probe?.close()
  await browser('close').catch(() => {})
  await hub?.closeIngress()
  await app?.close()
  await hub?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 2 })
}
