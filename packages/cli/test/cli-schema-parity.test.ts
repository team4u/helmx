/**
 * Automated `@helmx/protocol` `REQUEST_SCHEMAS` <-> `@helmx/cli` `coreCommands()` bidirectional parity guard
 * and profile/plugin flag parity tests.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { REQUEST_SCHEMAS } from '@helmx/protocol'
import { coreCommands, type CommandSpec } from '../src/commands/index.js'
import {
  makeCliEnv,
  makePluginSummary,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

interface SchemaCliMapping {
  /** Target static CLI command path in `coreCommands()`. */
  command: readonly string[]
  /** Explicit `schemaProperty -> cliFlagName` aliases when CLI flag differs from `camelToKebab(prop)`. */
  aliases?: Readonly<Record<string, string>>
  /** Schema properties supplied via the command's positional argument syntax (`prop -> token in cmd.positional`). */
  positionals?: Readonly<Record<string, string>>
  /** Justified schema-only / non-flag fields (`prop -> reason`); fails if field is removed or gains a CLI flag. */
  exempt?: Readonly<Record<string, string>>
}

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)
}

function extractSchemaPropertyNames(schema: unknown): string[] {
  if (schema === null || typeof schema !== 'object') return []
  const props = (schema as { properties?: unknown }).properties
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return []
  return Object.keys(props as Record<string, unknown>)
}

/**
 * Bidirectional parity validator between `@helmx/protocol` `REQUEST_SCHEMAS` and `@helmx/cli` `coreCommands()`:
 * - Forward: every schema and every property in each mapped schema must have a verified CLI flag/positional or explicit exemption.
 * - Reverse: rejects stale schema entries, stale aliases/positionals, and stale exemptions (removed field or now has a CLI flag).
 */
function collectSchemaCliParityErrors(
  schemas: Readonly<Record<string, unknown>>,
  commands: readonly CommandSpec[],
  mappings: Readonly<Record<string, SchemaCliMapping>>,
  nonCoreSchemas: Readonly<Record<string, string>>,
): string[] {
  const errors: string[] = []
  const commandByPath = new Map(commands.map((cmd) => [cmd.path.join(' '), cmd] as const))
  const schemaNames = new Set(Object.keys(schemas))

  for (const schemaName of schemaNames) {
    const inMappings = Object.prototype.hasOwnProperty.call(mappings, schemaName)
    const inNonCore = Object.prototype.hasOwnProperty.call(nonCoreSchemas, schemaName)
    if (!inMappings && !inNonCore) {
      errors.push(`schema "${schemaName}" is missing from SCHEMA_CLI_MAPPINGS and NON_CORE_CLI_SCHEMAS`)
    } else if (inMappings && inNonCore) {
      errors.push(`schema "${schemaName}" cannot appear in both SCHEMA_CLI_MAPPINGS and NON_CORE_CLI_SCHEMAS`)
    }
  }

  for (const [schemaName, reason] of Object.entries(nonCoreSchemas)) {
    if (!schemaNames.has(schemaName)) {
      errors.push(`stale NON_CORE_CLI_SCHEMAS entry "${schemaName}" no longer exists in REQUEST_SCHEMAS`)
    }
    if (reason.trim() === '') {
      errors.push(`NON_CORE_CLI_SCHEMAS["${schemaName}"] must provide a non-empty justification`)
    }
  }

  for (const [schemaName, mapping] of Object.entries(mappings)) {
    if (!schemaNames.has(schemaName)) {
      errors.push(`stale SCHEMA_CLI_MAPPINGS entry "${schemaName}" no longer exists in REQUEST_SCHEMAS`)
      continue
    }
    const cmdPath = mapping.command.join(' ')
    const cmd = commandByPath.get(cmdPath)
    if (cmd === undefined) {
      errors.push(`schema "${schemaName}" maps to unknown CLI command "helmx ${cmdPath}"`)
      continue
    }
    const flagNames = new Set((cmd.flags ?? []).map((f) => f.name))
    const props = extractSchemaPropertyNames(schemas[schemaName])
    const propSet = new Set(props)
    if (props.length === 0) {
      errors.push(`schema "${schemaName}" has no inspectable object properties`)
      continue
    }

    const aliases = mapping.aliases ?? {}
    const positionals = mapping.positionals ?? {}
    const exempt = mapping.exempt ?? {}

    for (const [prop, flag] of Object.entries(aliases)) {
      if (!propSet.has(prop)) {
        errors.push(`stale alias "${schemaName}.${prop} -> --${flag}": property does not exist in schema`)
      }
      if (!flagNames.has(flag)) {
        errors.push(`invalid alias "${schemaName}.${prop} -> --${flag}": flag does not exist on "helmx ${cmdPath}"`)
      }
      if (flag === camelToKebab(prop)) {
        errors.push(`redundant alias "${schemaName}.${prop} -> --${flag}": matches automatic camelCase->kebab-case`)
      }
      if (Object.prototype.hasOwnProperty.call(positionals, prop) || Object.prototype.hasOwnProperty.call(exempt, prop)) {
        errors.push(`duplicate mapping for "${schemaName}.${prop}": listed in aliases as well as positionals/exempt`)
      }
    }

    for (const [prop, token] of Object.entries(positionals)) {
      if (!propSet.has(prop)) {
        errors.push(`stale positional "${schemaName}.${prop}": property does not exist in schema`)
      }
      if (token.trim() === '' || cmd.positional === undefined || !cmd.positional.includes(token)) {
        errors.push(`invalid positional "${schemaName}.${prop}": token "${token}" not found in "helmx ${cmdPath}" positional "${cmd.positional ?? '(none)'}"`)
      }
      if (Object.prototype.hasOwnProperty.call(exempt, prop)) {
        errors.push(`duplicate mapping for "${schemaName}.${prop}": listed in both positionals and exempt`)
      }
    }

    for (const [prop, reason] of Object.entries(exempt)) {
      if (reason.trim() === '') {
        errors.push(`empty exemption reason for "${schemaName}.${prop}"`)
      }
      if (!propSet.has(prop)) {
        errors.push(`stale exemption "${schemaName}.${prop}": property no longer exists in schema`)
        continue
      }
      const kebab = camelToKebab(prop)
      if (flagNames.has(kebab)) {
        errors.push(`stale exemption "${schemaName}.${prop}": matching CLI flag "--${kebab}" now exists on "helmx ${cmdPath}"`)
      }
    }

    for (const prop of props) {
      const kebab = camelToKebab(prop)
      const covered =
        flagNames.has(kebab) ||
        Object.prototype.hasOwnProperty.call(aliases, prop) ||
        Object.prototype.hasOwnProperty.call(positionals, prop) ||
        Object.prototype.hasOwnProperty.call(exempt, prop)
      if (!covered) {
        errors.push(
          `undocumented schema field "${schemaName}.${prop}": no "--${kebab}" flag, alias, positional, or exemption on "helmx ${cmdPath}"`,
        )
      }
    }
  }

  return errors
}

const SCHEMA_CLI_MAPPINGS: Readonly<Record<string, SchemaCliMapping>> = {
  conversationInit: {
    command: ['conversations', 'create'],
    aliases: { nodeId: 'node' },
  },
  conversationPatch: {
    command: ['conversations', 'update'],
    aliases: { nodeId: 'node', thinkingLevel: 'thinking' },
  },
  conversationRuntimeModel: {
    command: ['conversations', 'runtime-model'],
    aliases: { thinkingLevel: 'thinking' },
  },
  conversationInput: {
    command: ['send'],
    aliases: { attachments: 'attach', replaceFromEntryId: 'replace-from', thinkingLevel: 'thinking' },
    positionals: { text: '[text]' },
  },
  askAnswer: {
    command: ['asks', 'answer'],
  },
  conversationReset: {
    command: ['conversations', 'reset'],
  },
  conversationCompact: {
    command: ['conversations', 'compact'],
  },
  conversationFork: {
    command: ['conversations', 'fork'],
  },
  conversationWithdraw: {
    command: ['conversations', 'withdraw'],
  },
  conversationPromote: {
    command: ['conversations', 'promote'],
  },
  conversationBulkDelete: {
    command: ['conversations', 'delete'],
    positionals: { ids: '[id...]' },
  },
  conversationSearchQuery: {
    command: ['search'],
    aliases: { conversationId: 'conversation', profileId: 'profile', topLevelOnly: 'top-level' },
    positionals: { q: '<query>' },
  },
  omniboxSearchQuery: {
    command: ['omnibox', 'search'],
    aliases: {
      conversationId: 'conversation',
      pluginId: 'plugin',
      screenId: 'screen',
      profileId: 'profile',
      entityId: 'entity',
    },
    positionals: { q: '<query>' },
  },
  omniboxSuggestQuery: {
    command: ['omnibox', 'suggest'],
    aliases: {
      conversationId: 'conversation',
      pluginId: 'plugin',
      screenId: 'screen',
      profileId: 'profile',
      entityId: 'entity',
    },
  },
  conversationListQuery: {
    command: ['conversations', 'list'],
    aliases: { profileId: 'profile', parentConversationId: 'parent', topLevelOnly: 'top-level', nodeId: 'node' },
  },
  profileCreate: {
    command: ['profiles', 'create'],
    aliases: { nodeId: 'node', thinkingLevel: 'thinking' },
    positionals: { id: '[id]' },
    exempt: {
      managedByPlugin: 'Plugin-managed ownership marker set by plugin registration (also accepted via --input JSON).',
    },
  },
  profileUpdate: {
    command: ['profiles', 'update'],
    aliases: { nodeId: 'node', thinkingLevel: 'thinking' },
    positionals: { id: '<id>' },
    exempt: {
      managedByPlugin: 'Plugin-managed ownership marker set by plugin registration (also accepted via --input JSON).',
    },
  },
  skillSave: {
    command: ['skills', 'save'],
  },
  skillKitRecord: {
    command: ['skills', 'kits-record'],
    aliases: { nodeId: 'node', profiles: 'profile', templates: 'template', plugins: 'plugin' },
  },
  skillKitExport: {
    command: ['skills', 'export-kit'],
    aliases: {
      profiles: 'profile',
      includeReferencedSkills: 'with-skills',
      templates: 'template',
      plugins: 'plugin',
    },
  },
  templateSave: {
    command: ['templates', 'save'],
    aliases: { thinkingLevel: 'thinking' },
  },
  uiPreferencesPut: {
    command: ['preferences', 'ui'],
    aliases: { sidebarViews: 'input' },
  },
  providersPut: {
    command: ['providers', 'set'],
    aliases: { providers: 'input' },
  },
  credentialPut: {
    command: ['credentials', 'set'],
  },
  pluginConfigPut: {
    command: ['plugins', 'config'],
    aliases: { values: 'input' },
  },
  pluginInstall: {
    command: ['plugins', 'install'],
    positionals: { source: '<source>' },
  },
  pluginDisable: {
    command: ['plugins', 'disable'],
  },
  pluginUpdate: {
    command: ['plugins', 'update'],
  },
  pluginDoctor: {
    command: ['plugins', 'doctor'],
  },
  modelsDefaultPut: {
    command: ['models', 'default'],
    aliases: {
      model: 'set',
      thinkingLevel: 'thinking',
      compactionModel: 'compaction',
      compactionThinkingLevel: 'compaction-thinking',
      modelThinkingLevel: 'model-thinking',
    },
    exempt: {
      modelThinkingLevels:
        'Bulk full-map replacement used by Web settings form; CLI updates individual entries via --model-thinking provider/model=level.',
    },
  },
  modelsFilterPut: {
    command: ['models', 'filter'],
    aliases: { disabledModels: 'disable' },
  },
  modelsRefresh: {
    command: ['models', 'refresh'],
  },
  authPassword: {
    command: ['login'],
  },
  nodeIssue: {
    command: ['nodes', 'issue'],
    aliases: { hubUrl: 'hub' },
    positionals: { nodeId: '<nodeId>' },
  },
  nodeUpgrade: {
    command: ['nodes', 'upgrade'],
    aliases: { targetVersion: 'version', registryUrl: 'registry' },
  },
  nodeForward: {
    command: ['nodes', 'forward'],
    positionals: {
      listenHost: '<[listenHost:]listenPort>',
      listenPort: '<[listenHost:]listenPort>',
      targetHost: '<[targetHost:]targetPort>',
      targetPort: '<[targetHost:]targetPort>',
    },
  },
  envExec: {
    command: ['env', 'exec'],
    aliases: { nodeId: 'node', conversationId: 'current', timeoutMs: 'timeout' },
    positionals: { command: '<command...>' },
    exempt: {
      env: 'Environment overrides are passed inline in the remote shell command or via helmx api POST /api/env/exec.',
    },
  },
}

const NON_CORE_CLI_SCHEMAS: Readonly<Record<string, string>> = {
  profileStarter: 'Nested item sub-schema inside profileCreate/profileUpdate.starters (not a standalone HTTP body).',
  actionInvoke: 'Dispatched via dynamic plugin action CLI commands (POST /api/actions/:pluginId/:actionId), not static coreCommands().',
}

test('REQUEST_SCHEMAS <-> coreCommands() parity guard: bidirectional coverage with zero stale mappings or exemptions', () => {
  const errors = collectSchemaCliParityErrors(
    REQUEST_SCHEMAS,
    coreCommands(),
    SCHEMA_CLI_MAPPINGS,
    NON_CORE_CLI_SCHEMAS,
  )
  assert.deepEqual(errors, [], `Schema <-> CLI contract parity drift detected:\n${errors.join('\n')}`)
})

test('REQUEST_SCHEMAS <-> coreCommands() parity guard self-test: catches both undocumented fields and stale exemptions/schemas', () => {
  const sampleCmds: CommandSpec[] = [
    {
      path: ['demo', 'run'],
      description: 'demo',
      positional: '<target>',
      flags: [
        { name: 'alpha-flag', type: 'string' },
        { name: 'short', type: 'string' },
      ],
      async run() {},
    },
  ]

  // 1. Undocumented new property on a mapped schema fails
  const missingFieldErrors = collectSchemaCliParityErrors(
    { demoBody: { properties: { alphaFlag: {}, undocumentedField: {} } } },
    sampleCmds,
    { demoBody: { command: ['demo', 'run'] } },
    {},
  )
  assert.ok(
    missingFieldErrors.some((e) => e.includes('undocumented schema field "demoBody.undocumentedField"')),
    `expected undocumented field error, got: ${missingFieldErrors.join('; ')}`,
  )

  // 2. Stale exemption for a removed schema property fails
  const removedExemptErrors = collectSchemaCliParityErrors(
    { demoBody: { properties: { alphaFlag: {} } } },
    sampleCmds,
    { demoBody: { command: ['demo', 'run'], exempt: { ghostField: 'removed from schema' } } },
    {},
  )
  assert.ok(
    removedExemptErrors.some((e) => e.includes('stale exemption "demoBody.ghostField"')),
    `expected stale removed exemption error, got: ${removedExemptErrors.join('; ')}`,
  )

  // 3. Stale exemption for a property that now has a matching CLI flag fails
  const coveredExemptErrors = collectSchemaCliParityErrors(
    { demoBody: { properties: { alphaFlag: {} } } },
    sampleCmds,
    { demoBody: { command: ['demo', 'run'], exempt: { alphaFlag: 'now has --alpha-flag' } } },
    {},
  )
  assert.ok(
    coveredExemptErrors.some((e) => e.includes('stale exemption "demoBody.alphaFlag"') && e.includes('--alpha-flag')),
    `expected stale covered exemption error, got: ${coveredExemptErrors.join('; ')}`,
  )

  // 4. Unmapped brand-new schema and stale schema mapping both fail
  const schemaDriftErrors = collectSchemaCliParityErrors(
    { demoBody: { properties: { alphaFlag: {} } }, brandNewSchema: { properties: { x: {} } } },
    sampleCmds,
    {
      demoBody: { command: ['demo', 'run'] },
      removedSchema: { command: ['demo', 'run'] },
    },
    {},
  )
  assert.ok(
    schemaDriftErrors.some((e) => e.includes('schema "brandNewSchema" is missing')),
    `expected unmapped schema error, got: ${schemaDriftErrors.join('; ')}`,
  )
  assert.ok(
    schemaDriftErrors.some((e) => e.includes('stale SCHEMA_CLI_MAPPINGS entry "removedSchema"')),
    `expected stale schema mapping error, got: ${schemaDriftErrors.join('; ')}`,
  )

  // 5. Invalid alias (non-existent CLI flag) and invalid positional token fail
  const invalidAliasPosErrors = collectSchemaCliParityErrors(
    { demoBody: { properties: { beta: {}, target: {} } } },
    sampleCmds,
    {
      demoBody: {
        command: ['demo', 'run'],
        aliases: { beta: 'missing-flag' },
        positionals: { target: '<wrong-token>' },
      },
    },
    {},
  )
  assert.ok(
    invalidAliasPosErrors.some((e) => e.includes('invalid alias "demoBody.beta -> --missing-flag"')),
    `expected invalid alias error, got: ${invalidAliasPosErrors.join('; ')}`,
  )
  assert.ok(
    invalidAliasPosErrors.some((e) => e.includes('invalid positional "demoBody.target"')),
    `expected invalid positional error, got: ${invalidAliasPosErrors.join('; ')}`,
  )
})

test('coerceTags invalid JSON, profiles --system-file cwd resolution, and extra positional guards fail explicitly', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-extra-')
  const workDir = useTempDir(t, 'helmx-cli-cwd-')
  await fsp.mkdir(path.join(workDir, 'prompts'), { recursive: true })
  await fsp.writeFile(path.join(workDir, 'prompts', 'sys.md'), 'System from ctx.cwd\n', 'utf8')
  const hub = await startMockHub(
    {
      'POST /api/profiles': (body) => ({ status: 201, body }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  // coerceTags invalid JSON starting with `[` throws invalid_flag_value cleanly (no uncaught SyntaxError)
  const badTags = await runCliCaptured(
    ['conversations', 'create', '--tags', '[not valid json', '--json'],
    env,
    { cwd: workDir },
  )
  assert.equal(badTags.code, 1)
  assert.equal(parseCliError(badTags).code, 'invalid_flag_value')

  // profiles create --system-file resolves relative paths against ctx.cwd (not process.cwd())
  const created = await runCliCaptured(
    ['profiles', 'create', 'custom-p', '--system-file', 'prompts/sys.md', '--json'],
    env,
    { cwd: workDir },
  )
  assert.equal(created.code, 0, created.err)
  assert.equal((JSON.parse(created.out) as { system?: string }).system, 'System from ctx.cwd\n')

  // Commands rejecting unexpected positional arguments without contacting Hub
  const hitsBefore = hub.recorded.hits.length
  const extraPositionals = [
    ['models', 'list', 'extra'],
    ['models', 'providers', 'extra'],
    ['plugins', 'list', 'extra'],
    ['plugins', 'enable', 'p1', 'extra'],
    ['plugins', 'reload', 'p1', 'extra'],
    ['plugins', 'rescan', 'extra'],
    ['actions', 'list', 'extra'],
    ['artifacts', 'list', '7', 'extra'],
    ['artifacts', 'get', 'art-1', 'extra'],
    ['asks', 'list', 'extra'],
    ['nodes', 'list', 'extra'],
    ['nodes', 'forwards', 'extra'],
    ['profiles', 'get', 'p1', 'extra'],
    ['profiles', 'delete', 'p1', 'extra'],
    ['providers', 'list', 'extra'],
    ['credentials', 'list', 'extra'],
    ['skills', 'list', 'extra'],
    ['skills', 'read', 'sk-1', 'extra'],
    ['skills', 'delete', 'sk-1', 'extra'],
    ['status', 'extra'],
    ['doctor', 'extra'],
    ['events', 'watch', 'extra'],
  ]
  for (const argv of extraPositionals) {
    const res = await runCliCaptured([...argv, '--json'], env, { cwd: workDir })
    assert.equal(res.code, 1, `expected extra positional rejection for ${argv.join(' ')}`)
    assert.equal(parseCliError(res).code, 'unexpected_positional', `wrong error code for ${argv.join(' ')}`)
  }
  assert.equal(hub.recorded.hits.length, hitsBefore)
})

test('profiles create/update --tags: accepts CSV and JSON arrays, preserves fields on GET-merge PUT, and rejects malformed JSON client-side', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-profile-tags-')
  const hub = await startMockHub(
    {
      'POST /api/profiles': (body) => ({ status: 201, body }),
      'GET /api/profiles/worker': () => ({
        body: { id: 'worker', name: 'Worker', nodeId: 'gpu-box', tags: ['old'], system: '# system' },
      }),
      'PUT /api/profiles/worker': (body) => ({ body }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  const createdCsv = await runCliCaptured(
    ['profiles', 'create', 'tagged', '--tags', 'alpha, beta', '--json'],
    env,
  )
  assert.equal(createdCsv.code, 0, createdCsv.err)
  assert.deepEqual(JSON.parse(createdCsv.out), { id: 'tagged', tags: ['alpha', 'beta'] })

  const updatedJson = await runCliCaptured(
    ['profiles', 'update', 'worker', '--tags', '["ops","canary"]', '--json'],
    env,
  )
  assert.equal(updatedJson.code, 0, updatedJson.err)
  assert.deepEqual(JSON.parse(updatedJson.out), {
    id: 'worker',
    name: 'Worker',
    nodeId: 'gpu-box',
    tags: ['ops', 'canary'],
  })

  const clearedTags = await runCliCaptured(
    ['profiles', 'update', 'worker', '--tags', '', '--json'],
    env,
  )
  assert.equal(clearedTags.code, 0, clearedTags.err)
  assert.deepEqual((JSON.parse(clearedTags.out) as { tags?: string[] }).tags, [])

  const hitsBeforeBad = hub.recorded.hits.length
  const badTags = await runCliCaptured(
    ['profiles', 'update', 'worker', '--tags', '[bad-json', '--json'],
    env,
  )
  assert.equal(badTags.code, 1)
  assert.equal(parseCliError(badTags).code, 'invalid_flag_value')
  assert.equal(hub.recorded.hits.length, hitsBeforeBad, 'invalid --tags must reject before contacting Hub')
})

test('plugins enable & plugins config optional --input parity', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-plugin-enable-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/ext%3Ademo/enable': () => ({
        body: [makePluginSummary({ id: 'ext:demo', name: 'Demo', enabled: true })],
      }),
      'GET /api/plugins/ext%3Ademo/config': () => ({
        body: { values: { mode: 'fast' }, schema: {} },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const en = await runCliCaptured(['plugins', 'enable', 'ext:demo', '--json'], env)
  assert.equal(en.code, 0, en.err)
  assert.equal(hub.recorded.hits[0]?.method, 'POST')
  assert.equal(hub.recorded.hits[0]?.path, '/api/plugins/ext%3Ademo/enable')
  assert.equal(hub.recorded.hits[0]?.body, undefined)

  // Shared `plugins config` read mode works without `--input`
  const cfgRead = await runCliCaptured(['plugins', 'config', 'ext:demo', '--json'], env)
  assert.equal(cfgRead.code, 0, cfgRead.err)
  assert.deepEqual(JSON.parse(cfgRead.out), { values: { mode: 'fast' }, schema: {} })
  assert.equal(hub.recorded.hits[1]?.method, 'GET')
})

test('conversations runtime-model CLI: forwards set/clear payloads, supports --current, and rejects conflicting/missing flags client-side', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-runtime-model-')
  const hub = await startMockHub(
    {
      'PUT /api/conversations/7/runtime-model': (body) => ({
        body: { id: 7, model: (body as { model?: string }).model ?? 'faux/base', runtimeModelOverride: !(body as { clear?: boolean }).clear },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' })

  const setRes = await runCliCaptured(
    ['conversations', 'runtime-model', '7', '--model', 'tier/deep', '--thinking', 'high', '--reset-on-run-end', '--json'],
    env,
  )
  assert.equal(setRes.code, 0, setRes.err)
  assert.deepEqual(hub.recorded.hits[0]?.body, {
    model: 'tier/deep',
    thinkingLevel: 'high',
    resetOnRunEnd: true,
  })

  const clearRes = await runCliCaptured(['conversations', 'runtime-model', '--current', '--clear', '--json'], env)
  assert.equal(clearRes.code, 0, clearRes.err)
  assert.deepEqual(hub.recorded.hits[1]?.body, { clear: true })

  const hitsBeforeBad = hub.recorded.hits.length
  const badCases: Array<{ argv: string[]; code: string }> = [
    { argv: ['conversations', 'runtime-model', '7'], code: 'missing_required_flag' },
    { argv: ['conversations', 'runtime-model', '7', '--clear', '--model', 'faux/alt'], code: 'conflicting_flags' },
    { argv: ['conversations', 'runtime-model', '7', '--clear', '--thinking', 'high'], code: 'conflicting_flags' },
    { argv: ['conversations', 'runtime-model', '7', '--clear', '--reset-on-run-end'], code: 'conflicting_flags' },
    { argv: ['conversations', 'runtime-model', '7', '--model', 'invalid'], code: 'invalid_flag_value' },
    { argv: ['conversations', 'runtime-model', '7', '--current', '--clear'], code: 'conflicting_flags' },
  ]
  for (const tc of badCases) {
    const res = await runCliCaptured([...tc.argv, '--json'], env)
    assert.equal(res.code, 1, `expected failure for ${tc.argv.join(' ')}`)
    assert.equal(parseCliError(res).code, tc.code, `wrong error code for ${tc.argv.join(' ')}`)
  }
  assert.equal(hub.recorded.hits.length, hitsBeforeBad)
})

test('file-backed flags (--system-file, --skill-md-file, --references-file) share one failure code set and resolve ~ against the env', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-file-flags-')
  const workDir = useTempDir(t, 'helmx-cli-file-flags-cwd-')
  await fsp.mkdir(path.join(workDir, 'prompts'), { recursive: true })
  await fsp.writeFile(path.join(workDir, 'refs.json'), JSON.stringify([{ kind: 'file', path: '/x' }]), 'utf8')
  const homeDir = useTempDir(t, 'helmx-cli-file-flags-home-')
  await fsp.writeFile(path.join(homeDir, 'home-sys.md'), 'System from home\n', 'utf8')
  const hub = await startMockHub(
    {
      'POST /api/profiles': (body) => ({ status: 201, body }),
      'PUT /api/skills/my-skill': (body) => ({ body }),
      'POST /api/conversations/7/input': (body) => ({ body: { entryId: 1, ...((body as Record<string, unknown>) ?? {}) } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = { ...makeCliEnv(hub.url, dataDir), HOME: homeDir }

  // Text and JSON file flags fail with the same granular codes before any Hub contact: not found / not a regular file.
  const hitsBefore = hub.recorded.hits.length
  const badCases: Array<{ argv: string[]; code: string }> = [
    { argv: ['profiles', 'create', 'p', '--system-file', 'missing.md'], code: 'flag_file_not_found' },
    { argv: ['profiles', 'create', 'p', '--system-file', 'prompts'], code: 'flag_not_a_file' },
    { argv: ['skills', 'save', 'my-skill', '--skill-md-file', 'missing.md'], code: 'flag_file_not_found' },
    { argv: ['skills', 'save', 'my-skill', '--skill-md-file', 'prompts'], code: 'flag_not_a_file' },
    { argv: ['send', '7', 'hi', '--references-file', 'missing.json'], code: 'flag_file_not_found' },
    { argv: ['send', '7', 'hi', '--references-file', 'prompts'], code: 'flag_not_a_file' },
  ]
  for (const tc of badCases) {
    const res = await runCliCaptured([...tc.argv, '--json'], env, { cwd: workDir })
    assert.equal(res.code, 1, `expected failure for ${tc.argv.join(' ')}`)
    const err = parseCliError(res)
    assert.equal(err.code, tc.code, `wrong error code for ${tc.argv.join(' ')}: ${err.message}`)
  }
  assert.equal(hub.recorded.hits.length, hitsBefore, 'file-flag failures must happen before any Hub request')

  // `~` expands through the injected env for text flags too (previously only JSON file flags expanded it).
  const fromHome = await runCliCaptured(['profiles', 'create', 'home-p', '--system-file', '~/home-sys.md', '--json'], env, { cwd: workDir })
  assert.equal(fromHome.code, 0, fromHome.err)
  assert.equal((JSON.parse(fromHome.out) as { system?: string }).system, 'System from home\n')
})
