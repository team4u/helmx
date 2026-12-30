import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostBackendStub } from '@helmx/kernel/testing'
import { createSkillKitsPlugin, SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID } from '../src/skill-kits.js'
import { openPluginHostHarness } from './helpers/plugin-test-env.js'

test('builtin:skill-kits registers public actions with validated inputs and a managed SOP', async t => {
  const definition = createSkillKitsPlugin()
  assert.equal(definition.id, SKILL_KITS_PLUGIN_ID)
  const ensured: string[] = []
  let serviceStart = false
  const { host } = await openPluginHostHarness(t, {
    deferServices: true,
    backend: { skills: { ...hostBackendStub().skills, async ensureSkill(asset) { ensured.push(asset.id) } } },
    plugins: [{ ...definition, definePlugin: ctx => definition.definePlugin({
      ...ctx,
      service(spec) {
        serviceStart = typeof spec.start === 'function'
        ctx.service(spec)
      },
    }) }],
  })
  assert.ok(serviceStart, 'plugin declares the SOP bootstrap service')
  assert.deepEqual(ensured, [])
  await host.start()
  assert.deepEqual(ensured, [SKILL_KITS_SKILL_ID])
  const actions = host.listActions()
  assert.deepEqual(actions.map(a => a.id).sort(), ['export', 'record', 'status'])
  for (const action of actions) {
    assert.equal(action.pluginId, SKILL_KITS_PLUGIN_ID)
    assert.equal(action.visibility, 'public')
    assert.equal(action.exposeToPrompt, false)
    const input = action.id === 'export' ? { skillId: 'demo' } : action.id === 'record' ? { id: 'demo' } : {}
    const { target, ...flags } = host.prepareAction(action.pluginId, action.id, input, {})
    assert.ok(target)
    assert.deepEqual(flags, {
      idempotent: action.id !== 'record', readOnly: action.id === 'status',
    })
  }
  for (const [id, input] of [
    ['status', { conversationId: 0 }], ['status', { nodeId: '' }], ['status', { extra: true }],
    ['status', { nodeId: 'local', conversationId: 1 }], ['record', { id: 'demo', cwd: '/work', remove: true }],
    ['record', {}], ['record', { id: '../bad' }], ['record', { id: 'demo', profiles: [42] }],
    ...['bundle', 'source'].map(mode => ['export', { skillId: 'demo', plugins: [{ id: 'item', mode, source: 'npm:other' }] }] as const),
    ['export', {}], ['export', { skillId: 'demo', plugins: [{ id: 'x', mode: 'zip' }] }],
    ['export', { skillId: 'demo', allowSuspectedSecrets: 'true' }],
  ] as const) {
    assert.throws(() => host.prepareAction(SKILL_KITS_PLUGIN_ID, id, input, {}), { code: 'validation_error' })
  }

  const skillMd = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/skill-kits/skill/SKILL.md'), 'utf8')
  assert.ok(skillMd.includes(`managedByPlugin: ${SKILL_KITS_PLUGIN_ID}`))
  for (const marker of [
    'builtin:skill-kits.status',
    'builtin:skill-kits.record',
    'builtin:skill-kits.export',
    '--write-files',
    'npx skills update',
    'ask_user',
    'bundle',
    'source',
    'reference',
    'helmx skill-kits export',
    'helmx plugins update <id> --source <sourceOrResolvedPath>',
  ]) {
    assert.ok(skillMd.includes(marker), `skill-kits SKILL.md must document "${marker}"`)
  }
})
