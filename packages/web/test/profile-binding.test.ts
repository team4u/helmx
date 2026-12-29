import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REQUEST_SCHEMAS, type Profile } from '@helmx/protocol'
import { ProfileService } from '@helmx/platform'
import { assertBodySchema, normalizeProfileBody } from '@helmx/kernel'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'
import { MemoryStore } from '../../plugins/src/memory/store.js'
import { createProfileFileHost } from '@helmx/platform/testing'

const parseProfileCreate = (body: unknown) => {
  assertBodySchema(REQUEST_SCHEMAS.profileCreate, body, 'profile body')
  return normalizeProfileBody(body as never)
}

async function withTempProfileDir(prefix: string, fn: (dir: string, svc: ProfileService) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  try { await fn(dir, new ProfileService(dir)) } finally { await rm(dir, { recursive: true, force: true }) }
}

async function detailOf(svc: ProfileService, id: string): Promise<Profile> {
  const profile = await svc.get(id)
  assert.ok(profile, `profile ${id} exists`)
  return { ...profile, system: await svc.getSystem(id) }
}

test('Profile persistence rejects unknown fields (runtime & memory) at HTTP and storage boundaries', async () => {
  await withTempProfileDir('helmx-profile-invalid-', async (dir, svc) => {
    const invalid = { id: 'old-target', runtime: { kind: 'herdr', agent: 'pi', machine: 'remote-box' } } as unknown as Profile
    await assert.rejects(svc.save(invalid), /unknown field.*runtime/)
    const profileDir = join(dir, 'profiles', 'old-target')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'profile.json'), JSON.stringify(invalid))
    await assert.rejects(svc.get('old-target'), /unknown field.*runtime/)

    assert.throws(() => parseProfileCreate({ id: 'writer', name: '写手', memory: '# MEMORY' }), /memory/)
    await assert.rejects(() => svc.save({ id: 'writer', name: '写手', tags: [], memory: '# MEMORY' } as never), /unknown field.*memory/)
  })
})

test('Profile rename preserves the managing plugin and guardrails without touching MEMORY.md', async () => {
  await withTempProfileDir('helmx-profile-binding-', async (dir, svc) => {
    const memoryStore = new MemoryStore(createProfileFileHost(dir, svc))
    const initial = await svc.save({
      id: 'coder', name: '代码工人', managedByPlugin: 'community:reporter',
      model: 'zhipu/glm-4.6', restrictToCwd: true, tags: ['worker'], system: '# SYSTEM\n基础提示词',
    })
    assert.equal(initial.id, 'coder')
    await memoryStore.updateMemory('coder', '# MEMORY\n旧记忆', 'replace')

    const detail = await detailOf(svc, 'coder')
    await memoryStore.updateMemory('coder', '新事实：用户偏好极简界面', 'append')

    const payload = buildProfileSavePayload({
      id: detail.id, name: '重构工人', model: detail.model, thinkingLevel: detail.thinkingLevel,
      restrictToCwd: detail.restrictToCwd,
      skills: detail.skills, starters: detail.starters, source: detail, isNew: false, includeSystem: false,
    })
    assert.deepEqual(
      [payload.name, payload.managedByPlugin, payload.model, payload.restrictToCwd, payload.tags, 'system' in payload, 'memory' in payload],
      ['重构工人', 'community:reporter', 'zhipu/glm-4.6', true, ['worker'], false, false],
    )

    await svc.save(parseProfileCreate({ ...payload, id: 'coder' }))
    const after = await detailOf(svc, 'coder')
    assert.deepEqual(
      [after.name, after.managedByPlugin, after.model, after.restrictToCwd, after.tags, after.system],
      ['重构工人', 'community:reporter', 'zhipu/glm-4.6', true, ['worker'], '# SYSTEM\n基础提示词'],
    )
    assert.equal(await memoryStore.getMemory('coder'), '# MEMORY\n旧记忆\n新事实：用户偏好极简界面')
  })
})
