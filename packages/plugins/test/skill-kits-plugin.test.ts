/**
 * `builtin:skill-kits` plugin definition contract: the three implementation actions are `internal`, reuse the
 * protocol `skills.kits_*` operation schemas as the single source of truth, and never advertise themselves in the
 * managed SOP (which documents the public `core:skills.kits_*` identities instead).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SKILL_CORE_OPERATIONS,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
  type CoreOperationSpec,
} from '@helmx/protocol'
import { hostBackendStub } from '@helmx/kernel/testing'
import { createSkillKitsPlugin } from '../src/skill-kits.js'
import { openPluginHostHarness } from './helpers/plugin-test-env.js'

test('builtin:skill-kits registers three internal implementation actions bound to the protocol skills.kits_* schemas', async t => {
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
  const ops = (SKILL_CORE_OPERATIONS as readonly CoreOperationSpec[]).filter((op) => op.delegate?.pluginId === SKILL_KITS_PLUGIN_ID)
  assert.equal(ops.length, 3)
  assert.deepEqual(actions.map((a) => a.id).sort(), ['export', 'record', 'status'])
  for (const op of ops) {
    const action = actions.find((a) => a.id === op.delegate?.actionId)
    assert.ok(action, `implementation action ${op.delegate?.actionId} must exist`)
    assert.equal(action.visibility, 'internal', `${action.id} is an implementation detail, never a public catalog entry`)
    assert.equal(action.cli, undefined, `${action.id} derives no CLI command (the static helmx skills kits* table owns the paths)`)
    assert.deepEqual(action.inputSchema, JSON.parse(JSON.stringify(op.inputSchema)))
    assert.deepEqual(action.outputSchema, JSON.parse(JSON.stringify(op.outputSchema)))
    assert.equal(action.idempotent, op.action !== false && op.action.idempotent === true ? true : undefined)
  }

  const skillMd = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/skill-kits/skill/SKILL.md'), 'utf8')
  assert.ok(skillMd.includes(`managedByPlugin: ${SKILL_KITS_PLUGIN_ID}`))
  for (const marker of [
    'core:skills.kits_status',
    'core:skills.kits_record',
    'core:skills.kits_export',
    'npx skills update',
    'ask_user',
    'bundle',
    'source',
    'reference',
    'helmx skills export-kit',
    'helmx plugins update <id> --source <sourceOrResolvedPath>',
  ]) {
    assert.ok(skillMd.includes(marker), `skill-kits SKILL.md must document "${marker}"`)
  }
  assert.equal(/builtin:skill-kits\./.test(skillMd), false, 'SOP must not reference the internal implementation action ids')
})
