import assert from 'node:assert/strict'
import { createHubHandler } from '@helmx/hub-http'
import type { KernelRuntime } from '@helmx/kernel'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'

/** Run against a live composition root. Keep the process token scoped to one HTTP assertion group. */
export async function withProcessApi(kernel: KernelRuntime, conversationId: number, check: (request: (path: string, body?: unknown) => Promise<Response>) => Promise<void>) {
  const handle = createHubHandler(kernel)
  const token = kernel.processTokens.createProcessToken()
  try {
    await check(async (path, body) => {
      const headers = { authorization: `Bearer ${token.tokenForScope({ nodeId: 'local', conversationId })}` }
      const response = await handle(new Request(`http://127.0.0.1:3202/api/${path}`, body === undefined ? { headers } : {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
      }))
      assert.equal(response.status, 200, path)
      return response
    })
  } finally { token.dispose() }
}

export function composerStatus(kernel: KernelRuntime, pluginId: string, name: string) {
  const { plugins } = kernel
  const slot = () => plugins.listUi().find(i => i.pluginId === pluginId && (i.spec as { target?: string }).target === COMPOSER_STATUS_SLOT)
  return {
    async assertRegistered(order: number, component: RegExp) {
      const summary = plugins.list().find(p => p.id === pluginId)
      assert.equal(summary?.enabled, true)
      assert.equal((slot()?.spec as { order?: number })?.order, order)
      const client = await plugins.getClientModule(pluginId, 'index.tsx')
      assert.ok(client.code.length > 0)
      assert.match(client.code, component)
      return summary!
    },
    async restart(conversationId: number) {
      const read = () => plugins.getPublicSessionDoc(pluginId, name, conversationId).value
      await plugins.disable(pluginId)
      assert.equal(plugins.listUi().some(i => i.pluginId === pluginId), false)
      assert.throws(read, (err: unknown) => err instanceof HelmxError && err.status === 404)
      await plugins.enable(pluginId)
      assert.equal(read(), null)
      assert.ok(slot())
    },
    async assertTransient(dataDir: string) {
      const db = await openHelmxDatabase(dataDir)
      try {
        const rows = await db.db.all('SELECT conversation_id FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ?', pluginId, name)
        assert.equal(rows.length, 0, `${pluginId}.${name} must never be persisted`)
      } finally { await db.close() }
    },
  }
}
