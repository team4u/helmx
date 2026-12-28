import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startHub } from '@helmx/hub-http'
import { assembleHub } from '../../../hub/dist/app.js'

const run = promisify(execFile)
const { stdout } = await run('agent-browser', ['session', 'id', '--scope', 'worktree', '--prefix', `reading-position-${process.pid}`])
const session = stdout.trim()
const browser = async (...args) => (await run('agent-browser', ['--session', session, ...args], {
  timeout: 15_000, env: { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: '6500' },
})).stdout.trim()
const evaluate = (code) => browser('eval', '-b', Buffer.from(code).toString('base64')).then(JSON.parse)
const wait = (code) => browser('wait', '--fn', code)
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
let app, hub
try {
  process.env.HELMX_DATA_DIR = root
  process.env.TMPDIR = root
  await mkdir(cwd)
  for (let i = 1; i <= 7; i++) await writeFile(join(cwd, `paper${i}.md`), markdown)
  app = await assembleHub({ dataDir: root, cwd, externalSkillRoots: [], autoUpgradeNodes: false }, [])
  const { kernel } = app
  const a = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Reader A', cwd })
  const b = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Reader B', cwd })
  const artifact = await kernel.artifacts.writeUploaded(a.id, { name: 'report.md', mimeType: 'text/markdown', bytes: Buffer.from(markdown) })
  hub = await startHub({ kernel, hostname: '127.0.0.1', port: 3202, webDistDir: fileURLToPath(new URL('../../dist', import.meta.url)) })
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
  console.error(error.stderr?.trim() || error.message)
  console.error(await evaluate(`({ hash: location.hash, previews: [...document.querySelectorAll('[data-right-frame-visible="true"] .preview-surface-body, .preview-modal-body')].map(el => ({ top: el.scrollTop, codeLines: el.querySelectorAll('.code-line').length, highlighted: el.querySelector('[data-highlighted="true"]')?.dataset.line, text: el.textContent.slice(0, 160) })) })`).catch(() => ''))
  process.exitCode = 1
} finally {
  await browser('close').catch(() => {})
  await hub?.closeIngress()
  await app?.close()
  await hub?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 2 })
}
