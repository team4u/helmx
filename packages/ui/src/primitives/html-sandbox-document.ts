// srcdoc inherits its embedder's CSP. The trusted outer document must own frame-src:
// a policy on the preview alone would not restrict its own location changes.
const shellScript = `
addEventListener('message', event => {
  if (event.origin !== 'null' || event.source !== frames[0]) return
  const { type, value } = event.data ?? {}
  if ((type === 'navigate' || type === 'error') && typeof value === 'string' && value.length <= 2048) {
    parent.postMessage({ type, value }, '*')
  }
})
addEventListener('securitypolicyviolation', event => {
  if (event.effectiveDirective === 'frame-src') {
    parent.postMessage({ type: 'error', value: 'Blocked frame navigation' }, '*')
  }
})`

const previewScript = `
(() => {
  const send = (type, value) => parent.postMessage({ type, value }, '*')
  addEventListener('click', event => {
    const link = event.composedPath().find(node => node.matches?.('a[href],area[href]'))
    if (!link) return
    const href = link.getAttribute('href')
    if (href.trim().startsWith('#')) return
    event.preventDefault()
    if (!link.hasAttribute('download')) send('navigate', href)
  }, true)
  addEventListener('error', event => send('error', event.message))
  addEventListener('unhandledrejection', event => send('error', String(event.reason)))

  // connect-src does not cover ICE. This limits the preview's own window only.
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false })
  }
})()`

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

export function sandboxDocument(html: string, running: boolean): string {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))))
  const scripts = running ? "'unsafe-inline' data:" : `'nonce-${nonce}'`
  const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; worker-src 'none'; script-src ${scripts}; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:`
  const head = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">`
  const preview = `${head}<script nonce="${nonce}">${previewScript}</script>${html}`
  // Give fragment links a local base instead of resolving them against the host URL.
  return `${head}<base href="about:srcdoc"><meta http-equiv="Content-Security-Policy" content="${policy}">
<style>body{margin:0;background:Canvas}iframe{display:block;width:100%;height:100vh;border:0}</style>
<script nonce="${nonce}">${shellScript}</script>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="HTML" srcdoc="${attribute(preview)}"></iframe>`
}

export function isRelativePage(href: string): boolean {
  const path = href.trim()
  return !!path && !/^[#/?]|^[a-z][a-z\d+.-]*:|[\\\u0000-\u001f\u007f]/i.test(path)
}
