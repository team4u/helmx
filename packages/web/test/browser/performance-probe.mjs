import assert from 'node:assert/strict'
import { once } from 'node:events'

// Attach only to the page opened by this agent-browser session. Read cumulative counters without tracing.
export async function performanceProbe(browser, origin, mobile) {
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
