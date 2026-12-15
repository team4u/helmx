/** Integration tests for server-side `/skill:<id>` inline expansion in `ConversationSubmit.submitInput`. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'vitest'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, deriveConversationTitle } from '@helmx/protocol'
import { assertRejectsCode, waitFor } from './helpers.js'
import {
  FULL_THINKING_MAP,
  createReasoningFauxProvider,
  extractContentText,
  installCleanModelEnv,
} from './helpers/conv-fixture.js'
import { makeSkillFixtureDir, openTestRuntimeCtx } from './helpers/runtime-fixture.js'

installCleanModelEnv()

async function openFixture(t: TestContext) {
  const { core, provider } = createReasoningFauxProvider({
    provider: 'faux',
    models: [
      { id: 'base', name: 'Base Model', reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
      { id: 'alt', name: 'Alt Model', reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
    ],
  })
  const models = createModels()
  models.setProvider(provider)
  const { runtime: kernel, dir: dataDir } = await openTestRuntimeCtx(t, {
    prefix: 'helmx-inline-skill-',
    model: 'faux/base',
    models: models as never,
  })
  await kernel.models.setDefaultModel('faux/base', 'low')
  const writeSkill = (id: string, skillMd: string, refs?: Record<string, string>) =>
    makeSkillFixtureDir(join(dataDir, 'skills'), id, skillMd, refs)
  const capturePrompts = (replies: string[]) => {
    const prompts: string[] = []
    core.setResponses(
      replies.map((reply) => (ctx) => {
        const users = (ctx.messages as Array<{ role: string; content: unknown }>).filter((m) => m.role === 'user')
        const last = users.at(-1)
        prompts.push(last ? extractContentText(last.content) : '')
        return fauxAssistantMessage(reply)
      }),
    )
    return prompts
  }
  return { kernel, core, dataDir, writeSkill, capturePrompts }
}

describe('server-side /skill:<id> inline expansion in submitInput', () => {
  it('expands <skill> + <skill_files> + remainder into turn 1 model prompt while keeping helmx.input text and auto-title clean', async (t) => {
    const { kernel, writeSkill, capturePrompts } = await openFixture(t)
    writeSkill(
      'my-skill',
      '---\nname: My Skill\ndescription: Custom workflow skill\n---\n\n# Steps\n\nFollow these steps carefully.\n',
      { 'references/guide.md': '# Detailed Guide\n' },
    )
    const prompts = capturePrompts(['skill applied', 'bare skill applied', 'rewound skill applied'])
    const conv = await kernel.conversations.createConversation({})

    await kernel.conversations.submitInput(conv.id, '/skill:my-skill please check src/app.ts')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0]!.startsWith('<skill id="my-skill">\n'))
    assert.ok(prompts[0]!.includes('Follow these steps carefully.'))
    assert.ok(prompts[0]!.includes('<skill_files>\nreferences/guide.md\n</skill_files>'))
    assert.ok(prompts[0]!.endsWith('\n</skill>\n\nplease check src/app.ts'))

    const detail = await kernel.conversations.getConversationDetail(conv.id)
    assert.equal(detail.title, deriveConversationTitle('/skill:my-skill please check src/app.ts'))
    assert.ok(detail.title.startsWith('/skill:my-skill ') && !detail.title.includes('<skill'))
    const inputEntries = detail.entries.filter((e) => e.kind === 'helmx.input')
    assert.equal(inputEntries.length, 1)
    assert.equal((inputEntries[0]!.data as { text: string }).text, '/skill:my-skill please check src/app.ts')

    // Bare /skill:my-skill injects fallback instruction
    await kernel.conversations.submitInput(conv.id, '/skill:my-skill')
    await kernel.conversations.waitForIdle(conv.id)
    assert.ok(prompts[1]!.endsWith('\n</skill>\n\nFollow the instructions in the <skill> block above.'))

    // Rewind path (replaceFromEntryId) expands /skill:<id> while storing clean input
    await kernel.conversations.submitInput(conv.id, '/skill:my-skill edited follow-up', { replaceFromEntryId: Number(inputEntries[0]!.id) })
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(prompts.length, 3)
    assert.ok(prompts[2]!.includes('<skill id="my-skill">') && prompts[2]!.endsWith('\n</skill>\n\nedited follow-up'))
  })

  it('inlines multi-skill leading runs in order with dedupe, plural fallback, and no partial turn on failure', async (t) => {
    const { kernel, writeSkill, capturePrompts } = await openFixture(t)
    writeSkill('skill-a', '---\nname: Skill A\ndescription: A\n---\n\n# A\n\nBody A.\n', { 'references/a.md': '# A ref\n' })
    writeSkill('skill-b', '---\nname: Skill B\ndescription: B\n---\n\n# B\n\nBody B.\n')
    const prompts = capturePrompts(['two skills applied', 'two skills bare', 'duplicate collapsed'])
    const conv = await kernel.conversations.createConversation({})

    await kernel.conversations.submitInput(conv.id, '/skill:skill-a /skill:skill-b 请审查')
    await kernel.conversations.waitForIdle(conv.id)
    assert.ok(prompts[0]!.startsWith('<skill id="skill-a">\n'))
    assert.ok(prompts[0]!.includes('Body A.') && prompts[0]!.includes('Body B.'))
    assert.ok(prompts[0]!.includes('\n\n<skill_files>\nreferences/a.md\n</skill_files>\n</skill>'))
    assert.ok(prompts[0]!.includes('\n</skill>\n\n<skill id="skill-b">\n'))
    assert.equal(prompts[0]!.split('<skill id=').length - 1, 2)
    assert.ok(prompts[0]!.endsWith('\n</skill>\n\n请审查'))
    const inputEntries = (await kernel.conversations.getConversationDetail(conv.id)).entries.filter((e) => e.kind === 'helmx.input')
    assert.equal((inputEntries[0]!.data as { text: string }).text, '/skill:skill-a /skill:skill-b 请审查')

    await kernel.conversations.submitInput(conv.id, '/skill:skill-a  /skill:skill-b')
    await kernel.conversations.waitForIdle(conv.id)
    assert.ok(prompts[1]!.endsWith('\n</skill>\n\nFollow the instructions in all <skill> blocks above.'))

    await kernel.conversations.submitInput(conv.id, '/skill:skill-a /skill:skill-a 再次')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(prompts[2]!.split('<skill id="skill-a">').length - 1, 1)
    assert.ok(prompts[2]!.endsWith('\n</skill>\n\n再次'))

    await assertRejectsCode(() => kernel.conversations.submitInput(conv.id, '/skill:skill-a /skill:does-not-exist go'), 'not_found', 404)
    const six = Array.from({ length: 6 }, (_, i) => `/skill:s${i + 1}`).join(' ')
    await assert.rejects(
      () => kernel.conversations.submitInput(conv.id, `${six} go`),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'validation_error' && err.status === 400 &&
        err.message.includes("'/skill:s6'") && err.message.includes('at most 5 skills per message'),
    )
    assert.equal(prompts.length, 3)
  })

  it('rejects disallowed (403), nonexistent (404), and invalid syntax (400) invocations without silent fallback', async (t) => {
    const { kernel, writeSkill } = await openFixture(t)
    writeSkill('blocked-skill', '---\nname: Blocked\ndescription: Disallowed\n---\n\nBody.\n')
    writeSkill('plugin-owned-skill', '---\nname: Plugin Owned\ndescription: Managed\nmanagedByPlugin: builtin:missing-or-disabled\n---\n\nBody.\n')
    await kernel.profiles.save({ id: 'restricted', name: 'Restricted', model: 'faux/base', skills: [] })

    const restricted = await kernel.conversations.createConversation({ profileId: 'restricted' })
    const defaultConv = await kernel.conversations.createConversation({})
    for (const [convId, text, code, status] of [
      [restricted.id, '/skill:blocked-skill go', 'skill_not_available', 403],
      [defaultConv.id, '/skill:plugin-owned-skill run', 'skill_not_available', 403],
      [defaultConv.id, '/skill:does-not-exist hello', 'not_found', 404],
      [defaultConv.id, '/skill:', 'validation_error', 400],
      [defaultConv.id, '/skill:../bad test', 'validation_error', 400],
    ] as const) {
      await assertRejectsCode(() => kernel.conversations.submitInput(convId, text), code, status)
    }
  })

  it('ignores /skill: prefix on origin=agent deliveries and combines with model + modelScope overrides', async (t) => {
    const { kernel, writeSkill, capturePrompts } = await openFixture(t)
    writeSkill('my-skill', '---\nname: My Skill\ndescription: Skill\n---\n\n# Body\n')

    const observedModels: string[] = []
    await kernel.plugins.register({
      id: 'test:skill-model-observer',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((payload) => { observedModels.push(payload.conversation.model); return { action: 'continue' } })
      },
    })
    const prompts = capturePrompts(['agent ok', 'nextTurn ok', 'session ok'])

    const helmxConv = await kernel.conversations.createConversation({ ownedBy: 'helmx' })
    await kernel.conversations.submitInputGuarded(helmxConv.id, '/skill:../not-a-skill agent report text', { origin: 'agent' }, {})
    await kernel.conversations.waitForIdle(helmxConv.id)
    assert.equal(prompts[0], '/skill:../not-a-skill agent report text')

    const humanConv = await kernel.conversations.createConversation({ model: 'faux/base' })
    await kernel.conversations.submitInput(humanConv.id, '/skill:my-skill check diff', { model: 'faux/alt', modelScope: 'nextTurn' })
    await kernel.conversations.waitForIdle(humanConv.id)
    assert.equal(observedModels[1], 'faux/alt')
    assert.ok(prompts[1]!.includes('<skill id="my-skill">'))
    assert.equal(kernel.conversations.getConversation(humanConv.id).model, 'faux/base')

    await kernel.conversations.submitInput(humanConv.id, '/skill:my-skill persist model', { model: 'faux/alt', modelScope: 'session' })
    await kernel.conversations.waitForIdle(humanConv.id)
    await waitFor(() => kernel.conversations.getConversation(humanConv.id).model === 'faux/alt')
    assert.equal(observedModels[2], 'faux/alt')
    assert.ok(prompts[2]!.includes('<skill id="my-skill">'))
  })

  it('folds helmx/plugins/<id>/ in turn-1 <skill_files> while keeping references/workflows visible and skipping *.gz', async (t) => {
    const { kernel, writeSkill, capturePrompts } = await openFixture(t)
    const pluginRefs: Record<string, string> = {
      'references/guide.md': '# Guide\n',
      'workflows/audit.js': 'return "ok"\n',
      'helmx/kit.json': '{"schemaVersion":1}\n',
      'helmx/profiles/reviewer/profile.json': '{"name":"Reviewer"}\n',
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
      'helmx/plugins/app/plugin.json': '{"id":"app"}\n',
      'helmx/plugins/app/index.mjs': 'export default {}\n',
      'helmx/plugins/app/src/helper.ts': 'export const h = 1\n',
      'helmx/plugins/app/src/View.tsx': 'export const View = () => null\n',
      'helmx/plugins/app/dist-client/manifest.json': '{}\n',
      'helmx/plugins/app/dist-client/client.mjs': 'export {}\n',
      'helmx/plugins/app/dist-client/client.mjs.gz': 'gzip-binary',
      ...Object.fromEntries(Array.from({ length: 19 }, (_, i) => [
        `helmx/plugins/app/dist-client/chunk-${String(i + 1).padStart(2, '0')}.mjs`,
        `export const c${i + 1} = ${i + 1}\n`,
      ])),
    }
    writeSkill('kit-app', '---\nname: Kit App\ndescription: Skill with companion plugin\n---\n\n# Kit App\n', pluginRefs)
    const prompts = capturePrompts(['kit synced'])

    const conv = await kernel.conversations.createConversation({})
    await kernel.conversations.submitInput(conv.id, '/skill:kit-app inspect plugin')
    await kernel.conversations.waitForIdle(conv.id)
    const prompt = prompts[0]!
    for (const expected of [
      '<skill_files>\n', 'references/guide.md', 'workflows/audit.js', 'helmx/kit.json', 'helmx/profiles/reviewer/SYSTEM.md',
      'helmx/plugins/app/ (25 files: index.mjs, plugin.json, dist-client/... — pass path to load_skill to list)',
    ]) {
      assert.ok(prompt.includes(expected), `expected ${expected}`)
    }
    assert.equal(prompt.includes('chunk-01.mjs'), false)
    assert.equal(prompt.includes('client.mjs.gz'), false)
  })
})
