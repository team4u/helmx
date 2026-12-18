import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Profile } from '@helmx/protocol'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'

const baseProfile = (overrides: Partial<Profile> = {}): Profile => ({
  id: 'coder', name: '代码工人', model: 'zhipu/glm-4.6', nodeId: 'gpu-node', cwd: '/srv/work', tags: ['worker'], system: '# SYSTEM\n基础提示词', ...overrides,
})
const payloadFromProfile = (p: Profile, overrides: Partial<Parameters<typeof buildProfileSavePayload>[0]> = {}) =>
  buildProfileSavePayload({ id: p.id, name: p.name, model: p.model, thinkingLevel: p.thinkingLevel, nodeId: p.nodeId, cwd: p.cwd, restrictToCwd: p.restrictToCwd, system: p.system, skills: p.skills, source: p, isNew: false, ...overrides })

test('buildProfileSavePayload: full PUT replacement, system opt-in, no memory/UI leaks, and blank clearing semantics', () => {
  const renamed = payloadFromProfile(baseProfile(), { name: '重构工人' })
  assert.ok(renamed.name === '重构工人' && renamed.model === 'zhipu/glm-4.6' && renamed.nodeId === 'gpu-node' && renamed.cwd === '/srv/work' && !('system' in renamed))
  assert.deepEqual(renamed.tags, ['worker'])

  assert.deepEqual(payloadFromProfile(baseProfile()), { id: 'coder', name: '代码工人', model: 'zhipu/glm-4.6', nodeId: 'gpu-node', cwd: '/srv/work', tags: ['worker'] })

  const bare = payloadFromProfile({ id: 'bare', tags: undefined })
  assert.deepEqual(bare, { id: 'bare', tags: [] })
  for (const k of ['nodeId', 'cwd', 'system', 'memory']) assert.equal(k in bare, false)

  const enriched = baseProfile({ description: 'ui desc', defaultModel: 'zhipu/glm-4.6', isSystem: false })
  const pEnriched = payloadFromProfile(enriched)
  for (const k of ['memory', 'description', 'defaultModel', 'isSystem', 'system']) assert.equal(k in pEnriched, false)
  const pWithSys = payloadFromProfile(enriched, { system: '# SYSTEM\n新提示词', includeSystem: true })
  assert.ok(pWithSys.system === '# SYSTEM\n新提示词' && !('memory' in pWithSys))

  const created = payloadFromProfile({ ...baseProfile(), id: 'reviewer', system: '# 新提示词' }, { isNew: true, source: null })
  assert.ok(created.id === 'reviewer' && created.name === '代码工人' && created.model === 'zhipu/glm-4.6' && created.nodeId === 'gpu-node' && created.cwd === '/srv/work' && !('tags' in created) && created.system === '# 新提示词' && !('memory' in created))

  const moved = payloadFromProfile(baseProfile(), { nodeId: 'gpu-node-2', cwd: '/srv/work2' })
  assert.ok(moved.nodeId === 'gpu-node-2' && moved.cwd === '/srv/work2' && moved.model === 'zhipu/glm-4.6')
  const clearedNode = payloadFromProfile(baseProfile(), { nodeId: '  ', cwd: '' })
  assert.ok(!('nodeId' in clearedNode) && !('cwd' in clearedNode) && clearedNode.name === '代码工人')

  assert.deepEqual(payloadFromProfile(baseProfile(), { tags: ['worker', 'coder'] }).tags, ['worker', 'coder'])
  const clearedTags = payloadFromProfile(baseProfile(), { tags: [] })
  assert.deepEqual(clearedTags.tags, [])
  assert.equal(clearedTags.name, '代码工人')

  assert.equal('model' in payloadFromProfile(baseProfile(), { model: '  ' }), false)
  assert.equal(payloadFromProfile(baseProfile(), { model: 'zhipu/glm-5' }).model, 'zhipu/glm-5')
})
