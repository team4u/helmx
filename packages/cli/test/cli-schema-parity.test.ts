/**
 * Automated `@helmx/protocol` `REQUEST_SCHEMAS` <-> `@helmx/cli` `coreCommands()` bidirectional parity guard
 * and profile/plugin/runtime-model/file-flag parity tests.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { REQUEST_SCHEMAS, type ConversationTreeQueryResult } from '@helmx/protocol'
import { coreCommands, type CommandSpec } from '../src/commands/index.js'
import { makePluginSummary, openMockHubCli, useTempDir } from './helpers/cli-harness.js'

interface SchemaCliMapping {
  command: readonly string[]
  aliases?: Readonly<Record<string, string>>
  positionals?: Readonly<Record<string, string>>
  exempt?: Readonly<Record<string, string>>
}

const camelToKebab = (name: string) => name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)
const hasOwn = (obj: object, k: string) => Object.prototype.hasOwnProperty.call(obj, k)

function extractSchemaPropertyNames(schema: unknown): string[] {
  const props = schema && typeof schema === 'object' ? (schema as { properties?: unknown }).properties : null
  return props && typeof props === 'object' && !Array.isArray(props) ? Object.keys(props as Record<string, unknown>) : []
}

function collectSchemaCliParityErrors(
  schemas: Readonly<Record<string, unknown>>,
  commands: readonly CommandSpec[],
  mappings: Readonly<Record<string, SchemaCliMapping>>,
  nonCoreSchemas: Readonly<Record<string, string>>,
): string[] {
  const errors: string[] = []
  const commandByPath = new Map(commands.map((cmd) => [cmd.path.join(' '), cmd] as const))
  const schemaNames = new Set(Object.keys(schemas))

  for (const name of schemaNames) {
    const inM = hasOwn(mappings, name)
    const inN = hasOwn(nonCoreSchemas, name)
    if (!inM && !inN) errors.push(`schema "${name}" is missing from SCHEMA_CLI_MAPPINGS and NON_CORE_CLI_SCHEMAS`)
    else if (inM && inN) errors.push(`schema "${name}" cannot appear in both SCHEMA_CLI_MAPPINGS and NON_CORE_CLI_SCHEMAS`)
  }
  for (const [name, reason] of Object.entries(nonCoreSchemas)) {
    if (!schemaNames.has(name)) errors.push(`stale NON_CORE_CLI_SCHEMAS entry "${name}" no longer exists in REQUEST_SCHEMAS`)
    if (reason.trim() === '') errors.push(`NON_CORE_CLI_SCHEMAS["${name}"] must provide a non-empty justification`)
  }
  for (const [name, mapping] of Object.entries(mappings)) {
    if (!schemaNames.has(name)) { errors.push(`stale SCHEMA_CLI_MAPPINGS entry "${name}" no longer exists in REQUEST_SCHEMAS`); continue }
    const cmdPath = mapping.command.join(' ')
    const cmd = commandByPath.get(cmdPath)
    if (!cmd) { errors.push(`schema "${name}" maps to unknown CLI command "helmx ${cmdPath}"`); continue }
    const flagNames = new Set((cmd.flags ?? []).map((f) => f.name))
    const props = extractSchemaPropertyNames(schemas[name])
    const propSet = new Set(props)
    if (props.length === 0) { errors.push(`schema "${name}" has no inspectable object properties`); continue }
    const aliases = mapping.aliases ?? {}
    const positionals = mapping.positionals ?? {}
    const exempt = mapping.exempt ?? {}

    for (const [prop, flag] of Object.entries(aliases)) {
      if (!propSet.has(prop)) errors.push(`stale alias "${name}.${prop} -> --${flag}": property does not exist in schema`)
      if (!flagNames.has(flag)) errors.push(`invalid alias "${name}.${prop} -> --${flag}": flag does not exist on "helmx ${cmdPath}"`)
      if (flag === camelToKebab(prop)) errors.push(`redundant alias "${name}.${prop} -> --${flag}": matches automatic camelCase->kebab-case`)
      if (hasOwn(positionals, prop) || hasOwn(exempt, prop)) errors.push(`duplicate mapping for "${name}.${prop}": listed in aliases as well as positionals/exempt`)
    }
    for (const [prop, token] of Object.entries(positionals)) {
      if (!propSet.has(prop)) errors.push(`stale positional "${name}.${prop}": property does not exist in schema`)
      if (token.trim() === '' || !cmd.positional?.includes(token)) errors.push(`invalid positional "${name}.${prop}": token "${token}" not found in "helmx ${cmdPath}" positional "${cmd.positional ?? '(none)'}"`)
      if (hasOwn(exempt, prop)) errors.push(`duplicate mapping for "${name}.${prop}": listed in both positionals and exempt`)
    }
    for (const [prop, reason] of Object.entries(exempt)) {
      if (reason.trim() === '') errors.push(`empty exemption reason for "${name}.${prop}"`)
      if (!propSet.has(prop)) { errors.push(`stale exemption "${name}.${prop}": property no longer exists in schema`); continue }
      const kebab = camelToKebab(prop)
      if (flagNames.has(kebab)) errors.push(`stale exemption "${name}.${prop}": matching CLI flag "--${kebab}" now exists on "helmx ${cmdPath}"`)
    }
    for (const prop of props) {
      const kebab = camelToKebab(prop)
      if (!flagNames.has(kebab) && !hasOwn(aliases, prop) && !hasOwn(positionals, prop) && !hasOwn(exempt, prop)) {
        errors.push(`undocumented schema field "${name}.${prop}": no "--${kebab}" flag, alias, positional, or exemption on "helmx ${cmdPath}"`)
      }
    }
  }
  return errors
}

const OMNIBOX_ALIASES = { conversationId: 'conversation', pluginId: 'plugin', screenId: 'screen', profileId: 'profile', entityId: 'entity' } as const
const PROFILE_EXEMPT = { managedByPlugin: 'Plugin-managed ownership marker set by plugin registration (also accepted via --input JSON).' } as const

const SCHEMA_CLI_MAPPINGS: Readonly<Record<string, SchemaCliMapping>> = {
  conversationInit: { command: ['conversations', 'create'], aliases: { nodeId: 'node' } },
  conversationPatch: { command: ['conversations', 'update'], aliases: { nodeId: 'node', thinkingLevel: 'thinking' } },
  conversationRuntimeModel: { command: ['conversations', 'runtime-model'], aliases: { thinkingLevel: 'thinking' } },
  conversationGrep: { command: ['conversations', 'grep'], positionals: { conversationIds: '[id...]' } },
  conversationRewrite: { command: ['conversations', 'rewrite'], aliases: { attachments: 'attach', thinkingLevel: 'thinking' } },
  conversationInput: { command: ['send'], aliases: { attachments: 'attach', thinkingLevel: 'thinking' }, positionals: { text: '[text]' } },
  askAnswer: { command: ['asks', 'answer'] },
  conversationReset: { command: ['conversations', 'reset'] },
  conversationCompact: { command: ['conversations', 'compact'] },
  conversationFork: { command: ['conversations', 'fork'] },
  conversationWithdraw: { command: ['conversations', 'withdraw'] },
  conversationPromote: { command: ['conversations', 'promote'] },
  conversationQueuedInput: { command: ['conversations', 'queued-input'] },
  conversationBulkDelete: { command: ['conversations', 'delete'], positionals: { ids: '[id...]' } },
  conversationSearchQuery: { command: ['search'], aliases: { conversationId: 'conversation', profileId: 'profile', topLevelOnly: 'top-level' }, positionals: { q: '<query>' } },
  omniboxSearchQuery: { command: ['omnibox', 'search'], aliases: OMNIBOX_ALIASES, positionals: { q: '<query>' } },
  omniboxSuggestQuery: { command: ['omnibox', 'suggest'], aliases: OMNIBOX_ALIASES },
  conversationListQuery: { command: ['conversations', 'list'], aliases: { profileId: 'profile', parentConversationId: 'parent', nodeId: 'node' } },
  profileCreate: { command: ['profiles', 'create'], aliases: { nodeId: 'node', thinkingLevel: 'thinking' }, positionals: { id: '[id]' }, exempt: PROFILE_EXEMPT },
  profileUpdate: { command: ['profiles', 'update'], aliases: { nodeId: 'node', thinkingLevel: 'thinking' }, positionals: { id: '<id>' }, exempt: PROFILE_EXEMPT },
  skillSave: { command: ['skills', 'save'] },
  templateSave: { command: ['templates', 'save'], aliases: { thinkingLevel: 'thinking' } },
  uiPreferencesPut: { command: ['preferences', 'ui'], aliases: { sidebarViews: 'input', expected: 'input' } },
  providersPut: { command: ['providers', 'set'], aliases: { providers: 'input' } },
  credentialPut: { command: ['credentials', 'set'] },
  pluginConfigPut: { command: ['plugins', 'config'], aliases: { values: 'input' } },
  pluginInstall: { command: ['plugins', 'install'], positionals: { source: '<source>' } },
  pluginDisable: { command: ['plugins', 'disable'] },
  pluginUpdate: { command: ['plugins', 'update'] },
  pluginDoctor: { command: ['plugins', 'doctor'] },
  modelsDefaultPut: {
    command: ['models', 'default'],
    aliases: { model: 'set', thinkingLevel: 'thinking', compactionModel: 'compaction', compactionThinkingLevel: 'compaction-thinking', modelThinkingLevel: 'model-thinking' },
    exempt: { modelThinkingLevels: 'Bulk full-map replacement used by Web settings form; CLI updates individual entries via --model-thinking provider/model=level.' },
  },
  modelsFilterPut: { command: ['models', 'filter'], aliases: { disabledModels: 'disable' } },
  modelsRefresh: { command: ['models', 'refresh'] },
  modelsTest: { command: ['models', 'test'], positionals: { provider: '<provider>' } },
  authPassword: { command: ['login'] },
  nodeIssue: { command: ['nodes', 'issue'], aliases: { hubUrl: 'hub' }, positionals: { nodeId: '<nodeId>' } },
  nodeUpgrade: { command: ['nodes', 'upgrade'], aliases: { targetVersion: 'version', registryUrl: 'registry' } },
  nodeForward: { command: ['nodes', 'forward'], positionals: { listenHost: '<[listenHost:]listenPort>', listenPort: '<[listenHost:]listenPort>', targetHost: '<[targetHost:]targetPort>', targetPort: '<[targetHost:]targetPort>' } },
  envExec: { command: ['env', 'exec'], aliases: { nodeId: 'node', conversationId: 'current', timeoutMs: 'timeout' }, positionals: { command: '<command...>' }, exempt: { env: 'Environment overrides are passed inline in the remote shell command or via helmx api POST /api/env/exec.' } },
}

const NON_CORE_CLI_SCHEMAS: Readonly<Record<string, string>> = {
  profileStarter: 'Nested item sub-schema inside profileCreate/profileUpdate.starters (not a standalone HTTP body).',
  actionInvoke: 'Dispatched via dynamic plugin action CLI commands (POST /api/actions/:pluginId/:actionId), not static coreCommands().',
}

test('conversation query CLI forwards overview filters and translates --current into a row anchor', async (t) => {
  const result = {
    bootId: 'test', seq: 17, rowsRevision: 'rows', counts: { all: 0, quiet: 0, needs_attention: 0, unread_done: 0, running: 0, archived: 0 },
    groups: [], page: null, coverage: { activity: 'native', tracking: 'unavailable', unavailableDirectories: [] },
    options: { profiles: [], nodes: [], projects: [], directories: [], hasUnspecifiedProject: false, sources: { human: 0, automated: 0, archived: 0 }, automatedNeedsAttention: 0 },
  } satisfies ConversationTreeQueryResult
  const selection = { ...result, page: { groupKey: 'flat', rows: [], startIndex: 5, selection: [
    { rowId: 42, bucket: 'quiet', descendantCount: 1, root: { id: 42, ownedBy: 'human', status: 'idle', pinned: false, unread: false, tags: [], stateChangeSeq: 3 } },
    { rowId: 43, bucket: 'quiet', descendantCount: 1 },
  ] } } satisfies ConversationTreeQueryResult
  const { json, ok, lastHit, fail, hits } = await openMockHubCli(t, { 'POST /api/conversations/query': body => ({
    body: (body as Record<string, unknown>).selectionOnly ? selection : result,
  }) })
  const args = ['conversations', 'query', '--group-by', 'node', '--node', 'local', '--q', '#42', '--limit', '5']
  const current = { extraEnv: { HELMX_CONVERSATION_ID: '42' } }
  assert.deepEqual(await json([...args, '--current'], current), result)
  assert.deepEqual(lastHit()?.body, { groupBy: 'node', nodeId: 'local', q: '#42', limit: 5, anchorRowId: 42 })
  await json([...args, '--group-key', 'flat', '--before', 'previous'])
  assert.deepEqual(lastHit()?.body, { groupBy: 'node', nodeId: 'local', q: '#42', limit: 5, groupKey: 'flat', before: 'previous' })
  assert.deepEqual(await json([...args, '--groups-only']), result)
  assert.deepEqual(lastHit()?.body, { groupBy: 'node', nodeId: 'local', q: '#42', limit: 5, groupsOnly: true })
  await json([...args, '--groups-only', '--include-options=false', '--metadata-offset', '256', '--metadata-revision', 'revision'])
  assert.deepEqual(lastHit()?.body, { groupBy: 'node', nodeId: 'local', q: '#42', limit: 5, groupsOnly: true, includeOptions: false, metadataOffset: 256, metadataRevision: 'revision' })
  const batch = [...args, '--group-key', 'flat', '--selection-only', '--rows-revision', 'rows', '--after', 'next']
  assert.deepEqual(await json(batch), selection)
  assert.deepEqual(lastHit()?.body, { groupBy: 'node', nodeId: 'local', q: '#42', limit: 5, groupKey: 'flat', selectionOnly: true, rowsRevision: 'rows', after: 'next' })
  const { out } = await ok(batch)
  assert.match(out, /#42 \[quiet\] human idle/)
  assert.match(out, /#43 \[quiet\] no selectable root/)
  const called = hits.length
  await fail([...args, '--selection-only'], 'invalid_flag_value')
  await fail([...args, '--selection-only', '--group-key', 'flat', '--current'], 'invalid_flag_value', current)
  await fail([...args, '--groups-only', '--metadata-offset', '256'], 'invalid_flag_value')
  await fail([...args, '--current', '--anchor-row-id', '42'], 'conflicting_flags', current)
  await fail([...args, '--groups-only', '--group-key', 'flat'], 'invalid_flag_value')
  await fail([...args, '--after', 'next'], 'invalid_flag_value')
  assert.equal(hits.length, called)
})

test('REQUEST_SCHEMAS <-> coreCommands() parity guard and self-test', () => {
  const errors = collectSchemaCliParityErrors(REQUEST_SCHEMAS, coreCommands(), SCHEMA_CLI_MAPPINGS, NON_CORE_CLI_SCHEMAS)
  assert.deepEqual(errors, [], `Schema <-> CLI contract parity drift detected:\n${errors.join('\n')}`)

  const sampleCmds: CommandSpec[] = [{
    path: ['demo', 'run'], description: 'demo', positional: '<target>',
    flags: [{ name: 'alpha-flag', type: 'string' }, { name: 'short', type: 'string' }],
    async run() {},
  }]
  const checks: Array<[Record<string, unknown>, Record<string, SchemaCliMapping>, string[]]> = [
    [{ demoBody: { properties: { alphaFlag: {}, undocumentedField: {} } } }, { demoBody: { command: ['demo', 'run'] } }, ['undocumented schema field "demoBody.undocumentedField"']],
    [{ demoBody: { properties: { alphaFlag: {} } } }, { demoBody: { command: ['demo', 'run'], exempt: { ghostField: 'removed' } } }, ['stale exemption "demoBody.ghostField"']],
    [{ demoBody: { properties: { alphaFlag: {} } } }, { demoBody: { command: ['demo', 'run'], exempt: { alphaFlag: 'now has flag' } } }, ['stale exemption "demoBody.alphaFlag"', '--alpha-flag']],
    [{ demoBody: { properties: { alphaFlag: {} } }, brandNewSchema: { properties: { x: {} } } }, { demoBody: { command: ['demo', 'run'] }, removedSchema: { command: ['demo', 'run'] } }, ['schema "brandNewSchema" is missing', 'stale SCHEMA_CLI_MAPPINGS entry "removedSchema"']],
    [{ demoBody: { properties: { beta: {}, target: {} } } }, { demoBody: { command: ['demo', 'run'], aliases: { beta: 'missing-flag' }, positionals: { target: '<wrong-token>' } } }, ['invalid alias "demoBody.beta -> --missing-flag"', 'invalid positional "demoBody.target"']],
  ]
  for (const [schemas, mappings, needles] of checks) {
    const errs = collectSchemaCliParityErrors(schemas, sampleCmds, mappings, {})
    for (const needle of needles) assert.ok(errs.some((e) => e.includes(needle)), `missing "${needle}" in ${errs.join('; ')}`)
  }
})

test('CLI parity guards: coerceTags, extra positionals, profiles --tags, plugins enable/config, runtime-model, and file-backed flags', async (t) => {
  const workDir = useTempDir(t, 'helmx-cli-cwd-')
  const homeDir = useTempDir(t, 'helmx-cli-home-')
  await fsp.mkdir(path.join(workDir, 'prompts'), { recursive: true })
  await fsp.writeFile(path.join(workDir, 'prompts', 'sys.md'), 'System from ctx.cwd\n')
  await fsp.writeFile(path.join(workDir, 'refs.json'), JSON.stringify([{ kind: 'file', path: '/x' }]))
  await fsp.writeFile(path.join(homeDir, 'home-sys.md'), 'System from home\n')

  const { hub, json, fail, lastHit } = await openMockHubCli(t, {
    'POST /api/profiles': (body) => ({ status: 201, body }),
    'GET /api/profiles/worker': () => ({ body: { id: 'worker', name: 'Worker', nodeId: 'gpu-box', tags: ['old'], system: '# system' } }),
    'PUT /api/profiles/worker': (body) => ({ body }),
    'POST /api/plugins/ext%3Ademo/enable': () => ({ body: [makePluginSummary({ id: 'ext:demo', name: 'Demo', enabled: true })] }),
    'GET /api/plugins/ext%3Ademo/config': () => ({ body: { values: { mode: 'fast' }, schema: {} } }),
    'PUT /api/conversations/7/runtime-model': (body) => ({ body: { id: 7, model: (body as { model?: string }).model ?? 'faux/base', runtimeModelOverride: (body as { model: string | null }).model !== null } }),
    'PUT /api/skills/my-skill': (body) => ({ body }),
    'POST /api/conversations/7/input': (body) => ({ body: { entryId: 1, ...((body as object) ?? {}) } }),
  }, { env: { HELMX_CONVERSATION_ID: '7', HOME: homeDir }, defaultRunOptions: { cwd: workDir } })

  // coerceTags + system-file cwd + ~ expansion
  await fail(['conversations', 'create', '--tags', '[not valid json'], 'invalid_flag_value')
  assert.equal((await json<{ system?: string }>(['profiles', 'create', 'custom-p', '--system-file', 'prompts/sys.md'])).system, 'System from ctx.cwd\n')
  assert.equal((await json<{ system?: string }>(['profiles', 'create', 'home-p', '--system-file', '~/home-sys.md'])).system, 'System from home\n')

  // Unexpected positional guards (zero Hub calls)
  const hitsBeforePos = hub.hits.length
  for (const argv of [
    ['models', 'list', 'extra'], ['models', 'providers', 'extra'], ['plugins', 'list', 'extra'], ['plugins', 'enable', 'p1', 'extra'],
    ['plugins', 'reload', 'p1', 'extra'], ['plugins', 'rescan', 'extra'], ['actions', 'list', 'extra'], ['artifacts', 'list', '7', 'extra'],
    ['artifacts', 'get', 'art-1', 'extra'], ['asks', 'list', 'extra'], ['nodes', 'list', 'extra'], ['nodes', 'forwards', 'extra'],
    ['profiles', 'get', 'p1', 'extra'], ['profiles', 'delete', 'p1', 'extra'], ['providers', 'list', 'extra'], ['credentials', 'list', 'extra'],
    ['skills', 'list', 'extra'], ['skills', 'read', 'sk-1', 'extra'], ['skills', 'delete', 'sk-1', 'extra'], ['status', 'extra'],
    ['doctor', 'extra'], ['events', 'watch', 'extra'],
  ]) await fail(argv, 'unexpected_positional')
  assert.equal(hub.hits.length, hitsBeforePos)

  // profiles --tags
  assert.deepEqual(await json(['profiles', 'create', 'tagged', '--tags', 'alpha, beta']), { id: 'tagged', tags: ['alpha', 'beta'] })
  assert.deepEqual(await json(['profiles', 'update', 'worker', '--tags', '["ops","canary"]']), { id: 'worker', name: 'Worker', nodeId: 'gpu-box', tags: ['ops', 'canary'] })
  assert.deepEqual((await json<{ tags?: string[] }>(['profiles', 'update', 'worker', '--tags', ''])).tags, [])
  const hitsBeforeBadTag = hub.hits.length
  await fail(['profiles', 'update', 'worker', '--tags', '[bad-json'], 'invalid_flag_value')
  assert.equal(hub.hits.length, hitsBeforeBadTag)

  // plugins enable + config read
  await json(['plugins', 'enable', 'ext:demo'])
  assert.equal(lastHit()?.method, 'POST')
  assert.equal(lastHit()?.path, '/api/plugins/ext%3Ademo/enable')
  assert.equal(lastHit()?.body, undefined)
  assert.deepEqual(await json(['plugins', 'config', 'ext:demo']), { values: { mode: 'fast' }, schema: {} })
  assert.equal(lastHit()?.method, 'GET')

  // conversations runtime-model
  await json(['conversations', 'runtime-model', '7', '--model', 'tier/deep', '--thinking', 'high', '--reset-on-run-end'])
  assert.deepEqual(lastHit()?.body, { model: 'tier/deep', thinkingLevel: 'high', resetOnRunEnd: true })
  await json(['conversations', 'runtime-model', '--current', '--model', 'null'])
  assert.deepEqual(lastHit()?.body, { model: null })

  // client-side validation for runtime-model + file-backed flags (zero Hub calls)
  const hitsBeforeBad = hub.hits.length
  for (const [argv, code] of [
    [['conversations', 'runtime-model', '7'], 'missing_required_flag'],
    [['conversations', 'runtime-model', '7', '--model', 'null', '--thinking', 'high'], 'conflicting_flags'],
    [['conversations', 'runtime-model', '7', '--model', 'null', '--reset-on-run-end'], 'conflicting_flags'],
    [['conversations', 'runtime-model', '7', '--model', 'invalid'], 'invalid_flag_value'],
    [['conversations', 'runtime-model', '7', '--current', '--model', 'null'], 'conflicting_flags'],
    [['profiles', 'create', 'p', '--system-file', 'missing.md'], 'flag_file_not_found'],
    [['profiles', 'create', 'p', '--system-file', 'prompts'], 'flag_not_a_file'],
    [['skills', 'save', 'my-skill', '--skill-md-file', 'missing.md'], 'flag_file_not_found'],
    [['skills', 'save', 'my-skill', '--skill-md-file', 'prompts'], 'flag_not_a_file'],
    [['send', '7', 'hi', '--references-file', 'missing.json'], 'flag_file_not_found'],
    [['send', '7', 'hi', '--references-file', 'prompts'], 'flag_not_a_file'],
  ] as const) await fail(argv, code)
  assert.equal(hub.hits.length, hitsBeforeBad)
})
