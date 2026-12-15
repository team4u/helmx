/**
 * Cross-track E2E: Producer Hub exports bundle-mode Skill Kit -> Consumer Hub discovers kit,
 * tests <skill_files> folding/expansion via load_skill, installs bundle, syncs profile/template,
 * records baseline, and converges GET /api/skills/kits to up_to_date.
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { SkillKitExportResult, SkillKitsStatusResponse } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { openHubHandlerEnv, runTurn, useTempDir } from './helpers/hub-test-env.js'

const writeFiles = (base: string, files: Record<string, string>) => {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(base, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

test('E2E cross-track: createHelmx export-kit (bundle) -> load_skill folding -> install/sync -> GET /api/skills/kits', async (t) => {
  const workDir = useTempDir(t, 'helmx-skill-kit-e2e-')

  // 1. Producer Hub
  const producer = await openHubHandlerEnv({ prefix: 'helmx-kit-producer-' })
  t.onTestFinished(() => producer.close())

  writeFiles(join(producer.dataDir, 'installed-plugins', 'calc-kit-plug'), {
    'node_modules/tiny-kit-esm/package.json': JSON.stringify({ name: 'tiny-kit-esm', type: 'module', main: 'index.js' }),
    'node_modules/tiny-kit-esm/index.js': 'export function doubleNum(n) { return n * 2 }\n',
    'node_modules/tiny-kit-ui/package.json': JSON.stringify({ name: 'tiny-kit-ui', type: 'module', main: 'index.js' }),
    'node_modules/tiny-kit-ui/index.js': 'export const KIT_PANEL_TITLE = "kit-panel-ready"\n',
    'plugin.json': JSON.stringify({ id: 'calc-kit-plug', name: 'Calc Kit Plug', description: 'fixture', version: '1.0.0', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-kit-ui'] }),
    'package.json': JSON.stringify({ name: 'calc-kit-plug', version: '1.0.0', dependencies: { 'tiny-kit-esm': '^1.0.0', 'tiny-kit-ui': '^1.0.0' } }),
    'index.ts': `import type { PluginDefinition } from '@helmx/protocol'\nimport { doubleNum } from 'tiny-kit-esm'\nexport default { id: 'calc-kit-plug', name: 'Calc Kit Plug', version: '1.0.0', clientRoot: './client', definePlugin(ctx) { ctx.action({ id: 'double', description: 'Double', inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }, outputSchema: { type: 'object', properties: { result: { type: 'number' } }, required: ['result'], additionalProperties: false }, idempotent: true, handler: (input: { value: number }) => ({ result: doubleNum(input.value) }) }); ctx.ui.screen({ id: 'main', label: 'Calc Kit', client: { module: 'index.tsx', export: 'CalcKitScreen' } }) } } satisfies PluginDefinition\n`,
    'client/index.tsx': `import { Badge } from '@helmx/ui'\nimport { KIT_PANEL_TITLE } from 'tiny-kit-ui'\nexport function CalcKitScreen() { void Badge; return KIT_PANEL_TITLE }\n`,
  })

  assert.equal((await producer.call('POST', '/api/plugins/rescan')).status, 200)
  const enRes = await producer.call<Array<{ id: string; enabled: boolean }>>('POST', '/api/plugins/calc-kit-plug/enable')
  assert.ok(enRes.status === 200 && enRes.body.find((p) => p.id === 'calc-kit-plug')?.enabled === true)

  assert.equal((await producer.call('POST', '/api/profiles', {
    id: 'kit-reviewer', name: 'Kit Reviewer', nodeId: 'local', cwd: join(workDir, 'private-workspace'),
    model: 'faux/faux-1', thinkingLevel: 'medium', system: 'Review code carefully.\n', skills: ['reviewer-kit'], restrictToCwd: true,
  })).status, 201)
  writeFiles(join(producer.dataDir, 'profiles', 'kit-reviewer'), { 'MEMORY.md': '# Private L3 Memory\nNever export me.\n' })
  assert.equal((await producer.call('PUT', '/api/templates/kit-prompt', { label: 'Kit Review Prompt', prompt: 'Inspect git diff for {{target=HEAD}}', model: 'faux/faux-1' })).status, 200)

  const expRes = await producer.call<SkillKitExportResult>('POST', '/api/skills/kits/export', {
    skillId: 'reviewer-kit', name: 'Reviewer Kit', description: 'Cross-track kit', version: '1.0.0',
    profiles: ['kit-reviewer'], templates: ['kit-prompt'], plugins: [{ id: 'calc-kit-plug', mode: 'bundle' }],
  })
  assert.equal(expRes.status, 200, expRes.raw)
  const files = expRes.body.files
  const keys = Object.keys(files)
  for (const req of ['SKILL.md', 'helmx/kit.json', 'helmx/profiles/kit-reviewer/profile.json', 'helmx/profiles/kit-reviewer/SYSTEM.md', 'helmx/templates/templates.json', 'helmx/plugins/calc-kit-plug/plugin.json', 'helmx/plugins/calc-kit-plug/index.mjs', 'helmx/plugins/calc-kit-plug/dist-client/manifest.json']) {
    assert.ok(keys.includes(req), `missing ${req}`)
  }
  assert.equal(keys.some((k) => k.endsWith('.gz') || k.endsWith('MEMORY.md') || k.startsWith('helmx/plugins/calc-kit-plug/node_modules/') || k === 'helmx/plugins/calc-kit-plug/package.json'), false)
  const profJson = JSON.parse(files['helmx/profiles/kit-reviewer/profile.json']!) as Record<string, unknown>
  assert.deepEqual([profJson.nodeId, profJson.cwd, profJson.model, profJson.modelHint], [undefined, undefined, undefined, 'faux/faux-1'])

  // 2. Consumer Hub
  const consumer = await openHubHandlerEnv({ prefix: 'helmx-kit-consumer-' })
  t.onTestFinished(() => consumer.close())
  writeFiles(join(consumer.dataDir, 'skills', 'reviewer-kit'), files)

  const before = await consumer.call<SkillKitsStatusResponse>('GET', '/api/skills/kits')
  const kit = before.body.kits[0]!
  assert.deepEqual([before.status, before.body.kits.length, kit.skillId, kit.source, kit.version, kit.status, kit.profiles[0]?.id, kit.profiles[0]?.status, kit.templates[0]?.id, kit.templates[0]?.status, kit.plugins[0]?.id, kit.plugins[0]?.status], [
    200, 1, 'reviewer-kit', undefined, '1.0.0', 'uninstalled', 'kit-reviewer', 'uninstalled', 'kit-prompt', 'uninstalled', 'calc-kit-plug', 'missing',
  ])
  assert.ok(typeof kit.plugins[0]?.resolvedPath === 'string' && kit.plugins[0].resolvedPath.length > 0)

  // <skill_files> folding & expansion via load_skill
  const toolOutputs: string[] = []
  const lastToolText = (messages: readonly unknown[]) => {
    const m = [...messages].reverse().find((x) => (x as { role?: string }).role === 'toolResult') as { content?: Array<{ text?: string }> } | undefined
    return m?.content?.map((c) => c.text ?? '').join('\n') ?? ''
  }
  const conv = await consumer.kernel.conversations.createConversation({ title: 'kit-load-test' })
  await runTurn(consumer, conv.id, 'Inspect reviewer-kit', [
    () => fauxAssistantMessage([fauxToolCall('load_skill', { skillId: 'reviewer-kit' })], { stopReason: 'toolUse' }),
    (ctx) => { toolOutputs.push(lastToolText(ctx.messages)); return fauxAssistantMessage([fauxToolCall('load_skill', { skillId: 'reviewer-kit', path: 'helmx/plugins/calc-kit-plug' })], { stopReason: 'toolUse' }) },
    (ctx) => { toolOutputs.push(lastToolText(ctx.messages)); return fauxAssistantMessage('skill loaded') },
  ])
  assert.equal(toolOutputs.length, 2)
  assert.ok(['<skill_files>', 'helmx/kit.json', 'helmx/plugins/calc-kit-plug/ (', 'pass path to load_skill to list'].every((s) => toolOutputs[0]!.includes(s)) && !toolOutputs[0]!.includes('dist-client/manifest.json'))
  assert.ok(['<skill_files prefix="helmx/plugins/calc-kit-plug/">', 'plugin.json', 'index.mjs', 'dist-client/'].every((s) => toolOutputs[1]!.includes(s)))

  // Install embedded bundle + sync profile/template + record baseline
  const inst = await consumer.call<{ summary: { id: string; enabled: boolean } }>('POST', '/api/plugins/install', { source: kit.plugins[0]!.resolvedPath!, enable: true })
  assert.deepEqual([inst.status, inst.body.summary.id, inst.body.summary.enabled], [200, 'calc-kit-plug', true])
  const actRes = await consumer.call<{ result: number }>('POST', '/api/actions/calc-kit-plug/double', { input: { value: 21 } })
  assert.deepEqual([actRes.status, actRes.body.result], [200, 42])
  const cliRes = await consumer.call<string>('GET', '/api/plugins/calc-kit-plug/client.mjs?module=index.tsx')
  assert.ok(cliRes.status === 200 && cliRes.raw.includes('kit-panel-ready'))

  assert.equal((await consumer.call('POST', '/api/profiles', { ...kit.profiles[0]!.upstream!, cwd: join(workDir, 'consumer-workspace') })).status, 201)
  const tpl = kit.templates[0]!.upstream!
  assert.equal((await consumer.call('PUT', `/api/templates/${tpl.id}`, { label: tpl.label, prompt: tpl.prompt })).status, 200)
  const rec = await consumer.call<{ ok: boolean; skillId: string }>('POST', '/api/skills/kits/reviewer-kit/record', {})
  assert.deepEqual([rec.status, rec.body.ok, rec.body.skillId], [200, true, 'reviewer-kit'])

  const after = await consumer.call<SkillKitsStatusResponse>('GET', '/api/skills/kits')
  const ka = after.body.kits[0]!
  assert.deepEqual([after.status, after.body.kits.length, ka.status, ka.profiles[0]?.status, ka.templates[0]?.status, ka.plugins[0]?.status, ka.plugins[0]?.enabled], [200, 1, 'up_to_date', 'up_to_date', 'up_to_date', 'installed', true])
})
