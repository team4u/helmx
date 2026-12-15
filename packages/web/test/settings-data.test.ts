import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginConfigFieldSchema, Profile } from '@helmx/protocol'
import { buildPluginConfigPayload, configFieldInitialValue, parseStringArrayInput, secretConfigured } from '../src/modals/plugin-config-form-model.js'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'

const SECRET_SCHEMA: Record<string, PluginConfigFieldSchema> = {
  apiKey: { type: 'string', secret: true, required: true, label: 'API Key' },
  baseUrl: { type: 'string', default: 'https://api.example.com' },
  retries: { type: 'number', default: 3 },
  verbose: { type: 'boolean', default: false },
}

test('plugin config form: secrets never echo or submit masks/blanks; non-secret, string[], enum, and number fields normalize cleanly', () => {
  for (const [schema, raw] of [
    [SECRET_SCHEMA.apiKey!, '******'], [SECRET_SCHEMA.apiKey!, ''],
    [{ type: 'string', secret: true } as PluginConfigFieldSchema, '真实密钥也不会回显'],
    [{ type: 'string', secret: true, default: 'secret-default' } as PluginConfigFieldSchema, undefined],
  ] as const) assert.equal(configFieldInitialValue(schema, raw), '')

  for (const [schema, raw, exp] of [
    [SECRET_SCHEMA.baseUrl!, 'https://override.example.com', 'https://override.example.com'],
    [SECRET_SCHEMA.baseUrl!, undefined, 'https://api.example.com'],
    [SECRET_SCHEMA.retries!, 7, 7], [SECRET_SCHEMA.retries!, undefined, 3],
    [SECRET_SCHEMA.verbose!, true, true], [{ type: 'boolean' }, undefined, false],
    [{ type: 'number' }, undefined, 0], [{ type: 'string' }, undefined, ''],
  ] as const) assert.equal(configFieldInitialValue(schema as PluginConfigFieldSchema, raw), exp)

  const omitted = buildPluginConfigPayload(SECRET_SCHEMA, { apiKey: '', baseUrl: 'https://override.example.com', retries: 3, verbose: true })
  assert.ok(!('apiKey' in omitted))
  assert.deepEqual(omitted, { baseUrl: 'https://override.example.com', retries: 3, verbose: true })
  assert.equal(buildPluginConfigPayload(SECRET_SCHEMA, { apiKey: 'sk-new-value', baseUrl: 'https://api.example.com', retries: 3, verbose: false }).apiKey, 'sk-new-value')
  assert.equal('apiKey' in buildPluginConfigPayload(SECRET_SCHEMA, { apiKey: '   ', baseUrl: 'https://api.example.com', retries: 3, verbose: false }), false)
  assert.equal('apiKey' in buildPluginConfigPayload(SECRET_SCHEMA, { apiKey: '******', baseUrl: 'x', retries: 1, verbose: false }), false)

  assert.ok(secretConfigured('******') && !secretConfigured('') && !secretConfigured(undefined) && !secretConfigured(123))

  const defaultTags = ['alpha', 'beta']
  const arrSchema: Record<string, PluginConfigFieldSchema> = {
    tags: { type: 'string[]', default: defaultTags },
    scopes: { type: 'string[]', enum: ['read', 'write', 'admin'], default: ['read'] },
    mode: { type: 'string', enum: ['fast', 'safe'], default: 'safe' },
  }
  const rawServer = ['one', 'two']
  const fromServer = configFieldInitialValue(arrSchema.tags!, rawServer)
  assert.deepEqual(fromServer, ['one', 'two']); assert.notEqual(fromServer, rawServer)
  const fromDefault = configFieldInitialValue(arrSchema.tags!, undefined)
  assert.deepEqual(fromDefault, ['alpha', 'beta']); assert.notEqual(fromDefault, defaultTags)
  assert.deepEqual(configFieldInitialValue({ type: 'string[]' }, undefined), [])
  assert.deepEqual(parseStringArrayInput(' alpha \n\n beta \r\n '), ['alpha', 'beta'])
  assert.deepEqual(parseStringArrayInput('   \n  '), [])

  const scopesDraft = ['read', 'write']
  const arrPayload = buildPluginConfigPayload(arrSchema, { tags: ['  x  ', '', '  ', 'y'], scopes: scopesDraft, mode: 'fast' })
  assert.deepEqual(arrPayload, { tags: ['x', 'y'], scopes: ['read', 'write'], mode: 'fast' })
  scopesDraft.push('admin')
  assert.deepEqual(arrPayload.scopes, ['read', 'write'])

  const numPayload = buildPluginConfigPayload({ pollSeconds: { type: 'number' }, retries: { type: 'number', default: 3 } }, { pollSeconds: '', retries: '5' as never })
  assert.ok(!('pollSeconds' in numPayload) && numPayload.retries === 5)
})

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
