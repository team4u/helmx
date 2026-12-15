/**
 * 插件治理 API 客户端契约与独立二进制 Bearer 通道 401 统一派发测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { jsonOk, listenUnauthorized, withFetchJson, withFetchStub } from './helpers/fetch-stub.js'

const { ApiClientError, artifactsApi, conversationsApi, pluginsApi } = await import('../src/lib/api.js')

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
