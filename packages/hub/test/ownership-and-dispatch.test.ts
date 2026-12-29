/**
 * 归属权实时投射、受管自举资产与既有用户自定义资产保护集成验证。
 */
import type { HelmxEventFrame, PluginDefinition } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { openHubTestEnv, type HubTestEnv } from './helpers/hub-test-env.js'

const ROOT_ID = 1 as const
const TEST_MANAGED_PLUGIN_ID = 'test:managed-assets'

function makeManagedAssetsPlugin(dataDir: string, onStarted?: (ids: { routerId: number; helperId: number }) => void): PluginDefinition {
  return {
    id: TEST_MANAGED_PLUGIN_ID, name: 'Test Managed Assets',
    definePlugin(ctx) {
      let releases: Array<() => void> = []
      ctx.service({
        id: 'managed-assets-bootstrap',
        async start() {
          const ensureProfile = async (id: string, name: string, skills: string[], system: string) => {
            const dir = await ctx.host.profiles.directory(id)
            if (!existsSync(join(dir, 'profile.json'))) {
              await ctx.host.profiles.save({ id, name, tags: [id], skills, managedByPlugin: TEST_MANAGED_PLUGIN_ID, system })
            } else if (!existsSync(join(dir, 'SYSTEM.md'))) {
              mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'SYSTEM.md'), system)
            }
          }
          await ensureProfile('managed-hub', 'Managed Hub', [], '# Managed Hub\n')
          await ensureProfile('managed-helper', 'Managed Helper', ['managed-playbooks'], '# Managed Helper\n')

          const skillDir = join(dataDir, 'skills', 'managed-playbooks')
          if (!existsSync(join(skillDir, 'SKILL.md'))) {
            await ctx.host.skills.ensureSkill({
              id: 'managed-playbooks',
              skillMd: `---\nname: managed-playbooks\ndescription: Managed playbooks\nmanagedByPlugin: ${TEST_MANAGED_PLUGIN_ID}\n---\n\n# Managed Playbooks\n`,
              references: { 'recovery.md': '# Recovery Reference\n' },
            })
          } else if (!existsSync(join(skillDir, 'references', 'recovery.md'))) {
            mkdirSync(join(skillDir, 'references'), { recursive: true })
            writeFileSync(join(skillDir, 'references', 'recovery.md'), '# Recovery Reference\n')
          }

          const router = await ctx.host.createConversation({ title: 'Managed Hub', profileId: 'managed-hub', ownedBy: 'helmx' })
          const helper = await ctx.host.createConversation({ title: 'Managed Helper', profileId: 'managed-helper', ownedBy: 'helmx' })
          assert.deepEqual([router.ownedBy, helper.ownedBy], ['helmx', 'helmx'])
          releases = [ctx.host.manageConversation(router.id), ctx.host.manageConversation(helper.id)]
          onStarted?.({ routerId: router.id, helperId: helper.id })
        },
        async stop() { for (const r of releases) r(); releases = [] },
      })
    },
  }
}

let env: HubTestEnv
beforeAll(async () => { env = await openHubTestEnv({ builtinFactories: [], prefix: 'helmx-ownership-' }) })
afterAll(async () => { await env?.close() })

test('ownedBy 实时投射与事件广播及插件受管 Profile/Skill 自举标记', async () => {
  const { kernel } = env
  assert.equal(kernel.conversations.getConversation(ROOT_ID).ownedBy, 'human')
  const human = await kernel.conversations.createConversation({ title: 'human conv', profileId: 'assistant' })
  assert.equal(human.ownedBy, 'human')

  const frames: HelmxEventFrame[] = []
  const off = kernel.events.subscribe((f) => frames.push(f))
  try {
    frames.length = 0
    kernel.ownership.markOwnership(human.id, 'human')
    assert.equal(frames.filter((f) => f.event.type === 'conversation.upsert').length, 0)

    for (const target of ['helmx', 'human'] as const) {
      frames.length = 0
      kernel.ownership.markOwnership(human.id, target)
      const upsert = frames.find((f) => f.event.type === 'conversation.upsert' && (f.event as { conversation?: { id?: number } }).conversation?.id === human.id)
      assert.deepEqual([(upsert?.event as { conversation?: { ownedBy?: string } })?.conversation?.ownedBy, kernel.conversations.getConversation(human.id).ownedBy], [target, target])
    }
  } finally { off() }

  let ids: { routerId: number; helperId: number } | undefined
  await kernel.plugins.register(makeManagedAssetsPlugin(env.dataDir, (v) => { ids = v }), { enabled: false })
  await kernel.plugins.enable(TEST_MANAGED_PLUGIN_ID)
  try {
    assert.ok(ids)
    const listed = new Map(kernel.conversations.listConversations().map((s) => [s.id, s.ownedBy]))
    assert.deepEqual([listed.get(ids.routerId), listed.get(ids.helperId), listed.get(ROOT_ID)], ['helmx', 'helmx', 'human'])
    const hubJson = JSON.parse(readFileSync(join(env.dataDir, 'profiles', 'managed-hub', 'profile.json'), 'utf8')) as { managedByPlugin?: string; skills?: string[] }
    const helperJson = JSON.parse(readFileSync(join(env.dataDir, 'profiles', 'managed-helper', 'profile.json'), 'utf8')) as { managedByPlugin?: string; skills?: string[] }
    assert.deepEqual([hubJson.managedByPlugin, hubJson.skills, helperJson.managedByPlugin, helperJson.skills], [TEST_MANAGED_PLUGIN_ID, [], TEST_MANAGED_PLUGIN_ID, ['managed-playbooks']])
    assert.equal((await kernel.profiles.list()).find((p) => p.id === 'assistant')?.managedByPlugin, 'core:profiles')
    assert.match(readFileSync(join(env.dataDir, 'skills', 'managed-playbooks', 'SKILL.md'), 'utf8'), new RegExp(`^managedByPlugin: ${TEST_MANAGED_PLUGIN_ID}$`, 'm'))
    assert.equal((await kernel.skills.list()).find((s) => s.id === 'managed-playbooks')?.managedByPlugin, TEST_MANAGED_PLUGIN_ID)
  } finally { await kernel.plugins.disable(TEST_MANAGED_PLUGIN_ID) }
})

test('既有自定义 Profile/Skill 逐字节保持且仅补齐缺失文件（partial-start 幂等，零迁移回填）', async () => {
  const custom = await openHubTestEnv({ builtinFactories: [], prefix: 'helmx-ownership-custom-' })
  try {
    const profileJsonRaw = `${JSON.stringify({ id: 'managed-hub', name: 'I custom hub', model: 'faux/faux-1' }, null, 2)}\n`
    const systemMdRaw = '# I custom hub hint\n'
    const memoryMdRaw = '# Memory\n\nuser memory\n'
    const skillMdRaw = '---\nname: managed-playbooks\ndescription: I self define manual\n---\n\n# I manual body text\n'

    mkdirSync(join(custom.dataDir, 'profiles', 'managed-hub'), { recursive: true })
    writeFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'profile.json'), profileJsonRaw)
    writeFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'SYSTEM.md'), systemMdRaw)
    writeFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'MEMORY.md'), memoryMdRaw)
    mkdirSync(join(custom.dataDir, 'skills', 'managed-playbooks'), { recursive: true })
    writeFileSync(join(custom.dataDir, 'skills', 'managed-playbooks', 'SKILL.md'), skillMdRaw)

    await custom.kernel.plugins.register(makeManagedAssetsPlugin(custom.dataDir), { enabled: false })
    await custom.kernel.plugins.enable(TEST_MANAGED_PLUGIN_ID)
    assert.deepEqual([
      readFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'profile.json'), 'utf8'),
      readFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'SYSTEM.md'), 'utf8'),
      readFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'MEMORY.md'), 'utf8'),
      readFileSync(join(custom.dataDir, 'skills', 'managed-playbooks', 'SKILL.md'), 'utf8'),
    ], [profileJsonRaw, systemMdRaw, memoryMdRaw, skillMdRaw])

    const userP = (await custom.kernel.profiles.list()).find((p) => p.id === 'managed-hub')
    assert.deepEqual([userP?.managedByPlugin, userP?.name, (await custom.kernel.skills.list()).find((s) => s.id === 'managed-playbooks')?.managedByPlugin], [undefined, 'I custom hub', undefined])
    assert.match(readFileSync(join(custom.dataDir, 'skills', 'managed-playbooks', 'references', 'recovery.md'), 'utf8'), /Recovery Reference/)
    assert.equal((JSON.parse(readFileSync(join(custom.dataDir, 'profiles', 'managed-helper', 'profile.json'), 'utf8')) as { managedByPlugin?: string }).managedByPlugin, TEST_MANAGED_PLUGIN_ID)

    await custom.kernel.plugins.disable(TEST_MANAGED_PLUGIN_ID)
    await custom.kernel.plugins.enable(TEST_MANAGED_PLUGIN_ID)
    assert.equal(readFileSync(join(custom.dataDir, 'profiles', 'managed-hub', 'profile.json'), 'utf8'), profileJsonRaw)
    assert.equal(readFileSync(join(custom.dataDir, 'skills', 'managed-playbooks', 'SKILL.md'), 'utf8'), skillMdRaw)
  } finally { await custom.close() }
})
