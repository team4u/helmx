/**
 * `builtin:skill-kits` plugin definition contract: the three implementation actions are `internal`, reuse the
 * protocol `skills.kits_*` operation schemas as the single source of truth, and never advertise themselves in the
 * managed SOP (which documents the public `core:skills.kits_*` identities instead).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SKILL_CORE_OPERATIONS,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
  type CoreOperationSpec,
  type JsonSchema,
  type PluginActionSpec,
  type PluginDefinition,
} from '@helmx/protocol'
import { createSkillKitsPlugin } from '../src/skill-kits.js'

const TIMEOUT = { timeout: 60_000 } as const

interface RecordedAction {
  id: string
  visibility: string | undefined
  idempotent: boolean | undefined
  exposeToPrompt: boolean | undefined
  cli: unknown
  inputSchema: JsonSchema
  outputSchema: JsonSchema
}

test('builtin:skill-kits registers three internal implementation actions bound to the protocol skills.kits_* schemas', TIMEOUT, async () => {
  const definition: PluginDefinition = createSkillKitsPlugin()
  assert.equal(definition.id, SKILL_KITS_PLUGIN_ID)
  const actions: RecordedAction[] = []
  const ensured: string[] = []
  let started = false
  const ctx = new Proxy(
    {
      pluginId: definition.id,
      dataDir: '/data/plugins/skill-kits',
      getConfig: () => ({}),
      action: (spec: PluginActionSpec<unknown, unknown>) => {
        actions.push({
          id: spec.id,
          visibility: spec.visibility,
          idempotent: spec.idempotent,
          exposeToPrompt: spec.exposeToPrompt,
          cli: spec.cli,
          inputSchema: spec.inputSchema,
          outputSchema: spec.outputSchema,
        })
      },
      service: (spec: { start: () => Promise<void> }) => {
        serviceStart = spec.start
      },
      host: {
        kitSync: new Proxy({}, { get: () => () => { throw new Error('not used at definition time') } }),
        profiles: {},
        skills: {
          list: async () => [],
          readFile: async () => '',
          ensureSkill: async (asset: { id: string }) => {
            ensured.push(asset.id)
          },
        },
        listPlugins: () => [],
        redact: (text: string) => text,
        withFileLock: async (_path: string, fn: () => Promise<unknown>) => fn(),
        atomicWriteFile: async () => {},
      },
    } as unknown as Record<string, unknown>,
    {
      get(target, prop: string | symbol) {
        if (typeof prop === 'string' && prop in target) return target[prop]
        return () => {}
      },
    },
  )
  let serviceStart: (() => Promise<void>) | undefined
  await definition.definePlugin(ctx as never)
  assert.ok(serviceStart, 'plugin declares the SOP bootstrap service')
  await serviceStart()
  assert.deepEqual(ensured, [SKILL_KITS_SKILL_ID])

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
