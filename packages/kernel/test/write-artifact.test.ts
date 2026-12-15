import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
import { createWriteTool } from '../src/runtime/tools.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { makeMockToolApi as makeApi, makeTestToolDeps } from './helpers/tool-fixture.js'

describe('write tool artifact registration behavior', () => {
  let rootDir: string
  beforeAll(() => { rootDir = mkdtempSync(join(tmpdir(), 'helmx-write-artifact-test-')) })
  afterAll(() => { rmSync(rootDir, { recursive: true, force: true }) })

  it('local node: plain write skips artifact registration; artifact:true writes cwd and synchronously registers artifact', async () => {
    const dir = join(rootDir, 'local')
    const deps = await makeTestToolDeps(dir)
    const artifacts = deps.artifacts as ArtifactService
    const tool = createWriteTool(deps)

    // Plain write (artifact undefined)
    const plain = await tool.execute({ path: 'note.txt', content: 'hello world' }, makeApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(plain.isError, undefined)
    const noteAbs = join(dir, 'note.txt')
    const plainText = (plain.output as Array<{ text: string }>)[0]!.text
    assert.equal(plainText, `write_ok: ${noteAbs} (node local, 11 bytes)`)
    assert.doesNotMatch(plainText, /\[Artifact\]/)
    const plainStruct = plain.structuredOutput as { path: string; nodeId: string; bytesWritten: number; artifactId?: string }
    assert.deepEqual(plainStruct, { path: noteAbs, nodeId: 'local', bytesWritten: 11 })
    assert.deepEqual(plain.details, plainStruct)
    assert.equal(readFileSync(noteAbs, 'utf8'), 'hello world')
    assert.equal((await artifacts.list(1)).length, 0)

    // artifact: true
    const art = await tool.execute({ path: 'reports/chart.svg', content: '<svg>circle</svg>', artifact: true }, makeApi(dir, 2), BACKGROUND_CONTEXT)
    assert.equal(art.isError, undefined)
    const chartAbs = join(dir, 'reports', 'chart.svg')
    const artStruct = art.structuredOutput as { path: string; nodeId: string; bytesWritten: number; artifactId?: string }
    assert.equal((art.output as Array<{ text: string }>)[0]!.text, `write_ok: ${chartAbs} (node local, 17 bytes)\n[Artifact] id=${artStruct.artifactId} name=chart.svg`)
    assert.ok(artStruct.path === chartAbs && artStruct.nodeId === 'local' && artStruct.bytesWritten === 17 && typeof artStruct.artifactId === 'string')
    assert.equal(readFileSync(chartAbs, 'utf8'), '<svg>circle</svg>')
    const metaList = await artifacts.list(2)
    assert.ok(metaList.length === 1 && metaList[0]!.id === artStruct.artifactId && metaList[0]!.name === 'chart.svg')
  })

  it('returns explicit error when writeUploaded is missing, and registers artifact for remote node writes', async () => {
    const d1 = join(rootDir, 'no-upload')
    const baseDeps = await makeTestToolDeps(d1)
    const noUploadRes = await createWriteTool({
      ...baseDeps,
      artifacts: { spill: async () => ({ text: '' }), get: async () => { throw new Error('unused') }, readContent: async () => '', readBuffer: async () => Buffer.alloc(0), writeUploaded: undefined },
    }).execute({ path: 'test.md', content: '# test', artifact: true }, makeApi(d1, 3), BACKGROUND_CONTEXT)
    assert.equal(noUploadRes.isError, true)
    assert.equal((noUploadRes.output as Array<{ text: string }>)[0]!.text, 'write_failed: artifact service does not support writeUploaded; cannot register conversation artifact')

    // Remote node artifact: true
    const d2 = join(rootDir, 'remote-art')
    await ensureDataDir(d2)
    const stash = new SecretStash()
    const artifacts = new ArtifactService(d2, new InMemoryArtifactRepository(), stash)
    const remoteFiles = new Map<string, string>()
    const stubEnv = {
      id: 'remote:stub-node',
      absolutePath: async (p: string) => ({ ok: true as const, value: p }),
      joinPath: async (parts: string[]) => ({ ok: true as const, value: parts.join('/') }),
      canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
      createDir: async () => ({ ok: true as const, value: undefined }),
      writeFile: async (p: string, content: string) => { remoteFiles.set(p, content); return { ok: true as const, value: undefined } },
    }
    const stubFabric = {
      envFor: () => stubEnv, envForTarget: () => { throw new Error('unused') }, isOnline: () => true,
      waitForOnline: () => Promise.resolve(true), getNodeHubUrl: () => 'http://10.0.0.5:3202',
      hubPlatform: () => process.platform, nodePlatformOf: () => undefined, evictConversation: () => undefined,
    } as unknown as ExecutionTargetPort
    const deps: HelmxToolDeps = { dataDir: d2, defaultCwd: '/remote/workspace', hubUrl: 'http://127.0.0.1:3202', redact: (t) => stash.redact(t), artifacts, envFabric: stubFabric, nodeIdOf: () => 'worker-node-1' }

    const res = await createWriteTool(deps).execute({ path: 'output/result.json', content: '{"status":"done"}', artifact: true }, makeApi('/remote/workspace', 5), BACKGROUND_CONTEXT)
    assert.equal(res.isError, undefined)
    const resultAbs = '/remote/workspace/output/result.json'
    const outText = (res.output as Array<{ text: string }>)[0]!.text
    assert.ok(outText.startsWith(`write_ok: ${resultAbs} (node worker-node-1, 17 bytes)`))
    assert.match(outText, /\[Artifact\] id=([A-Za-z0-9-]+) name=result\.json/)
    const structured = res.structuredOutput as { path: string; nodeId: string; artifactId?: string }
    assert.ok(structured.path === resultAbs && structured.nodeId === 'worker-node-1' && typeof structured.artifactId === 'string')
    assert.equal(remoteFiles.get(resultAbs), '{"status":"done"}')
    const metas = await artifacts.list(5)
    assert.ok(metas.length === 1 && metas[0]!.id === structured.artifactId && metas[0]!.name === 'result.json')
  })
})
