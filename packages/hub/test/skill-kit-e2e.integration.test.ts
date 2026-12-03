/**
 * Cross-track end-to-end integration test through real `createHelmx()` + HTTP routes:
 * - Producer Hub (`createHelmx` + real `createPluginBuildProvider().buildPluginStandaloneBundle`):
 *   installs a local TS+client plugin with npm deps, configures a profile (with local nodeId/cwd/MEMORY.md)
 *   and template, and exports a companion Skill Kit (`POST /api/actions/builtin:skill-kits/export`) in `bundle` mode;
 * - Consumer Hub (`createHelmx` + `load_skill` + `builtin:skill-kits.status` + `PluginPackageManager`):
 *   discovers the exported kit (`status: 'uninstalled'`), verifies `<skill_files>` collapses
 *   `helmx/plugins/<id>/` while `load_skill({ path })` expands it, installs the embedded standalone
 *   bundle (`POST /api/plugins/install`), creates the profile/template, records baseline
 *   (`builtin:skill-kits.record`), and verifies `builtin:skill-kits.status` converges to `up_to_date`.
 *
 * Companion kit policy is owned by the `builtin:skill-kits` plugin (no `/api/skills/kits*` core routes).
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { SkillKitExportResult, SkillKitsStatusResponse } from '@helmx/protocol'
import { openHubHandlerEnv, useTempDir } from './helpers/hub-test-env.js'

const TIMEOUT = { timeout: 60_000 } as const

/** `builtin:skill-kits` action endpoints (plugin actions replace the retired `/api/skills/kits*` core routes). */
const ACTION_STATUS = '/api/actions/builtin%3Askill-kits/status'
const ACTION_RECORD = '/api/actions/builtin%3Askill-kits/record'
const ACTION_EXPORT = '/api/actions/builtin%3Askill-kits/export'

function writeTextSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function createSamplePluginFixture(srcDir: string): void {
  writeTextSync(
    join(srcDir, 'node_modules', 'tiny-kit-esm', 'package.json'),
    JSON.stringify({ name: 'tiny-kit-esm', type: 'module', main: 'index.js' }),
  )
  writeTextSync(
    join(srcDir, 'node_modules', 'tiny-kit-esm', 'index.js'),
    'export function doubleNum(n) { return n * 2 }\n',
  )
  writeTextSync(
    join(srcDir, 'node_modules', 'tiny-kit-ui', 'package.json'),
    JSON.stringify({ name: 'tiny-kit-ui', type: 'module', main: 'index.js' }),
  )
  writeTextSync(
    join(srcDir, 'node_modules', 'tiny-kit-ui', 'index.js'),
    'export const KIT_PANEL_TITLE = "kit-panel-ready"\n',
  )
  writeTextSync(
    join(srcDir, 'plugin.json'),
    JSON.stringify(
      {
        id: 'calc-kit-plug',
        name: 'Calc Kit Plug',
        description: 'Cross-track Skill Kit fixture plugin',
        version: '1.0.0',
        main: 'index.ts',
        clientRoot: './client',
        clientDependencies: ['tiny-kit-ui'],
      },
      null,
      2,
    ),
  )
  writeTextSync(
    join(srcDir, 'package.json'),
    JSON.stringify({
      name: 'calc-kit-plug',
      version: '1.0.0',
      dependencies: {
        'tiny-kit-esm': '^1.0.0',
        'tiny-kit-ui': '^1.0.0',
      },
    }),
  )
  writeTextSync(
    join(srcDir, 'index.ts'),
    [
      "import type { PluginDefinition } from '@helmx/protocol'",
      "import { doubleNum } from 'tiny-kit-esm'",
      'export default {',
      "  id: 'calc-kit-plug',",
      "  name: 'Calc Kit Plug',",
      "  version: '1.0.0',",
      "  clientRoot: './client',",
      '  definePlugin(ctx) {',
      '    ctx.action({',
      "      id: 'double',",
      "      description: 'Double a number',",
      '      inputSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"], additionalProperties: false },',
      '      outputSchema: { type: "object", properties: { result: { type: "number" } }, required: ["result"], additionalProperties: false },',
      '      idempotent: true,',
      '      handler(input: { value: number }) {',
      '        return { result: doubleNum(input.value) }',
      '      },',
      '    })',
      '    ctx.ui.screen({',
      "      id: 'main',",
      "      label: 'Calc Kit',",
      "      client: { module: 'index.tsx', export: 'CalcKitScreen' },",
      '    })',
      '  },',
      '} satisfies PluginDefinition',
    ].join('\n'),
  )
  writeTextSync(
    join(srcDir, 'client', 'index.tsx'),
    [
      "import { Badge } from '@helmx/ui'",
      "import { KIT_PANEL_TITLE } from 'tiny-kit-ui'",
      'export function CalcKitScreen() { void Badge; return KIT_PANEL_TITLE }',
    ].join('\n'),
  )
}

test('E2E cross-track: createHelmx export-kit (bundle) -> load_skill folding -> install/sync -> GET /api/skills/kits', TIMEOUT, async (t) => {
  const workDir = useTempDir(t, 'helmx-skill-kit-e2e-')

  // ---- 1. Producer Hub: export companion skill kit with bundle-mode plugin ----
  const producer = await openHubHandlerEnv({ prefix: 'helmx-kit-producer-' })
  t.after(async () => {
    await producer.close()
  }, TIMEOUT)

  // Place locally developed plugin with node_modules under producer's installed-plugins/, rescan and enable.
  createSamplePluginFixture(join(producer.dataDir, 'installed-plugins', 'calc-kit-plug'))
  const rescanOnProducer = await producer.call('POST', '/api/plugins/rescan')
  assert.equal(rescanOnProducer.status, 200, `producer rescan failed: ${rescanOnProducer.raw}`)
  const enableOnProducer = await producer.call<Array<{ id: string; enabled: boolean }>>(
    'POST',
    '/api/plugins/calc-kit-plug/enable',
  )
  assert.equal(enableOnProducer.status, 200, `producer plugin enable failed: ${enableOnProducer.raw}`)
  const enabledPlug = enableOnProducer.body.find((p) => p.id === 'calc-kit-plug')
  assert.equal(enabledPlug?.enabled, true)

  const createProfileRes = await producer.call('POST', '/api/profiles', {
    id: 'kit-reviewer',
    name: 'Kit Reviewer',
    nodeId: 'local',
    cwd: join(workDir, 'private-workspace'),
    model: 'faux/faux-1',
    thinkingLevel: 'medium',
    system: 'Review code carefully.\n',
    skills: ['reviewer-kit'],
    restrictToCwd: true,
  })
  assert.equal(createProfileRes.status, 201, `producer profile create failed: ${createProfileRes.raw}`)
  writeTextSync(
    join(producer.dataDir, 'profiles', 'kit-reviewer', 'MEMORY.md'),
    '# Private L3 Memory\nNever export me.\n',
  )

  const createTemplateRes = await producer.call('PUT', '/api/templates/kit-prompt', {
    label: 'Kit Review Prompt',
    prompt: 'Inspect git diff for {{target=HEAD}}',
    model: 'faux/faux-1',
  })
  assert.equal(createTemplateRes.status, 200, `producer template save failed: ${createTemplateRes.raw}`)

  const exportRes = await producer.call<SkillKitExportResult>('POST', ACTION_EXPORT, {
    input: {
    skillId: 'reviewer-kit',
    name: 'Reviewer Kit',
    description: 'Cross-track exported companion skill kit',
    version: '1.0.0',
    profiles: ['kit-reviewer'],
    templates: ['kit-prompt'],
    plugins: [{ id: 'calc-kit-plug', mode: 'bundle' }],
    },
  })
  assert.equal(exportRes.status, 200, `export failed: ${exportRes.raw}`)

  const exportedFiles = exportRes.body.files
  const exportedKeys = Object.keys(exportedFiles)
  assert.ok(exportedKeys.includes('SKILL.md'))
  assert.ok(exportedKeys.includes('helmx/kit.json'))
  assert.ok(exportedKeys.includes('helmx/profiles/kit-reviewer/profile.json'))
  assert.ok(exportedKeys.includes('helmx/profiles/kit-reviewer/SYSTEM.md'))
  assert.ok(exportedKeys.includes('helmx/templates/templates.json'))
  assert.ok(exportedKeys.includes('helmx/plugins/calc-kit-plug/plugin.json'))
  assert.ok(exportedKeys.includes('helmx/plugins/calc-kit-plug/index.mjs'))
  assert.ok(exportedKeys.includes('helmx/plugins/calc-kit-plug/dist-client/manifest.json'))
  assert.equal(exportedKeys.some((k) => k.endsWith('.gz')), false, 'exported kit must not contain .gz files')
  assert.equal(
    exportedKeys.some((k) => k.startsWith('helmx/plugins/calc-kit-plug/node_modules/') || k === 'helmx/plugins/calc-kit-plug/package.json'),
    false,
    'bundle-mode plugin must omit package.json and node_modules',
  )

  const exportedProfileJson = JSON.parse(exportedFiles['helmx/profiles/kit-reviewer/profile.json']!) as Record<string, unknown>
  assert.equal(exportedProfileJson['nodeId'], undefined)
  assert.equal(exportedProfileJson['cwd'], undefined)
  assert.equal(exportedProfileJson['model'], undefined)
  assert.equal(exportedProfileJson['modelHint'], 'faux/faux-1')
  assert.equal(exportedKeys.some((k) => k.endsWith('MEMORY.md')), false)

  // ---- 2. Consumer Hub: discover kit, test <skill_files> folding, install bundle, record baseline ----
  const consumer = await openHubHandlerEnv({ prefix: 'helmx-kit-consumer-' })
  t.after(async () => {
    await consumer.close()
  }, TIMEOUT)

  const consumerSkillDir = join(consumer.dataDir, 'skills', 'reviewer-kit')
  for (const [relPath, content] of Object.entries(exportedFiles)) {
    writeTextSync(join(consumerSkillDir, relPath), content)
  }

  // 2a. builtin:skill-kits.status before sync
  const kitsBefore = await consumer.call<SkillKitsStatusResponse>('POST', ACTION_STATUS, { input: {} })
  assert.equal(kitsBefore.status, 200, `skill-kits status failed: ${kitsBefore.raw}`)
  assert.equal(kitsBefore.body.kits.length, 1)
  const kitBefore = kitsBefore.body.kits[0]!
  assert.equal(kitBefore.skillId, 'reviewer-kit')
  assert.equal(kitBefore.source, undefined)
  assert.equal(kitBefore.version, '1.0.0')
  assert.equal(kitBefore.status, 'uninstalled')
  assert.equal(kitBefore.profiles[0]?.id, 'kit-reviewer')
  assert.equal(kitBefore.profiles[0]?.status, 'uninstalled')
  assert.equal(kitBefore.templates[0]?.id, 'kit-prompt')
  assert.equal(kitBefore.templates[0]?.status, 'uninstalled')
  assert.equal(kitBefore.plugins[0]?.id, 'calc-kit-plug')
  assert.equal(kitBefore.plugins[0]?.status, 'missing')
  assert.ok(typeof kitBefore.plugins[0]?.resolvedPath === 'string' && kitBefore.plugins[0].resolvedPath.length > 0)

  // 2b. Verify <skill_files> progressive folding and subdirectory expansion via real `load_skill` tool
  const toolOutputs: string[] = []
  consumer.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('load_skill', { skillId: 'reviewer-kit' })], { stopReason: 'toolUse' }),
    (ctx) => {
      const lastToolMsg = [...ctx.messages].reverse().find((m) => m.role === 'toolResult') as
        | { content?: Array<{ type?: string; text?: string }> }
        | undefined
      toolOutputs.push(lastToolMsg?.content?.map((c) => c.text ?? '').join('\n') ?? '')
      return fauxAssistantMessage(
        [fauxToolCall('load_skill', { skillId: 'reviewer-kit', path: 'helmx/plugins/calc-kit-plug' })],
        { stopReason: 'toolUse' },
      )
    },
    (ctx) => {
      const lastToolMsg = [...ctx.messages].reverse().find((m) => m.role === 'toolResult') as
        | { content?: Array<{ type?: string; text?: string }> }
        | undefined
      toolOutputs.push(lastToolMsg?.content?.map((c) => c.text ?? '').join('\n') ?? '')
      return fauxAssistantMessage('skill loaded')
    },
  ])

  const conv = await consumer.kernel.conversations.createConversation({ title: 'kit-load-test' })
  await consumer.kernel.conversations.submitInput(conv.id, 'Inspect reviewer-kit')
  await consumer.kernel.conversations.waitForIdle(conv.id)

  assert.equal(toolOutputs.length, 2)
  const rootSkillOutput = toolOutputs[0]!
  assert.ok(rootSkillOutput.includes('<skill_files>'))
  assert.ok(rootSkillOutput.includes('helmx/kit.json'))
  assert.ok(rootSkillOutput.includes('helmx/plugins/calc-kit-plug/ ('))
  assert.ok(rootSkillOutput.includes('pass path to load_skill to list'))
  assert.equal(rootSkillOutput.includes('dist-client/manifest.json'), false, 'nested bundle files must be collapsed at root level')

  const expandedDirOutput = toolOutputs[1]!
  assert.ok(expandedDirOutput.includes('<skill_files prefix="helmx/plugins/calc-kit-plug/">'))
  assert.ok(expandedDirOutput.includes('plugin.json'))
  assert.ok(expandedDirOutput.includes('index.mjs'))
  assert.ok(expandedDirOutput.includes('dist-client/'))

  // 2c. Install embedded standalone bundle plugin + sync profile/template + record baseline
  const installOnConsumer = await consumer.call<{ summary: { id: string; enabled: boolean } }>(
    'POST',
    '/api/plugins/install',
    { source: kitBefore.plugins[0]!.resolvedPath!, enable: true },
  )
  assert.equal(installOnConsumer.status, 200, `consumer plugin install failed: ${installOnConsumer.raw}`)
  assert.equal(installOnConsumer.body.summary.id, 'calc-kit-plug')
  assert.equal(installOnConsumer.body.summary.enabled, true)

  const actionRes = await consumer.call<{ result: number }>('POST', '/api/actions/calc-kit-plug/double', {
    input: { value: 21 },
  })
  assert.equal(actionRes.status, 200, `bundled plugin action failed: ${actionRes.raw}`)
  assert.equal(actionRes.body.result, 42)

  const clientRes = await consumer.call<string>('GET', '/api/plugins/calc-kit-plug/client.mjs?module=index.tsx')
  assert.equal(clientRes.status, 200, `bundled plugin prebuilt client failed: ${clientRes.raw}`)
  assert.ok(clientRes.raw.includes('kit-panel-ready'))

  const upstreamProfile = kitBefore.profiles[0]!.upstream!
  const consumerProfileRes = await consumer.call('POST', '/api/profiles', {
    ...upstreamProfile,
    cwd: join(workDir, 'consumer-workspace'),
  })
  assert.equal(consumerProfileRes.status, 201, `consumer profile create failed: ${consumerProfileRes.raw}`)

  const upstreamTemplate = kitBefore.templates[0]!.upstream!
  const consumerTemplateRes = await consumer.call('PUT', `/api/templates/${upstreamTemplate.id}`, {
    label: upstreamTemplate.label,
    prompt: upstreamTemplate.prompt,
  })
  assert.equal(consumerTemplateRes.status, 200, `consumer template save failed: ${consumerTemplateRes.raw}`)

  const recordRes = await consumer.call<{ ok: boolean; skillId: string }>(
    'POST',
    ACTION_RECORD,
    { input: { id: 'reviewer-kit' } },
  )
  assert.equal(recordRes.status, 200, `record kit failed: ${recordRes.raw}`)
  assert.equal(recordRes.body.ok, true)
  assert.equal(recordRes.body.skillId, 'reviewer-kit')

  // 2d. builtin:skill-kits.status converges to up_to_date
  const kitsAfter = await consumer.call<SkillKitsStatusResponse>('POST', ACTION_STATUS, { input: {} })
  assert.equal(kitsAfter.status, 200)
  assert.equal(kitsAfter.body.kits.length, 1)
  const kitAfter = kitsAfter.body.kits[0]!
  assert.equal(kitAfter.status, 'up_to_date')
  assert.equal(kitAfter.profiles[0]?.status, 'up_to_date')
  assert.equal(kitAfter.templates[0]?.status, 'up_to_date')
  assert.equal(kitAfter.plugins[0]?.status, 'installed')
  assert.equal(kitAfter.plugins[0]?.enabled, true)
})
