import assert from 'node:assert/strict'
import { openNodeGateway } from './helpers/node-fixture.js'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import { mkdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { workspaceBinding } from '@helmx/protocol'
import { createNodeDaemon } from '@helmx/node'
import { testRegistryOf } from '@helmx/envfabric/testing'
import { MAX_ARTIFACT_BYTES, detectWorkspaceFileMime } from '../src/index.js'
import { createHubHandler } from '@helmx/hub-http'
import { cleanupDir, makeTempDir, waitFor } from './helpers.js'
import { openRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

describe('detectWorkspaceFileMime', () => {
  it('classifies markdown, structured, source/config, binary extensions, and 8 KiB UTF-8/NUL sniffing', () => {
    for (const name of ['README.md', 'guide.markdown', 'page.mdx']) {
      assert.deepEqual(detectWorkspaceFileMime(name), { mimeType: 'text/markdown', isText: true }, name)
    }
    for (const [name, mimeType] of [
      ['pkg.json', 'application/json'], ['pom.xml', 'application/xml'], ['icon.svg', 'image/svg+xml'],
      ['index.html', 'text/html'], ['about.htm', 'text/html'], ['app.css', 'text/css'],
      ['data.csv', 'text/csv'], ['cfg.yaml', 'text/yaml'], ['cfg.yml', 'text/yaml'],
      ['main.js', 'text/javascript'], ['mod.mjs', 'text/javascript'], ['lib.cjs', 'text/javascript'],
    ] as const) {
      assert.deepEqual(detectWorkspaceFileMime(name), { mimeType, isText: true }, name)
    }
    for (const name of [
      'a.ts', 'a.tsx', 'a.mts', 'a.cts', 'a.jsx', 'a.py', 'a.go', 'a.rs', 'a.java', 'a.kt', 'a.swift',
      'a.c', 'a.h', 'a.cpp', 'a.hpp', 'a.cc', 'a.cs', 'a.rb', 'a.php', 'a.lua', 'a.sh', 'a.bash',
      'a.zsh', 'a.fish', 'a.ps1', 'a.bat', 'a.cmd', 'a.sql', 'a.toml', 'a.ini', 'a.properties', 'a.cfg',
      'a.conf', '.env', '.env.local', 'a.jsonc', 'a.json5', 'a.scss', 'a.less', 'a.tsv', 'a.diff',
      'a.patch', 'a.txt', 'a.log', '.gitignore', '.editorconfig', 'Dockerfile', 'Makefile',
    ]) {
      assert.deepEqual(detectWorkspaceFileMime(name), { mimeType: 'text/plain', isText: true }, name)
    }
    for (const [name, mimeType] of [
      ['a.png', 'image/png'], ['a.jpg', 'image/jpeg'], ['a.jpeg', 'image/jpeg'], ['a.gif', 'image/gif'],
      ['a.webp', 'image/webp'], ['a.ico', 'image/x-icon'], ['a.avif', 'image/avif'], ['a.pdf', 'application/pdf'],
      ['a.zip', 'application/zip'], ['a.gz', 'application/gzip'], ['a.mp3', 'audio/mpeg'], ['a.wav', 'audio/wav'],
      ['a.ogg', 'audio/ogg'], ['a.mp4', 'video/mp4'], ['a.webm', 'video/webm'],
    ] as const) {
      assert.deepEqual(detectWorkspaceFileMime(name), { mimeType, isText: false }, name)
    }

    assert.deepEqual(detectWorkspaceFileMime('unknownfile'), { mimeType: 'application/octet-stream', isText: false })
    assert.deepEqual(detectWorkspaceFileMime('emptyfile', new Uint8Array(0)), { mimeType: 'text/plain', isText: true })
    assert.deepEqual(detectWorkspaceFileMime('notes', new TextEncoder().encode('hello 世界\n')), { mimeType: 'text/plain', isText: true })
    assert.deepEqual(detectWorkspaceFileMime('nul.unknown', new Uint8Array([0x61, 0x00, 0x62])), { mimeType: 'application/octet-stream', isText: false })
    assert.deepEqual(detectWorkspaceFileMime('badutf8.unknown', new Uint8Array([0xff, 0xfe, 0x80])), { mimeType: 'application/octet-stream', isText: false })

    // Split 3-byte UTF-8 ('中' = E4 B8 AD) across 8192 boundary vs invalid bytes right before 8192
    const splitBuf = new Uint8Array(8200).fill(0x61)
    splitBuf.set([0xe4, 0xb8, 0xad], 8190)
    assert.deepEqual(detectWorkspaceFileMime('split-utf8', splitBuf), { mimeType: 'text/plain', isText: true })

    const badBoundary = new Uint8Array(8200).fill(0x61)
    badBoundary.set([0xff, 0x80], 8190)
    assert.deepEqual(detectWorkspaceFileMime('bad-boundary', badBoundary), { mimeType: 'application/octet-stream', isText: false })
  })
})

describe('workspace file reader & HTTP GET /api/conversations/:id/files/content', () => {
  let root: string
  let workspaceDir: string
  let outsideDir: string
  let kernel: TestRuntime
  let handler: (req: Request) => Promise<Response>
  let token: string
  let convId: number

  beforeAll(async () => {
    root = await makeTempDir('helmx-ws-files-')
    const dataDir = join(root, 'data')
    workspaceDir = join(root, 'workspace')
    outsideDir = join(root, 'outside')
    await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(join(workspaceDir, 'sub', 'nested'), { recursive: true }), mkdir(outsideDir, { recursive: true })])

    kernel = await openRuntime(dataDir, { cwd: workspaceDir, autoResume: false })
    await kernel.start()
    handler = createHubHandler(kernel)
    const setupRes = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-password-123' }),
    }))
    assert.equal(setupRes.status, 200)
    token = ((await setupRes.json()) as { token: string }).token
    convId = (await kernel.conversations.createConversation({ title: 'ws-files', cwd: workspaceDir })).id
  })

  afterAll(async () => {
    await kernel.close()
    await cleanupDir(root)
  })

  const reqFile = (id: number, query: string, extraHeaders: Record<string, string> = {}) =>
    handler(new Request(`http://127.0.0.1:3202/api/conversations/${id}/files/content${query}`, {
      headers: { authorization: `Bearer ${token}`, ...extraHeaders },
    }))

  const watch = async (path: string, id = convId, headers: Record<string, string> = {}) => {
    const response = await handler(new Request(`http://127.0.0.1:3202/api/conversations/${id}/files/watch?path=${encodeURIComponent(path)}`, {
      headers: { authorization: `Bearer ${token}`, ...headers },
    }))
    assert.match(response.headers.get('content-type') ?? '', /ndjson/)
    return response.body!.pipeThrough(new TextDecoderStream()).getReader()
  }

  it('invalidates an idle stream on workspace move and conversation deletion', async () => {
    await writeFile(join(workspaceDir, 'lifecycle.txt'), 'before')
    for (const action of ['move', 'delete']) {
      const conv = await kernel.conversations.createConversation({ title: `watch ${action}`, cwd: workspaceDir })
      const stream = await watch('lifecycle.txt', conv.id)
      try {
        assert.match((await stream.read()).value!, /"ready"/)
        if (action === 'move') await kernel.conversations.updateConversation(conv.id, { cwd: outsideDir })
        else await kernel.conversations.deleteConversation(conv.id)
        assert.match((await stream.read()).value!, /workspace_changed/)
        assert.ok((await stream.read()).done)
      } finally { await stream.cancel() }
    }
  })

  it('binds HTTP reads and watches before opening a same-named file in a different worktree', async () => {
    const conv = await kernel.conversations.createConversation({ cwd: workspaceDir })
    await writeFile(join(workspaceDir, 'bound.txt'), 'source')
    await writeFile(join(outsideDir, 'bound.txt'), 'other')
    const guard = `&expectedWorkspace=${encodeURIComponent(workspaceBinding(conv))}`
    const query = `?path=bound.txt${guard}`
    const first = await reqFile(conv.id, query)
    assert.equal(await first.text(), 'source')
    assert.equal(first.headers.get('x-helmx-file-revision'), createHash('sha256').update('source').digest('hex'))
    assert.equal((await reqFile(conv.id, query + guard)).status, 400)
    await kernel.conversations.updateConversation(conv.id, { cwd: outsideDir })
    const changed = await reqFile(conv.id, query)
    assert.equal(changed.status, 409)
    assert.match(await changed.text(), /workspace_changed/)
    const stream = await handler(new Request(`http://127.0.0.1:3202/api/conversations/${conv.id}/files/watch${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    assert.match(await stream.text(), /workspace_changed/)
  })

  it('rechecks a safe link replaced during registration before publishing ready, and stops the late handle', async (t) => {
    if (process.platform === 'win32') return t.skip('Creating symlinks requires Windows developer privileges')
    const link = join(workspaceDir, 'alias.txt')
    const target = join(workspaceDir, 'allowed.txt')
    const outside = join(outsideDir, 'blocked.txt')
    await writeFile(target, 'before')
    await writeFile(outside, 'private')
    await symlink(target, link)
    const stop = vi.fn(async () => {})
    const env = kernel.envFabric.envFor('local', workspaceDir)
    const open = vi.spyOn(kernel.envFabric, 'envFor').mockReturnValue(env)
    const registration = vi.spyOn(env, 'watch').mockImplementation(async (targets) => {
      assert.ok(targets.some((item) => item.path === target))
      await symlink(outside, `${link}.new`)
      await rename(`${link}.new`, link)
      return { ok: true, value: { mode: 'native', stop } }
    })
    try {
      const reader = await watch('alias.txt')
      const first = (await reader.read()).value!
      assert.match(first, /path_outside_workspace/)
      assert.doesNotMatch(first, /"ready"/)
      assert.ok((await reader.read()).done)
      assert.equal(stop.mock.calls.length, 1)
    } finally {
      registration.mockRestore()
      open.mockRestore()
    }
  })

  it('streams file invalidations, rejects a symlink escape and closes on cancellation', async () => {
    const file = join(workspaceDir, 'watched.txt')
    await writeFile(file, 'before')
    await writeFile(join(outsideDir, 'hidden.txt'), 'private')
    const denied = await watch(join(outsideDir, 'hidden.txt'))
    assert.match((await denied.read()).value!, /path_outside_workspace/)
    assert.ok((await denied.read()).done)
    const reader = await watch('watched.txt')
    try {
      assert.match((await reader.read()).value!, /"ready"/)
      await writeFile(file, 'after')
      assert.match((await reader.read()).value!, /"change"/)
      if (process.platform !== 'win32') {
        const outside = join(outsideDir, 'replacement.txt')
        await writeFile(outside, 'private')
        await symlink(outside, `${file}.link`)
        await rename(`${file}.link`, file)
        assert.match((await reader.read()).value!, /path_outside_workspace/)
        assert.ok((await reader.read()).done)
      }
    } finally { await reader.cancel() }
  })

  it('reads local files/subdirs/safe-traversal/safe-symlinks, rejects escapes (403), and validates query/dir/missing/>15MiB', async () => {
    await writeFile(join(workspaceDir, 'readme.md'), '# Title\nHello 世界\n', 'utf8')
    await writeFile(join(workspaceDir, 'sub', 'nested', 'code.ts'), 'export const x = 1\n', 'utf8')
    await symlink(join(workspaceDir, 'sub', 'nested', 'code.ts'), join(workspaceDir, 'safe-link.ts'))

    const mdRes = await reqFile(convId, '?path=readme.md')
    assert.equal(mdRes.status, 200)
    assert.equal(mdRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(mdRes.headers.get('cache-control'), 'private, no-store')
    assert.equal(mdRes.headers.get('x-content-type-options'), 'nosniff')
    assert.match(mdRes.headers.get('content-disposition') ?? '', /^attachment; filename="readme\.md"/)
    assert.equal(mdRes.headers.get('content-security-policy'), null)
    const mdText = await mdRes.text()
    assert.equal(mdText, '# Title\nHello 世界\n')
    assert.equal(mdRes.headers.get('content-length'), String(Buffer.byteLength(mdText, 'utf8')))

    const travRes = await reqFile(convId, `?path=${encodeURIComponent('sub/nested/../nested/code.ts')}`)
    assert.equal(travRes.status, 200)
    assert.equal(travRes.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.equal(await travRes.text(), 'export const x = 1\n')
    assert.equal(await (await reqFile(convId, '?path=safe-link.ts')).text(), 'export const x = 1\n')

    const expected = await realpath(join(workspaceDir, 'sub', 'nested', 'code.ts'))
    assert.equal((await reqFile(convId, `?path=safe-link.ts&expectedResolvedPath=${encodeURIComponent(expected)}`)).status, 200)
    const other = await reqFile(convId, `?path=safe-link.ts&expectedResolvedPath=${encodeURIComponent(join(workspaceDir, 'safe-link.ts'))}`)
    assert.equal(other.status, 409)
    assert.equal(((await other.json()) as { error: { code: string } }).error.code, 'file_changed')
    assert.equal((await reqFile(convId, '?path=safe-link.ts&expectedResolvedPath=relative')).status, 400)
    assert.equal((await reqFile(convId, '?path=safe-link.ts&expectedResolvedPath=/a&expectedResolvedPath=/b')).status, 400)

    // Escaping paths & symlinks -> 403 path_outside_workspace
    const outsideSecret = join(outsideDir, 'secret.txt')
    await writeFile(outsideSecret, 'top-secret-outside', 'utf8')
    await symlink(outsideSecret, join(workspaceDir, 'escape-link.txt'))
    await symlink(outsideDir, join(workspaceDir, 'escape-dir'))
    for (const badPath of ['../outside/secret.txt', 'sub/../../outside/secret.txt', '../definitely-does-not-exist.txt', outsideSecret, 'escape-link.txt', 'escape-dir/secret.txt']) {
      const res = await reqFile(convId, `?path=${encodeURIComponent(badPath)}`)
      assert.equal(res.status, 403, badPath)
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'path_outside_workspace')
    }

    // Query/dir/missing/oversized validation matrix
    await writeFile(join(workspaceDir, 'too-big.bin'), new Uint8Array(MAX_ARTIFACT_BYTES + 1))
    for (const [id, query, status, code] of [
      [convId, '', 400, 'validation_error'],
      [convId, '?path=%20%20', 400, 'validation_error'],
      [convId, '?path=.', 400, 'invalid_path'],
      [convId, `?path=${encodeURIComponent('a\0b')}`, 400, 'invalid_path'],
      [convId, `?path=${'a'.repeat(1025)}`, 400, 'invalid_path'],
      [convId, '?path=sub', 400, 'not_a_regular_file'],
      [convId, '?path=missing.txt', 404, 'file_not_found'],
      [999999, '?path=readme.md', 404, 'not_found'],
      [convId, '?path=too-big.bin', 413, 'file_too_large'],
    ] as const) {
      const res = await reqFile(id, query)
      assert.equal(res.status, status, query)
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, code, query)
    }
  })

  it('redacts SecretStash secrets from text files, preserves binary PNG bytes, and applies inline sandbox CSP', async () => {
    const secretVal = 'sk-workspace-secret-token-xyz-987654'
    kernel.stash.addRedaction(secretVal)
    await writeFile(join(workspaceDir, '.env'), `WS_TEST_SECRET=${secretVal}\nPUBLIC=ok\n`, 'utf8')
    await writeFile(join(workspaceDir, 'secret.ts'), `const key = "${secretVal}"\n`, 'utf8')
    await writeFile(join(workspaceDir, 'PLAIN_NOTES'), `note secret: ${secretVal}\n`, 'utf8')
    for (const file of ['.env', 'secret.ts', 'PLAIN_NOTES']) {
      const res = await reqFile(convId, `?path=${encodeURIComponent(file)}`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8')
      const body = await res.text()
      assert.ok(!body.includes(secretVal) && body.includes('[REDACTED]'))
    }

    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80])
    await writeFile(join(workspaceDir, 'logo.png'), pngBytes)
    const pngRes = await reqFile(convId, '?path=logo.png')
    assert.equal(pngRes.status, 200)
    assert.equal(pngRes.headers.get('content-type'), 'image/png')
    assert.equal(pngRes.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual([...new Uint8Array(await pngRes.arrayBuffer())], [...pngBytes])

    await writeFile(join(workspaceDir, 'page.html'), '<h1>Hello</h1><script>alert(1)</script>', 'utf8')
    await writeFile(join(workspaceDir, 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    for (const [file, ct] of [['page.html', 'text/html; charset=utf-8'], ['chart.svg', 'image/svg+xml; charset=utf-8']] as const) {
      const res = await reqFile(convId, `?path=${file}&inline=1`)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), ct)
      assert.match(res.headers.get('content-disposition') ?? '', new RegExp(`^inline; filename="${file.replace('.', '\\.')}"`))
      assert.match(res.headers.get('content-security-policy') ?? '', /^sandbox; default-src 'none'/)
    }
    const attach = await reqFile(convId, '?path=page.html')
    assert.match(attach.headers.get('content-disposition') ?? '', /^attachment; filename="page\.html"/)
    assert.equal(attach.headers.get('content-security-policy'), null)
  })

  it('supports X-Helmx-File-Scope: node (outside-cwd, non-ASCII, tilde, CORS, restrictToCwd, /proc) and remote EnvFabric reads', async () => {
    const nonAsciiDir = join(root, '节点外目录')
    const outsideFile = join(nonAsciiDir, '配置.toml')
    await mkdir(nonAsciiDir, { recursive: true })
    await writeFile(outsideFile, 'mode = "node"\n', 'utf8')

    assert.equal((await reqFile(convId, `?path=${encodeURIComponent(outsideFile)}`)).status, 403)
    assert.equal((await reqFile(convId, `?path=${encodeURIComponent(outsideFile)}`, { 'x-helmx-file-scope': 'everything' })).status, 400)

    const preflight = await handler(new Request(`http://127.0.0.1:3202/api/conversations/${convId}/files/content?path=a.txt`, {
      method: 'OPTIONS', headers: { origin: 'http://localhost:3201' },
    }))
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-helmx-file-scope/i)

    const nodeRes = await reqFile(convId, `?path=${encodeURIComponent(outsideFile)}&inline=1`, { origin: 'http://localhost:3201', 'x-helmx-file-scope': 'node' })
    assert.equal(nodeRes.status, 200)
    assert.equal(await nodeRes.text(), 'mode = "node"\n')
    assert.equal(nodeRes.headers.get('x-helmx-inside-cwd'), '0')
    assert.equal(nodeRes.headers.get('x-helmx-workspace-path'), null)
    assert.equal(decodeURIComponent(nodeRes.headers.get('x-helmx-resolved-path') ?? ''), await realpath(outsideFile))
    assert.match(nodeRes.headers.get('access-control-expose-headers') ?? '', /x-helmx-resolved-path/i)

    const insideAbs = join(workspaceDir, 'inside-node-check.md')
    await writeFile(insideAbs, '# inside\n', 'utf8')
    const insideRes = await reqFile(convId, `?path=${encodeURIComponent(insideAbs)}&inline=1`, { 'x-helmx-file-scope': 'node' })
    assert.equal(insideRes.headers.get('x-helmx-inside-cwd'), '1')
    assert.equal(decodeURIComponent(insideRes.headers.get('x-helmx-workspace-path') ?? ''), 'inside-node-check.md')

    const tildeRes = await reqFile(convId, '?path=~', { 'x-helmx-file-scope': 'node' })
    assert.equal(tildeRes.status, 400)
    assert.equal(((await tildeRes.json()) as { error: { code: string } }).error.code, 'not_a_regular_file')

    // Process token restricted by profile.restrictToCwd=true; human token still allowed
    await kernel.profiles.save({ id: 'strict-reader', name: 'Strict Reader', restrictToCwd: true })
    const strictConv = await kernel.conversations.createConversation({ title: 'strict-conv', profileId: 'strict-reader', cwd: workspaceDir })
    const procTok = kernel.processTokens.createProcessToken()
    try {
      const authorization = `Bearer ${procTok.tokenForScope({ nodeId: 'local', conversationId: strictConv.id })}`
      const restricted = await watch(outsideFile, strictConv.id, { authorization, 'x-helmx-file-scope': 'node' })
      assert.match((await restricted.read()).value!, /path_outside_workspace/)
      assert.ok((await restricted.read()).done)
      const rProc = await reqFile(strictConv.id, `?path=${encodeURIComponent(outsideFile)}`, { authorization, 'x-helmx-file-scope': 'node' })
      assert.equal(rProc.status, 403)
      assert.equal(((await rProc.json()) as { error: { code: string } }).error.code, 'path_outside_workspace')
    } finally {
      procTok.dispose()
    }
    assert.equal((await reqFile(strictConv.id, `?path=${encodeURIComponent(outsideFile)}`, { 'x-helmx-file-scope': 'node' })).status, 200)

    if (process.platform === 'linux') {
      const procSelf = await reqFile(convId, `?path=${encodeURIComponent('/proc/self/environ')}`, { 'x-helmx-file-scope': 'node' })
      assert.equal(procSelf.status, 403)
      assert.equal(((await procSelf.json()) as { error: { code: string } }).error.code, 'permission_denied')
    }

    // Remote node workspace files over EnvFabric & offline 409
    const remoteWs = join(root, 'remote-ws')
    const remoteData = join(root, 'remote-node-data')
    const remoteOutside = join(root, 'remote-outside.txt')
    await Promise.all([mkdir(remoteWs, { recursive: true }), mkdir(remoteData, { recursive: true })])
    await writeFile(join(remoteWs, 'remote.json'), '{"remote":true}\n', 'utf8')
    await writeFile(remoteOutside, 'remote-outside-secret', 'utf8')
    await symlink(remoteOutside, join(remoteWs, 'escape-remote.txt'))

    const gateway = await openNodeGateway(testRegistryOf(kernel.__fabric))
    const issued = await kernel.nodes.issueNodeToken('remote-ws-node')
    const daemon = await createNodeDaemon({
      hubUrl: gateway.baseUrl, identity: { nodeId: issued.nodeId, token: issued.token }, dataDir: remoteData,
      reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200, log: () => undefined,
    })
    try {
      assert.ok(await daemon.waitUntilRegistered())
      const remoteConv = await kernel.conversations.createConversation({ title: 'remote-ws-conv', nodeId: 'remote-ws-node', cwd: remoteWs })
      const okRes = await reqFile(remoteConv.id, '?path=remote.json')
      assert.equal(okRes.status, 200)
      assert.equal(okRes.headers.get('content-type'), 'application/json; charset=utf-8')
      assert.equal(await okRes.text(), '{"remote":true}\n')

      const remoteAlias = join(remoteWs, 'alias.json')
      await symlink(join(remoteWs, 'remote.json'), remoteAlias)
      const guarded = await reqFile(remoteConv.id, `?path=alias.json&expectedResolvedPath=${encodeURIComponent(remoteAlias)}`)
      assert.equal(guarded.status, 409)
      assert.equal(((await guarded.json()) as { error: { code: string } }).error.code, 'file_changed')
      for (const bad of ['../remote-outside.txt', 'escape-remote.txt']) {
        const res = await reqFile(remoteConv.id, `?path=${encodeURIComponent(bad)}`)
        assert.equal(res.status, 403)
        assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'path_outside_workspace')
      }

      const rOut = await reqFile(remoteConv.id, `?path=${encodeURIComponent(remoteOutside)}&inline=1`, { 'x-helmx-file-scope': 'node' })
      assert.equal(rOut.status, 200)
      assert.equal(await rOut.text(), 'remote-outside-secret')
      assert.equal(rOut.headers.get('x-helmx-inside-cwd'), '0')

      await daemon.close()
      await waitFor(() => !kernel.envFabric.isOnline('remote-ws-node'), 10_000)
      const offRes = await reqFile(remoteConv.id, '?path=remote.json')
      assert.equal(offRes.status, 409)
      assert.equal(((await offRes.json()) as { error: { code: string } }).error.code, 'node_offline')
    } finally {
      await daemon.close().catch(() => {})
      await gateway.close()
    }
  })
})
