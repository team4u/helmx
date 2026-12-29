import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { afterEach, test } from 'vitest'
import { renderToString } from 'react-dom/server'
import { act, useState } from 'react'
import { HtmlSandbox, ModalDialog, revokeHtmlScripts, type HtmlSandboxProps } from '../src/index.js'
import { resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const props: HtmlSandboxProps = { title: 'Preview', html: '<p>Page</p>', active: true, running: false }

function frameIn(container: ParentNode) {
  const frame = container.querySelector('iframe')
  assert.ok(frame)
  return frame
}

function inspect(frame: HTMLIFrameElement) {
  const shell = new DOMParser().parseFromString(frame.srcdoc, 'text/html')
  const inner = frameIn(shell)
  const policy = shell.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')!
  const directives = new Map(policy.content.split('; ').map(entry => {
    const [key, ...values] = entry.split(' ')
    return [key, values.join(' ')]
  }))
  return { shell, inner, directives }
}

test('keeps arbitrary HTML inside a second opaque srcdoc and changes script policy on run', async () => {
  const html = '"></iframe><script>1</script><p title="&lt;">&amp; 中文</p>'
  assert.ok(!renderToString(<HtmlSandbox {...props} html={html} />).includes('iframe'))
  await withMountedRoot(<HtmlSandbox {...props} html={html} />, async ({ container, rerender }) => {
    const frame = frameIn(container)
    const { shell, inner, directives } = inspect(frame)
    for (const layer of [frame, inner]) {
      assert.equal(layer.getAttribute('sandbox'), 'allow-scripts')
      assert.equal(layer.hasAttribute('src'), false)
    }
    assert.equal(shell.scripts.length, 1)
    assert.ok(inner.srcdoc.endsWith(html))
    assert.equal(shell.querySelector('base')?.getAttribute('href'), 'about:srcdoc')
    const nonce = shell.scripts[0]!.getAttribute('nonce')
    assert.ok(nonce)
    assert.equal(directives.get('script-src'), `'nonce-${nonce}'`)
    assert.ok(inner.srcdoc.includes(`<script nonce="${nonce}">`))
    for (const key of ['base-uri', 'default-src', 'connect-src', 'worker-src', 'form-action', 'object-src', 'frame-src']) {
      assert.equal(directives.get(key), "'none'")
    }
    for (const key of ['img-src', 'font-src', 'media-src']) assert.equal(directives.get(key), 'data:')
    assert.equal(directives.get('style-src'), "'unsafe-inline' data:")
    await rerender(<HtmlSandbox {...props} html={html} running />)
    assert.ok(!frame.isConnected)
    const running = inspect(frameIn(container))
    assert.deepEqual(running.directives, new Map(directives).set('script-src', "'unsafe-inline' data:"))
    await rerender(<HtmlSandbox {...props} html={html} />)
    assert.notEqual(inspect(frameIn(container)).directives.get('script-src'), directives.get('script-src'))
  })
})

test('moving the host or covering the sandbox destroys the running document before it can reload', async () => {
  function Reader({ covered }: { covered: boolean }) {
    const [running, run] = useState(true)
    return <>
      <HtmlSandbox {...props} running={running} onRevoke={() => run(false)} />
      <button type="button" onClick={() => run(true)}>Run</button>
      <ModalDialog open={covered} title="Other reader" onClose={() => {}}>Text</ModalDialog>
    </>
  }
  await withMountedRoot(<Reader covered={false} />, async ({ container, rerender }) => {
    const first = frameIn(container)
    await act(async () => {
      revokeHtmlScripts(container)
      assert.ok(!first.isConnected)
    })
    const staticFrame = () => inspect(frameIn(container)).directives.get('script-src')!.startsWith("'nonce-")
    assert.ok(staticFrame())
    await act(async () => container.querySelector('button')!.click())
    assert.ok(!staticFrame())
    await rerender(<Reader covered />)
    await rerender(<Reader covered={false} />)
    assert.ok(staticFrame())
  })
})

test('destroys inactive and replaced frames, keeps current callbacks and rejects unrelated messages', async () => {
  const links: string[] = [], errors: string[] = []
  const current = { ...props, title: 'Updated', onNavigate: (s: string) => links.push(s), onError: (s: string) => errors.push(s) }
  await withMountedRoot(<HtmlSandbox {...props} className="preview" />, async ({ container, rerender }) => {
    const frame = frameIn(container)
    assert.equal(frame.title, 'Preview')
    assert.ok(container.querySelector('.preview'))
    assert.equal(frame.style.width, '100%')
    assert.equal(frame.style.height, '100%')
    const source = frame.contentWindow!
    assert.ok(source)
    const post = (value: unknown, type = 'navigate', sender = source, origin = 'null') => {
      window.dispatchEvent(new MessageEvent('message', { data: { type, value }, source: sender, origin }))
    }
    await rerender(<HtmlSandbox {...current} />)
    assert.ok(frameIn(container) === frame)
    assert.equal(frame.title, 'Updated')
    for (const href of ['#part', ' /index.html', '//site', '\\site', 'jAvAScRiPt:void(0)', 'http\ns://site', 'data:,x', 'blob:x', '', null, 42]) post(href)
    post('other.html', 'navigate', window)
    post('other.html', 'navigate', source, 'https://host.invalid')
    post('ignored', 'other')
    post(' ../中文%20a.html?q=1&v=2#part ')
    post('boom', 'error')
    await rerender(<HtmlSandbox {...current} html="second" />)
    assert.ok(!frame.isConnected)
    post('obsolete.html')
    const second = frameIn(container).contentWindow!
    post('page2.html', 'navigate', second)
    await rerender(<HtmlSandbox {...current} active={false} />)
    assert.ok(!container.querySelector('iframe'))
    post('obsolete', 'error', second)
    assert.deepEqual(links, [' ../中文%20a.html?q=1&v=2#part ', 'page2.html'])
    assert.deepEqual(errors, ['boom'])
  })
})

// happy-dom does not enforce iframe CSP. Exercise the generated bridge separately.
test('the bridge leaves fragments local and relays raw links only from its own child', async () => {
  const html = '<a href="./a.html?x=1&amp;y=2"><span>Go</span></a><a href="#part">Jump</a><a download href="file">Save</a>'
  await withMountedRoot(<HtmlSandbox {...props} html={html} />, ({ container }) => {
    const { shell, inner } = inspect(frameIn(container))
    const page = new DOMParser().parseFromString(inner.srcdoc, 'text/html')
    const sent: string[] = []
    const source = {} as Window
    const postMessage = (data: unknown, sender = source) => {
      shell.dispatchEvent(new MessageEvent('message', { source: sender, origin: 'null', data }))
    }
    runInNewContext(shell.scripts[0]!.textContent!, {
      addEventListener: shell.addEventListener.bind(shell), frames: [source],
      parent: { postMessage: ({ type, value }: { type: string; value: string }) => sent.push(`${type} ${value}`) },
    })
    runInNewContext(page.scripts[0]!.textContent!, {
      addEventListener: page.addEventListener.bind(page), window: {}, parent: { postMessage: (data: unknown) => postMessage(data) },
    })
    const click = (selector: string) => page.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    assert.equal(click('span'), false)
    assert.equal(click('a[download]'), false)
    assert.equal(click('a[href="#part"]'), true)
    postMessage({ type: 'navigate', value: 'other.html' }, window)
    assert.deepEqual(sent, ['navigate ./a.html?x=1&y=2'])
  })
})
