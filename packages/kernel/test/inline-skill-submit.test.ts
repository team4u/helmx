/**
 * Integration tests for server-side PI-style `/skill:<id>` inline expansion in `ConversationSubmit.submitInput`
 * across real `KernelRuntime`, `ScopedSkillService`, `ProfileService`, `SkillService`, `pi-durable`, and `faux`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, deriveConversationTitle } from '@helmx/protocol'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, makeTempDir, waitFor } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

let savedModel: string | undefined
beforeAll(() => {
  savedModel = process.env['HELMX_MODEL']
  delete process.env['HELMX_MODEL']
})
afterAll(() => {
  if (savedModel === undefined) delete process.env['HELMX_MODEL']
  else process.env['HELMX_MODEL'] = savedModel
})

function buildFauxCatalog() {
  const core = createFauxCore({
    provider: 'faux',
    models: [
      { id: 'base', name: 'Base Model' },
      { id: 'alt', name: 'Alt Model' },
    ],
  })
  const fullMap = {
    off: null,
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  }
  const enriched = core.models.map((m) => ({
    ...m,
    reasoning: true,
    thinkingLevelMap: fullMap,
  }))
  const provider = createProvider({
    id: core.provider,
    auth: { apiKey: { name: 'Faux', resolve: async () => ({ auth: {} }) } },
    models: enriched,
    api: {
      stream: core.stream as never,
      streamSimple: core.streamSimple as never,
      fetchDeferred: core.fetchDeferred as never,
      cancelDeferred: core.cancelDeferred as never,
    },
  })
  const models = createModels()
  models.setProvider(provider)
  return { models, core }
}

function writeSkill(dataDir: string, id: string, skillMd: string, refs: Record<string, string> = {}): void {
  const dir = join(dataDir, 'skills', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), skillMd, 'utf8')
  for (const [rel, body] of Object.entries(refs)) {
    const target = join(dir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, body, 'utf8')
  }
}

function extractUserPromptTexts(captured: Array<{ messages: Array<{ role: string; content: unknown }> }>): string[] {
  return captured.map((req) => {
    const users = req.messages.filter((m) => m.role === 'user')
    const last = users[users.length - 1]
    if (!last) return ''
    if (typeof last.content === 'string') return last.content
    if (Array.isArray(last.content)) {
      return last.content
        .filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
    }
    return ''
  })
}

async function openFixture(t: TestContext) {
  const dataDir = await makeTempDir('helmx-inline-skill-')
  const { models, core } = buildFauxCatalog()
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir,
    cwd: dataDir,
    model: 'faux/base',
    models: models as never,
  })
  t.onTestFinished(async () => {
    await kernel.close()
    await cleanupDir(dataDir)
  })
  await kernel.models.setDefaultModel('faux/base', 'low')
  return { kernel, core, dataDir }
}

describe('server-side /skill:<id> inline expansion in submitInput', () => {
  it('expands <skill> + <skill_files> + remainder into turn 1 model prompt while keeping helmx.input text and auto-title clean', async (t) => {
    const { kernel, core, dataDir } = await openFixture(t)
    writeSkill(
      dataDir,
      'my-skill',
      '---\nname: My Skill\ndescription: Custom workflow skill\n---\n\n# Steps\n\nFollow these steps carefully.\n',
      { 'references/guide.md': '# Detailed Guide\n' },
    )

    const observedPrompts: string[] = []
    core.setResponses([
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('skill applied')
      },
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('bare skill applied')
      },
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('rewound skill applied')
      },
    ])

    const conv = await kernel.conversations.createConversation({})
    await kernel.conversations.submitInput(conv.id, '/skill:my-skill please check src/app.ts')
    await kernel.conversations.waitForIdle(conv.id)

    assert.equal(observedPrompts.length, 1)
    assert.ok(observedPrompts[0]!.startsWith('<skill id="my-skill">\n'))
    assert.ok(observedPrompts[0]!.includes('Follow these steps carefully.'))
    assert.ok(observedPrompts[0]!.includes('<skill_files>\nreferences/guide.md\n</skill_files>'))
    assert.ok(observedPrompts[0]!.endsWith('\n</skill>\n\nplease check src/app.ts'))

    const detail = await kernel.conversations.getConversationDetail(conv.id)
    assert.equal(detail.title, deriveConversationTitle('/skill:my-skill please check src/app.ts'))
    assert.ok(detail.title.startsWith('/skill:my-skill '))
    assert.ok(!detail.title.includes('<skill'))
    const inputEntries = detail.entries.filter((entry) => entry.kind === 'helmx.input')
    assert.equal(inputEntries.length, 1)
    assert.equal((inputEntries[0]!.data as { text: string }).text, '/skill:my-skill please check src/app.ts')

    // Bare /skill:my-skill (empty remainder) injects fallback instruction cleanly
    await kernel.conversations.submitInput(conv.id, '/skill:my-skill')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(observedPrompts.length, 2)
    assert.ok(observedPrompts[1]!.endsWith('\n</skill>\n\nFollow the instructions in the <skill> block above.'))

    // Rewind path (replaceFromEntryId) also expands /skill:<id> on model prompt while storing clean input
    const firstInputEntryId = Number(inputEntries[0]!.id)
    await kernel.conversations.submitInput(conv.id, '/skill:my-skill edited follow-up', {
      replaceFromEntryId: firstInputEntryId,
    })
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(observedPrompts.length, 3)
    assert.ok(observedPrompts[2]!.includes('<skill id="my-skill">'))
    assert.ok(observedPrompts[2]!.endsWith('\n</skill>\n\nedited follow-up'))
  })

  it('inlines every skill of a multi-skill leading run in order with one <skill> block each, plural fallback, and no partial turn on failure', async (t) => {
    const { kernel, core, dataDir } = await openFixture(t)
    writeSkill(dataDir, 'skill-a', '---\nname: Skill A\ndescription: A\n---\n\n# A\n\nBody A.\n', { 'references/a.md': '# A ref\n' })
    writeSkill(dataDir, 'skill-b', '---\nname: Skill B\ndescription: B\n---\n\n# B\n\nBody B.\n')

    const observedPrompts: string[] = []
    core.setResponses([
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('two skills applied')
      },
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('two skills bare')
      },
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('duplicate collapsed')
      },
    ])

    const conv = await kernel.conversations.createConversation({})

    // Two skills + task: blocks in invocation order, each with its own <skill_files>, then the clean remainder
    await kernel.conversations.submitInput(conv.id, '/skill:skill-a /skill:skill-b 请审查')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(observedPrompts.length, 1)
    assert.ok(observedPrompts[0]!.startsWith('<skill id="skill-a">\n'))
    assert.ok(observedPrompts[0]!.includes('Body A.'))
    assert.ok(observedPrompts[0]!.includes('\n\n<skill_files>\nreferences/a.md\n</skill_files>\n</skill>'))
    assert.ok(observedPrompts[0]!.includes('\n</skill>\n\n<skill id="skill-b">\n'))
    assert.ok(observedPrompts[0]!.includes('Body B.'))
    assert.equal(observedPrompts[0]!.split('<skill id=').length - 1, 2, 'exactly one <skill> block per skill')
    assert.ok(observedPrompts[0]!.endsWith('\n</skill>\n\n请审查'))
    const detail = await kernel.conversations.getConversationDetail(conv.id)
    const inputEntries = detail.entries.filter((entry) => entry.kind === 'helmx.input')
    assert.equal((inputEntries[0]!.data as { text: string }).text, '/skill:skill-a /skill:skill-b 请审查')

    // Two skills, no task: plural fallback instruction
    await kernel.conversations.submitInput(conv.id, '/skill:skill-a  /skill:skill-b')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(observedPrompts.length, 2)
    assert.ok(observedPrompts[1]!.endsWith('\n</skill>\n\nFollow the instructions in all <skill> blocks above.'))

    // Duplicate id: deduped, a single block
    await kernel.conversations.submitInput(conv.id, '/skill:skill-a /skill:skill-a 再次')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(observedPrompts.length, 3)
    assert.equal(observedPrompts[2]!.split('<skill id="skill-a">').length - 1, 1, 'duplicate skill id inlines once')
    assert.ok(observedPrompts[2]!.endsWith('\n</skill>\n\n再次'))

    // One missing skill in the run: 404 before any model turn (no partial inline)
    await assert.rejects(
      () => kernel.conversations.submitInput(conv.id, '/skill:skill-a /skill:does-not-exist go'),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )
    assert.equal(observedPrompts.length, 3, 'no model turn for a failed multi-skill run')

    // Six distinct skills: 400 validation_error
    const six = Array.from({ length: 6 }, (_, i) => `/skill:s${i + 1}`).join(' ')
    await assert.rejects(
      () => kernel.conversations.submitInput(conv.id, `${six} go`),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'validation_error' && err.status === 400 &&
        err.message.includes("'/skill:s6'") && err.message.includes('at most 5 skills per message'),
    )
    assert.equal(observedPrompts.length, 3)
  })

  it('rejects disallowed (403), nonexistent (404), and invalid syntax (400) invocations without silent fallback', async (t) => {
    const { kernel, dataDir } = await openFixture(t)
    writeSkill(dataDir, 'blocked-skill', '---\nname: Blocked\ndescription: Disallowed\n---\n\nBody.\n')
    await kernel.profiles.save({
      id: 'restricted',
      name: 'Restricted',
      model: 'faux/base',
      skills: [],
    })

    const restrictedConv = await kernel.conversations.createConversation({ profileId: 'restricted' })
    await assert.rejects(
      () => kernel.conversations.submitInput(restrictedConv.id, '/skill:blocked-skill go'),
      (err: unknown) => err instanceof HelmxError && err.code === 'skill_not_available' && err.status === 403,
    )

    // Disabled plugin skill also rejects with 403 skill_not_available
    writeSkill(
      dataDir,
      'plugin-owned-skill',
      '---\nname: Plugin Owned\ndescription: Managed\nmanagedByPlugin: builtin:missing-or-disabled\n---\n\nBody.\n',
    )
    const defaultConv = await kernel.conversations.createConversation({})
    await assert.rejects(
      () => kernel.conversations.submitInput(defaultConv.id, '/skill:plugin-owned-skill run'),
      (err: unknown) => err instanceof HelmxError && err.code === 'skill_not_available' && err.status === 403,
    )

    // Nonexistent skill rejects with 404 not_found
    await assert.rejects(
      () => kernel.conversations.submitInput(defaultConv.id, '/skill:does-not-exist hello'),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )

    // Invalid syntax rejects with 400 validation_error
    await assert.rejects(
      () => kernel.conversations.submitInput(defaultConv.id, '/skill:'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => kernel.conversations.submitInput(defaultConv.id, '/skill:../bad test'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
  })

  it('ignores /skill: prefix on origin=agent deliveries and combines with model + modelScope overrides', async (t) => {
    const { kernel, core, dataDir } = await openFixture(t)
    writeSkill(dataDir, 'my-skill', '---\nname: My Skill\ndescription: Skill\n---\n\n# Body\n')

    const observedModels: string[] = []
    await kernel.plugins.register({
      id: 'test:skill-model-observer',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((payload) => {
          observedModels.push(payload.conversation.model)
          return { action: 'continue' }
        })
      },
    })

    const observedPrompts: string[] = []
    core.setResponses([
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('agent ok')
      },
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('nextTurn ok')
      },
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('session ok')
      },
    ])

    // origin: 'agent' starting with /skill:../bad or /skill:nonexistent is NOT parsed/rejected as a skill invocation
    const helmxConv = await kernel.conversations.createConversation({ ownedBy: 'helmx' })
    await kernel.conversations.submitInputGuarded(
      helmxConv.id,
      '/skill:../not-a-skill agent report text',
      { origin: 'agent' },
      {},
    )
    await kernel.conversations.waitForIdle(helmxConv.id)
    assert.equal(observedPrompts[0], '/skill:../not-a-skill agent report text')

    // Combining /skill:my-skill with model + modelScope: 'nextTurn' and 'session'
    const humanConv = await kernel.conversations.createConversation({ model: 'faux/base' })
    await kernel.conversations.submitInput(humanConv.id, '/skill:my-skill check diff', {
      model: 'faux/alt',
      modelScope: 'nextTurn',
    })
    await kernel.conversations.waitForIdle(humanConv.id)
    assert.equal(observedModels[1], 'faux/alt')
    assert.ok(observedPrompts[1]!.includes('<skill id="my-skill">'))
    assert.equal(kernel.conversations.getConversation(humanConv.id).model, 'faux/base')

    await kernel.conversations.submitInput(humanConv.id, '/skill:my-skill persist model', {
      model: 'faux/alt',
      modelScope: 'session',
    })
    await kernel.conversations.waitForIdle(humanConv.id)
    await waitFor(() => kernel.conversations.getConversation(humanConv.id).model === 'faux/alt')
    assert.equal(observedModels[2], 'faux/alt')
    assert.ok(observedPrompts[2]!.includes('<skill id="my-skill">'))
  })

  it('folds helmx/plugins/<id>/ in turn-1 /skill:<id> inline <skill_files> while keeping references and workflows visible and skipping *.gz', async (t) => {
    const { kernel, core, dataDir } = await openFixture(t)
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
    }
    for (let i = 1; i <= 19; i += 1) {
      pluginRefs[`helmx/plugins/app/dist-client/chunk-${String(i).padStart(2, '0')}.mjs`] = `export const c${i} = ${i}\n`
    }
    writeSkill(
      dataDir,
      'kit-app',
      '---\nname: Kit App\ndescription: Skill with companion plugin\n---\n\n# Kit App\n',
      pluginRefs,
    )

    const observedPrompts: string[] = []
    core.setResponses([
      (ctx) => {
        observedPrompts.push(...extractUserPromptTexts([{ messages: ctx.messages as never }]))
        return fauxAssistantMessage('kit synced')
      },
    ])

    const conv = await kernel.conversations.createConversation({})
    await kernel.conversations.submitInput(conv.id, '/skill:kit-app inspect plugin')
    await kernel.conversations.waitForIdle(conv.id)

    assert.equal(observedPrompts.length, 1)
    const prompt = observedPrompts[0]!
    assert.ok(prompt.includes('<skill_files>\n'))
    assert.ok(prompt.includes('references/guide.md'))
    assert.ok(prompt.includes('workflows/audit.js'))
    assert.ok(prompt.includes('helmx/kit.json'))
    assert.ok(prompt.includes('helmx/profiles/reviewer/SYSTEM.md'))
    assert.ok(
      prompt.includes(
        'helmx/plugins/app/ (25 files: index.mjs, plugin.json, dist-client/... — pass path to load_skill to list)',
      ),
    )
    assert.equal(prompt.includes('chunk-01.mjs'), false, 'folded plugin files must not be flat-expanded in turn 1')
    assert.equal(prompt.includes('client.mjs.gz'), false, '*.gz files must never enter skill_files')
  })
})
