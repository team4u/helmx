import { onTestFinished } from 'vitest'
import { resetPluginClientCache } from '../../src/lib/plugin-client.js'

/** Capture per test so the SSR and DOM workers each restore their own URL implementation. */
export function isolatePluginLoader() {
  const { fetch } = globalThis
  const { createObjectURL, revokeObjectURL } = URL
  onTestFinished(() => {
    globalThis.fetch = fetch
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    resetPluginClientCache()
  })
}

let moduleSeq = 0
export function serveClientModules() {
  let next: { code: string; hash: string; url?: string }
  let imports = 0
  globalThis.fetch = async () => new Response(next.code, { headers: { 'x-helmx-client-hash': next.hash } })
  URL.createObjectURL = () => {
    imports++
    if (next.url === undefined) throw new Error('意外的重复 import')
    const url = next.url
    next.url = undefined
    return url
  }
  URL.revokeObjectURL = () => {}
  function serve(code: string, hash: string) {
    next = { code, hash, url: `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}#css-${++moduleSeq}` }
  }
  return { serve, get imports() { return imports } }
}
