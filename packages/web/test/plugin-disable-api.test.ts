/**
 * 插件治理 API 客户端契约与独立二进制 Bearer 通道 401 统一派发测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ACTION_CATALOG_HEADERS, ACTION_FINGERPRINT_HEADER, ACTION_VERSION_HEADER } from '@helmx/protocol/browser'
import { jsonOk, listenUnauthorized, withFetchJson, withFetchStub } from './helpers/fetch-stub.js'

const { ApiClientError, artifactsApi, conversationsApi, pluginsApi } = await import('../src/lib/api.js')

test('Web uses the advertised contract for subsequent action requests', async () => {
  const contract = { pluginId: 'catalog-test', actionId: 'read', version: 1, fingerprint: 'c'.repeat(64) }
  await withFetchStub(async (url, init) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get(ACTION_VERSION_HEADER), '1')
    if (String(url) === '/api/actions') {
      assert.equal(headers.get(ACTION_FINGERPRINT_HEADER), ACTION_CATALOG_HEADERS[ACTION_FINGERPRINT_HEADER])
      return jsonOk([{ pluginId: contract.pluginId, id: contract.actionId, stable: true, contract }], { headers: ACTION_CATALOG_HEADERS })
    }
    assert.equal(headers.get(ACTION_FINGERPRINT_HEADER), contract.fingerprint)
    return jsonOk({ ok: true })
  }, async () => {
    await pluginsApi.listActions()
    await pluginsApi.invokeAction(contract.pluginId, contract.actionId, {})
  })
})

test('pluginsApi.disable：默认与 force=false 不传 body，force=true 携带 ?force=true', async () => {
  await withFetchJson({}, async (stub) => {
    await pluginsApi.disable('builtin:workflow')
    await pluginsApi.disable('builtin:herdr', { force: true })
    await pluginsApi.disable('builtin:triggers', { force: false })
    assert.deepEqual(
      stub.calls.map((c) => ({ method: c.method, url: c.url, bodyText: c.bodyText })),
      [
        { method: 'POST', url: '/api/plugins/builtin%3Aworkflow/disable', bodyText: undefined },
        { method: 'POST', url: '/api/plugins/builtin%3Aherdr/disable?force=true', bodyText: undefined },
        { method: 'POST', url: '/api/plugins/builtin%3Atriggers/disable', bodyText: undefined },
      ],
    )
  }, { fallback: [] })
})

test('独立 Bearer 二进制 fetch 收到 401 均派发 helmx:unauthorized', async () => {
  const unauth = listenUnauthorized()
  try {
    await withFetchStub(async () => jsonOk({ error: { code: 'unauthorized', message: 'token expired' } }, 401), async () => {
      const file = new File([new Uint8Array([1, 2, 3])], 'demo.bin', { type: 'application/octet-stream' })
      const is401 = (err: unknown) => err instanceof ApiClientError && err.status === 401
      await assert.rejects(() => conversationsApi.uploadArtifact(7, file), is401)
      await assert.rejects(() => conversationsApi.fetchWorkspaceFileBlob(7, 'README.md'), is401)
      await assert.rejects(() => artifactsApi.fetchBlob('art-1'), is401)
      assert.deepEqual(unauth.events, ['helmx:unauthorized', 'helmx:unauthorized', 'helmx:unauthorized'])
    })
  } finally {
    unauth.dispose()
  }
})

test('pluginsApi.invokeAction：intent=query 走 ?intent=query 传输参数（不进 input），缺省 URL/body 不变', async () => {
  await withFetchJson({}, async (stub) => {
    await pluginsApi.invokeAction('core:nodes', 'list', {}, undefined, { intent: 'query' })
    await pluginsApi.invokeAction('core:nodes', 'list', {}, 12)
    await pluginsApi.invokeAction('builtin:notes', 'read', { path: 'a.md' }, 12)
    assert.deepEqual(
      stub.calls.map((c) => ({ method: c.method, url: c.url, bodyText: c.bodyText })),
      [
        { method: 'POST', url: '/api/actions/core%3Anodes/list?intent=query', bodyText: JSON.stringify({ input: {} }) },
        { method: 'POST', url: '/api/actions/core%3Anodes/list', bodyText: JSON.stringify({ input: {}, conversationId: 12 }) },
        { method: 'POST', url: '/api/actions/builtin%3Anotes/read', bodyText: JSON.stringify({ input: { path: 'a.md' }, conversationId: 12 }) },
      ],
    )
  }, { fallback: [] })
})

test('pluginsApi.invokeAction：服务端 403 action_not_read_only 原样抛出（客户端不自证只读、不吞错）', async () => {
  await withFetchStub(async () => jsonOk({ error: { code: 'action_not_read_only', message: 'not read-only', details: { pluginId: 'p', actionId: 'w' } } }, 403), async () => {
    await assert.rejects(
      () => pluginsApi.invokeAction('p', 'w', {}, undefined, { intent: 'query' }),
      (err: unknown) => err instanceof ApiClientError && err.status === 403 && /not read-only/.test(err.message),
    )
  })
})
