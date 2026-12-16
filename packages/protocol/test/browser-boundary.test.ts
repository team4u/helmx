import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import * as browserExports from '../src/browser.js'
import * as rootExports from '../src/index.js'
import {
  KNOWN_PLUGIN_UI_SURFACES, formatShortcutDisplay, isApplePlatform, isReservedPluginCommandShortcut,
  matchesPluginCommandShortcut, parsePluginCommandShortcut, parsePluginUiContribution, pluginShortcutConflictKey,
  type KnownPluginUiContribution, type PluginUiContribution,
} from '../src/browser.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const parseUi = (surface: string, spec: unknown) =>
  parsePluginUiContribution({ pluginId: 'demo:plugin', surface, spec })

test('@helmx/protocol/browser: export declarations aligned with the root entry\'s pure cross-runtime surface', async () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
    exports?: Record<string, { types?: string; default?: string }>
  }
  assert.deepEqual(pkg.exports?.['./browser'], { types: './dist/browser.d.ts', default: './dist/browser.js' })
  const pkgBrowser = (await import('@helmx/protocol/browser')) as Record<string, unknown>

  const requiredRuntimeExports = `
    HelmxError PLUGIN_HOOK_NAMES PLUGIN_CONFIG_FIELD_TYPES PLUGIN_CONFIG_FIELD_FORMATS UI_SHARED_EXPORTS PLUGIN_CLIENT_SHARED_EXPORTS
    UI_SURFACES PLUGIN_UI_METHOD_NAMES KNOWN_PLUGIN_UI_SURFACES SIDEBAR_BADGE_TONES SIDEBAR_ITEM_BADGE_FIELDS WORKBENCH_PANEL_BADGE_FIELDS
    WORKBENCH_PANEL_PURPOSES COMPOSER_COMPLETER_TRIGGERS COMPOSER_COMPLETER_DOC_KINDS COMPOSER_COMPLETER_PURPOSES parsePluginUiContribution RESERVED_SLASH_COMMANDS
    RESERVED_PLUGIN_COMMAND_SHORTCUTS parsePluginCommandShortcut isReservedPluginCommandShortcut pluginShortcutConflictKey matchesPluginCommandShortcut isApplePlatform
    formatShortcutDisplay PLUGIN_CLIENT_CSS_EXPORT PROFILE_DETAIL_SECTION_SLOT MODEL_PROVIDER_DETAIL_SECTION_SLOT NODE_DETAIL_SECTION_SLOT COMPOSER_STATUS_SLOT
    COMPOSER_TOOLBAR_SLOT COMPOSER_MENU_SLOT COMPOSER_DOCK_SLOT OVERVIEW_CARD_META_SLOT PREVIEW_TOOLBAR_SLOT HOST_SLOT_TARGETS
    HOST_SLOT_CATALOG MODEL_EXECUTION_MODES matchesConversationScope isPluginSummaryActive isSkillOwnerActive isSkillAvailable
    CORE_NAMESPACE_PREFIX BUILTIN_NAMESPACE_PREFIX CORE_OWNER_ID_PATTERN isCoreNamespace isValidCoreOwnerId isBuiltinNamespace
    isReservedPluginNamespace stripBuiltinNamespace NODE_ID_PATTERN NODE_ID_REGEX isValidNodeId isAbsoluteAgentPath
    sanitizeAgentExecutionInfo sanitizeAgentGateResult agentGateResultMissingError isAbsoluteTargetPath safeResultText redactJsonValue
    isArtifactKind ARTIFACT_KINDS compareStrictSemver HELMX_LOCALES DEFAULT_HELMX_LOCALE isHelmxLocale
    normalizeLocaleTag parseLocalizedText resolveLocalizedText createLocaleTranslator encodeSessionDocSubParam parseSessionDocSubParam
    TOOL_PRESENTATION_META_MAX_BYTES TOOL_PRESENTATION_META_MAX_DEPTH TOOL_PRESENTATION_META_MAX_NODES validateEditToolResult EDIT_TOOL_RESULT_SCHEMA TOOL_EDIT_DIFF_SCHEMA READ_TOOL_TRUNCATION_SCHEMA
    READ_TOOL_META_SCHEMA WRITE_TOOL_META_SCHEMA BASH_TOOL_META_SCHEMA ARTIFACT_REGISTER_META_SCHEMA ARTIFACT_READ_META_SCHEMA ASK_USER_TOOL_META_SCHEMA
    KERNEL_TOOL_NAMES KERNEL_TOOL_PRESENTATION_META_SCHEMAS MODEL_THINKING_LEVELS assertJsonSafe resolveConversationTiming compareCodeUnit
    isJsonObject isPlainObject isRecord errorMessageOf formatModelShortName isLoopbackHubUrl
    formatHubListenSummary resolveDefaultHubUrl buildNodeConnectGuide HELMX_SEARCH_CAPABILITY_ID CORE_WORKSPACE_REF_PROVIDER HELMX_CONTEXT_RESOLVER_CAPABILITY_ID
    HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID MCP_DIRECT_TOOL_LIMIT MCP_META_TOOL_NAME sanitizeMcpBaseToolName buildDirectMcpToolMap resolveMcpToolProjection
    createExternalMcpActionToolResolver MAX_CONTEXT_REFERENCES_PER_INPUT CONTEXT_REF_MAX_SINGLE_BYTES CONTEXT_REF_MAX_TOTAL_BYTES PLUGIN_SEARCH_ITEM_KINDS OMNIBOX_SURFACE_KINDS
    isOmniboxSurfaceKind SKILL_KIT_SCHEMA_VERSION SKILL_KIT_MANIFEST_PATH SKILL_KIT_DIR_PREFIX SKILL_KIT_EXPORT_MAX_BYTES SKILL_KIT_PLUGIN_MODES
    SKILL_KIT_STATUSES SKILL_KIT_ASSET_STATUSES SKILL_KIT_PLUGIN_STATUSES SKILL_KIT_FORBIDDEN_PROFILE_FIELDS isValidExternalPluginId assertSafeKitRelativePath
    assertRemotePluginSource isValidRemotePluginSource SKILL_KITS_PLUGIN_ID SKILL_KITS_SKILL_ID SKILL_KITS_ACTION_STATUS SKILL_KITS_ACTION_RECORD
    SKILL_KITS_ACTION_EXPORT s SCHEMA_PRIMITIVES CORE_HTTP_ROUTES CoreRpcError buildCoreHttpRequestTarget
    createCoreRpcClient FORWARD_ID_PATTERN FORWARD_ID_REGEX isValidForwardId validateConversationListFilterInput validateConversationPaginationInput
    validateConversationRuntimeModelInput
  `.trim().split(/\s+/)

  const serverOnlyRuntimeExports = `
    UI_SPEC_PATTERNS UI_SPEC_SCHEMAS COMPOSER_COMPLETION_ITEM_SCHEMA REQUEST_SCHEMA_PATTERNS CORE_NODE_ID_SCHEMA CORE_SKILL_ID_SCHEMA
    cloneProtocolJsonSchema extendCoreObjectSchema SKILL_KITS_STATUS_OPERATION SKILL_KITS_RECORD_OPERATION SKILL_KITS_EXPORT_OPERATION REQUEST_SCHEMAS
    ACTION_SPEC_SCHEMAS ACTION_CLI_RESERVED_FLAG_NAMES actionCliKebabCase validateActionCliExtensions EVENT_PAYLOAD_SCHEMAS CONVERSATION_DTO_SCHEMAS
    assertBoundedPresentationMeta assertSchemaCompilable compileValidator checkSchema formatValidationIssues findIssueByPathPrefix
    parseOrThrow validateOrThrow validatePluginConfigFieldSchema validatePluginConfigFieldValue NODE_CORE_OPERATIONS CONVERSATION_CORE_OPERATIONS
    ASK_CORE_OPERATIONS PROFILE_CORE_OPERATIONS TEMPLATE_CORE_OPERATIONS PREFERENCE_CORE_OPERATIONS MODEL_CORE_OPERATIONS PROVIDER_CORE_OPERATIONS
    CREDENTIAL_CORE_OPERATIONS AUTH_CORE_OPERATIONS PLUGIN_CORE_OPERATIONS SKILL_CORE_OPERATIONS DISPATCH_TOOLS_CAPABILITY_ID MODEL_TIERS_CAPABILITY_ID
    CONVERSATION_ACTION_GUARD_CAPABILITY_ID FORK_CWD_RESOLVER_CAPABILITY_ID OMNIBOX_CORE_OPERATIONS CORE_OPERATIONS isInlineSafeMime sniffBinaryMime
    buildSafeContentDisposition
  `.trim().split(/\s+/)

  const browserRecord = browserExports as Record<string, unknown>
  const rootRecord = rootExports as Record<string, unknown>
  const browserKeys = Object.keys(browserRecord)
  assert.deepEqual([...browserKeys, ...serverOnlyRuntimeExports].sort(), Object.keys(rootRecord).sort())
  for (const key of browserKeys) {
    assert.equal(browserRecord[key], rootRecord[key], `browser.ts export ${key} must stay identical to index.ts`)
    assert.ok(key in pkgBrowser, `@helmx/protocol/browser package entry is missing export ${key}`)
  }
  for (const key of serverOnlyRuntimeExports) {
    assert.ok(key in rootRecord, `index.ts is missing server-only runtime export ${key}`)
    assert.equal(key in browserRecord, false, `browser.ts must not export server-only runtime symbol ${key}`)
    assert.equal(key in pkgBrowser, false, `@helmx/protocol/browser must not export server-only runtime symbol ${key}`)
  }
  for (const key of requiredRuntimeExports) {
    assert.ok(key in browserRecord, `browser.ts is missing runtime export ${key}`)
    assert.equal(browserRecord[key], rootRecord[key], `browser.ts and index.ts export ${key} must point to the same instance`)
  }
})

test('parsePluginUiContribution: covers every known surface and rejects invalid contributions correctly', () => {
  for (const surface of KNOWN_PLUGIN_UI_SURFACES) {
    const parsed = parseUi(surface, { id: `spec-${surface}`, label: surface })
    assert.ok(parsed !== undefined, `known surface "${surface}" should narrow successfully`)
    const narrowed: KnownPluginUiContribution = parsed
    assert.deepEqual([narrowed.pluginId, narrowed.surface, narrowed.spec.id], ['demo:plugin', surface, `spec-${surface}`])
  }

  const invalidCases: Array<[string, PluginUiContribution]> = [
    ['unknown surface', { pluginId: 'demo:plugin', surface: 'unknown.surface', spec: { id: 'x' } }],
    ['empty surface', { pluginId: 'demo:plugin', surface: '', spec: { id: 'x' } }],
    ['prototype-pollution surface', { pluginId: 'demo:plugin', surface: '__proto__', spec: { id: 'x' } }],
    ['legacy command surface', { pluginId: 'demo:plugin', surface: 'command', spec: { id: 'legacy', title: 'Toggle' } }],
    ['null spec', { pluginId: 'demo:plugin', surface: 'screen', spec: null }],
    ['undefined spec', { pluginId: 'demo:plugin', surface: 'screen', spec: undefined }],
    ['array spec', { pluginId: 'demo:plugin', surface: 'screen', spec: [] }],
    ['primitive spec', { pluginId: 'demo:plugin', surface: 'screen', spec: 'bad' }],
  ]
  for (const [label, value] of invalidCases) {
    assert.equal(parsePluginUiContribution(value), undefined, `${label} must return undefined`)
  }

  for (const [spec, expected] of [
    [{ id: 'c1', title: 'Toggle', shortcut: 'Ctrl+.' }, 'Ctrl+.'],
    [{ id: 'c2', title: 'Toggle', shortcut: '  Ctrl+.  ' }, 'Ctrl+.'],
    [{ id: 'c3', title: 'Toggle', shortcut: 'mod+shift+p' }, 'Mod+Shift+P'],
    [{ id: 'c4-bare', title: 'New Note', shortcut: 'n', screenIds: ['library'] }, 'N'],
  ] as const) {
    const parsed = parseUi('commandPalette', spec)
    assert.ok(parsed !== undefined && parsed.surface === 'commandPalette')
    assert.equal(parsed.spec.shortcut, expected)
  }

  for (const badShortcut of ['', '   ', 'A'.repeat(32), 'Ctrl+K', 'Mod+K', 'Mod+G', 'Ctrl+G', 'N', 'Shift+A', 'A'.repeat(33), 42, null, undefined]) {
    const stripped = parseUi('commandPalette', { id: 'c4', title: 'Toggle', shortcut: badShortcut })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(stripped.spec.shortcut, undefined)
    assert.equal(Object.hasOwn(stripped.spec, 'shortcut'), false)
  }
  for (const badBare of ['/', 'Escape', 'Enter', 'Space', 'Tab', '0', '.']) {
    const stripped = parseUi('commandPalette', { id: 'c4-bad-bare', title: 'Bad Bare', shortcut: badBare, screenIds: ['library'] })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(Object.hasOwn(stripped.spec, 'shortcut'), false)
  }
  const emptyScreens = parseUi('commandPalette', { id: 'c4-empty-screens', title: 'Bad Scope', shortcut: 'N', screenIds: [] })
  assert.ok(emptyScreens !== undefined && emptyScreens.surface === 'commandPalette')
  assert.equal(Object.hasOwn(emptyScreens.spec, 'screenIds'), false)
  assert.equal(Object.hasOwn(emptyScreens.spec, 'shortcut'), false)

  for (const [target, expected] of [
    ['  screen:demo:plugin/main?create=1  ', 'screen:demo:plugin/main?create=1'],
    ['a'.repeat(512), 'a'.repeat(512)],
  ] as const) {
    const parsed = parseUi('commandPalette', { id: 'c5', title: 'Open', target })
    assert.ok(parsed !== undefined && parsed.surface === 'commandPalette')
    assert.equal(parsed.spec.target, expected)
  }
  for (const badTarget of ['', '   ', 'a\nb', 'a'.repeat(513), 42, null, undefined]) {
    const stripped = parseUi('commandPalette', { id: 'c7', title: 'Open', target: badTarget })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(stripped.spec.target, undefined)
    assert.equal(Object.hasOwn(stripped.spec, 'target'), false)
  }

  const scopedCmd = parseUi('commandPalette', {
    id: 'c8', title: 'Scoped', target: 'screen:demo:plugin/main',
    surfaces: ['screen', 'conversation'], screenIds: ['main', 'editor'],
  })
  assert.ok(scopedCmd !== undefined && scopedCmd.surface === 'commandPalette')
  assert.deepEqual(scopedCmd.spec.surfaces, ['screen', 'conversation'])
  assert.deepEqual(scopedCmd.spec.screenIds, ['main', 'editor'])
  for (const badSurfaces of [[], ['unknown'], ['screen', 'screen'], 'screen', [42]]) {
    const stripped = parseUi('commandPalette', { id: 'c9', title: 'Bad surfaces', surfaces: badSurfaces })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette' && !Object.hasOwn(stripped.spec, 'surfaces'))
  }
  for (const badScreenIds of [[], [''], [' padded'], ['main', 'main'], ['a\nb'], 'main']) {
    const stripped = parseUi('commandPalette', { id: 'c10', title: 'Bad screenIds', screenIds: badScreenIds })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette' && !Object.hasOwn(stripped.spec, 'screenIds'))
  }

  const validPurpose = parseUi('workbench.panel', { id: 'diff-panel', label: 'Diff', purpose: 'workspace-changes' })
  assert.ok(validPurpose !== undefined && validPurpose.surface === 'workbench.panel' && validPurpose.spec.purpose === 'workspace-changes')
  for (const badPurpose of ['', 'unknown', 'workspace-files', 42, null, undefined]) {
    const stripped = parseUi('workbench.panel', { id: 'bad-purpose', label: 'Diff', purpose: badPurpose })
    assert.ok(stripped !== undefined && stripped.surface === 'workbench.panel')
    assert.equal(stripped.spec.purpose, undefined)
    assert.equal(Object.hasOwn(stripped.spec, 'purpose'), false)
  }
})

test('isPluginSummaryActive: unified truth table across enabled/status/error combinations', () => {
  const err = { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' as const }
  const cases: Array<[Parameters<typeof browserExports.isPluginSummaryActive>[0], boolean]> = [
    [{ enabled: true }, true],
    [{ enabled: true, status: 'active' }, true],
    [{ enabled: false }, false],
    [{ enabled: false, status: 'active' }, false],
    [{ enabled: false, status: 'disabled' }, false],
    [{ enabled: true, status: 'disabled' }, false],
    [{ enabled: true, status: 'failed' }, false],
    [{ enabled: true, status: 'failed', error: err }, false],
    [{ enabled: true, status: 'active', error: err }, false],
    [{ enabled: true, error: err }, false],
    [{ enabled: false, status: 'failed', error: err }, false],
  ]
  for (const [summary, expected] of cases) assert.equal(browserExports.isPluginSummaryActive(summary), expected)
})

test('validatePluginConfigFieldSchema and validatePluginConfigFieldValue enforce enum and string[] contracts', () => {
  const { validatePluginConfigFieldSchema, validatePluginConfigFieldValue } = rootExports
  const declOpts = { allowSecretDefault: true, requireBooleanFlags: false } as const
  const manifestOpts = { allowSecretDefault: false, requireBooleanFlags: true } as const

  for (const valid of [
    { type: 'string', enum: ['fast', 'balanced'], default: 'fast' },
    { type: 'number', enum: [1, 2, 4], integer: true, minimum: 1, maximum: 4, default: 2 },
    { type: 'string[]', default: ['a', 'b'] },
    { type: 'string[]', enum: ['cron', 'webhook', 'manual'], default: ['cron'] },
    { type: 'string', format: 'directory', description: '/srv/work' },
    { type: 'string', format: 'file', description: '/srv/work/config.json' },
  ]) {
    assert.equal(validatePluginConfigFieldSchema(valid, declOpts), undefined)
  }

  const badSchemas: Array<[string, unknown]> = [
    ['empty enum', { type: 'string', enum: [] }],
    ['duplicate string enum', { type: 'string', enum: ['a', 'a'] }],
    ['wrong element type in string enum', { type: 'string', enum: ['a', 1] }],
    ['wrong element type in number enum', { type: 'number', enum: [1, '2'] }],
    ['non-finite number enum', { type: 'number', enum: [1, Number.POSITIVE_INFINITY] }],
    ['number enum violating integer', { type: 'number', integer: true, enum: [1, 1.5] }],
    ['number enum violating minimum', { type: 'number', minimum: 2, enum: [1, 2] }],
    ['boolean with enum', { type: 'boolean', enum: ['true'] }],
    ['secret with enum', { type: 'string', secret: true, enum: ['a'] }],
    ['secret with format', { type: 'string', secret: true, format: 'model' }],
    ['secret with directory format', { type: 'string', secret: true, format: 'directory' }],
    ['secret with file format', { type: 'string', secret: true, format: 'file' }],
    ['secret with string[]', { type: 'string[]', secret: true }],
    ['unknown schema key at declaration', { type: 'string', extraField: true }],
    ['manifest key property rejected at declaration', { key: 'apiKey', type: 'string' }],
    ['format with enum', { type: 'string', format: 'model', enum: ['m1'] }],
    ['directory format with enum', { type: 'string', format: 'directory', enum: ['/tmp'] }],
    ['file format on string[]', { type: 'string[]', format: 'file' }],
    ['format on string[]', { type: 'string[]', format: 'node' }],
    ['minimum > maximum', { type: 'number', minimum: 10, maximum: 5 }],
    ['string default not in enum', { type: 'string', enum: ['a', 'b'], default: 'c' }],
    ['string[] default not array', { type: 'string[]', default: 'a' }],
    ['string[] default with non-string item', { type: 'string[]', default: ['a', 2] }],
    ['string[] default item outside enum', { type: 'string[]', enum: ['a', 'b'], default: ['a', 'c'] }],
  ]
  for (const [label, schema] of badSchemas) {
    assert.ok(validatePluginConfigFieldSchema(schema, declOpts) !== undefined, `expected rejection for ${label}`)
  }

  for (const validManifest of [
    { key: 'model', type: 'string', secret: false, required: true, format: 'model' },
    { key: 'workDir', type: 'string', secret: false, required: false, format: 'directory' },
    { key: 'configFile', type: 'string', secret: false, required: false, format: 'file' },
  ]) {
    assert.equal(validatePluginConfigFieldSchema(validManifest, manifestOpts), undefined)
  }
  assert.ok(validatePluginConfigFieldSchema({ key: 'model', type: 'string', secret: false, required: true, bogus: 1 }, manifestOpts) !== undefined)

  const enumTags = { type: 'string[]' as const, enum: ['alpha', 'beta'] }
  const sparse: unknown[] = []
  sparse[1] = 'alpha'
  assert.equal(validatePluginConfigFieldValue(enumTags, []), undefined)
  assert.equal(validatePluginConfigFieldValue(enumTags, ['alpha', 'beta']), undefined)
  for (const bad of [['alpha', 'gamma'], 'alpha', sparse]) {
    assert.ok(validatePluginConfigFieldValue(enumTags, bad) !== undefined)
  }
})

test('validateActionCliExtensions: enforces shared rules and explicit CLI vs Kernel policy flags', () => {
  const { ACTION_CLI_RESERVED_FLAG_NAMES, actionCliKebabCase, validateActionCliExtensions } = rootExports
  assert.equal(actionCliKebabCase('resumeFromRunId'), 'resume-from-run-id')
  assert.equal(ACTION_CLI_RESERVED_FLAG_NAMES.has('current'), true)
  assert.equal(ACTION_CLI_RESERVED_FLAG_NAMES.has('input'), true)

  const cliPolicy = {
    subject: 'action demo.run',
    fail: (msg: string): never => { throw new Error(`CLI:${msg}`) },
    requireSchemaObjectType: false, requirePropertiesForPositional: false, rejectReservedPositionalFields: true,
  } as const
  const kernelPolicy = {
    subject: 'Plugin demo action run',
    fail: (msg: string): never => { throw new Error(`KERNEL:${msg}`) },
    requireSchemaObjectType: true, requirePropertiesForPositional: true, rejectReservedPositionalFields: false,
  } as const
  const baseSchema = {
    type: 'object',
    properties: {
      name: { type: 'string' }, script: { type: 'string' }, cwd: { type: 'string' },
      nodeId: { type: 'string' }, args: {}, wait: { type: 'boolean' }, current: { type: 'string' },
    },
  }
  const validCli = {
    positional: [{ field: 'name', required: true, readFileInto: 'script' }],
    timeoutMs: 0,
    defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['wait'] },
    resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
    jsonFileFields: ['args'],
  }
  const parsed = validateActionCliExtensions(validCli, baseSchema, cliPolicy)
  assert.deepEqual(parsed, {
    positionals: [{ field: 'name', required: true, readFileInto: 'script' }],
    timeoutMs: 0,
    defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['wait'] },
    resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
    jsonFileFields: [{ field: 'args', flagName: 'args-file' }],
  })
  assert.notEqual(parsed.positionals, validCli.positional)
  assert.notEqual(parsed.resultExtract?.path, validCli.resultExtract.path)
  validateActionCliExtensions(validCli, baseSchema, kernelPolicy)

  for (const reservedPos of [[{ field: 'current' }], [{ field: 'name', readFileInto: 'current' }]]) {
    assert.throws(() => validateActionCliExtensions({ positional: reservedPos }, baseSchema, cliPolicy), /CLI:.*collides with a reserved flag name/)
    validateActionCliExtensions({ positional: reservedPos }, baseSchema, kernelPolicy)
  }
  validateActionCliExtensions({ defaultCwd: { field: 'cwd' } }, { properties: { cwd: { type: 'string' } } }, cliPolicy)
  assert.throws(
    () => validateActionCliExtensions({ defaultCwd: { field: 'cwd' } }, { properties: { cwd: { type: 'string' } } }, kernelPolicy),
    /KERNEL:.*inputSchema is not an object with properties/,
  )
  validateActionCliExtensions({ positional: [] }, { type: 'object' }, cliPolicy)
  assert.throws(
    () => validateActionCliExtensions({ positional: [] }, { type: 'object' }, kernelPolicy),
    /KERNEL:.*declared cli\.positional, but inputSchema is not an object with properties/,
  )

  const sparseOf = (v: string): string[] => { const a: string[] = []; a[1] = v; return a }
  const sharedInvalidCases: Array<[unknown, RegExp]> = [
    [null, /cli must be an object/],
    [{ defaultCwd: new Date() }, /cli\.defaultCwd must be an object/],
    [{ defaultCwd: { field: 'cwd', bogus: 1 } }, /unknown key "bogus"/],
    [{ defaultCwd: { field: 'cwd', unlessFields: sparseOf('wait') } }, /unlessFields\[\] must be a non-empty string/],
    [{ resultExtract: { path: ['__proto__'] } }, /path segments must be safe non-empty strings/],
    [{ resultExtract: { path: sparseOf('result') } }, /path segments must be safe non-empty strings/],
    [{ jsonFileFields: sparseOf('args') }, /jsonFileFields\[\] must be a non-empty string/],
    [{ jsonFileFields: ['args', 'args'] }, /duplicates field "args"/],
    [{ timeoutMs: -1 }, /cli\.timeoutMs/],
    [{ timeoutMs: Number.NaN }, /cli\.timeoutMs/],
    [{ positional: [{ field: 'name' }, { field: 'cwd', required: true }] }, /cannot appear after an optional positional/],
  ]
  for (const [badCli, match] of sharedInvalidCases) {
    assert.throws(() => validateActionCliExtensions(badCli as never, baseSchema, cliPolicy), match)
    assert.throws(() => validateActionCliExtensions(badCli as never, baseSchema, kernelPolicy), match)
  }
  assert.throws(
    () => validateActionCliExtensions({ resultExtract: { path: ['out'] } }, { type: 'object', properties: { resultOnly: { type: 'boolean' } } }, kernelPolicy),
    /result-only.*collides with property "resultOnly"/,
  )
})

test('parsePluginCommandShortcut & matchesPluginCommandShortcut: enforces single-chord grammar, platform Mod, bare keys, reserved list, and IME code matching', () => {
  assert.deepEqual(parsePluginCommandShortcut('Ctrl+.'), {
    canonical: 'Ctrl+.', primary: 'ctrl', bare: false, alt: false, shift: false, key: '.', keyLower: '.', code: 'Period',
  })
  assert.equal(parsePluginCommandShortcut('shift+alt+mod+p')?.canonical, 'Mod+Alt+Shift+P')
  assert.equal(parsePluginCommandShortcut('Mod+0')?.code, 'Digit0')
  assert.equal(parsePluginCommandShortcut('N'), null)
  assert.deepEqual(parsePluginCommandShortcut('n', { allowBareKey: true }), {
    canonical: 'N', primary: 'none', bare: true, alt: false, shift: false, key: 'N', keyLower: 'n', code: 'KeyN',
  })
  for (const badBare of ['/', 'Escape', 'Enter', 'Space', 'Tab', '0', '.', 'NA', 'Shift+N']) {
    assert.equal(parsePluginCommandShortcut(badBare, { allowBareKey: true }), null, `bad bare "${badBare}"`)
  }
  for (const bad of ['', '   ', 'K', 'Shift+A', 'Alt+Shift+P', 'Mod+Ctrl+P', 'Mod+Mod+P', 'Mod+Shift+F1', 'Ctrl+K L']) {
    assert.equal(parsePluginCommandShortcut(bad), null, `bad "${bad}"`)
  }

  for (const reserved of ['Mod+K', 'Ctrl+K', 'Mod+/', 'Mod+J', 'Mod+I', 'Mod+B', 'Mod+G', 'Ctrl+G', 'Mod+Shift+O', 'Ctrl+Shift+O', 'Ctrl+;', 'Ctrl+L', 'Mod+L', 'Ctrl+O']) {
    assert.equal(isReservedPluginCommandShortcut(reserved), true, `expected ${reserved} reserved`)
    assert.equal(matchesPluginCommandShortcut({ key: '.', code: 'Period', ctrlKey: true, metaKey: true }, reserved), false)
  }
  assert.equal(isReservedPluginCommandShortcut('Ctrl+.'), false)
  assert.equal(isReservedPluginCommandShortcut('N', { allowBareKey: true }), false)
  assert.equal(pluginShortcutConflictKey('Mod+P'), pluginShortcutConflictKey('Ctrl+P'))
  assert.notEqual(pluginShortcutConflictKey('N', { allowBareKey: true }), pluginShortcutConflictKey('Mod+N'))

  const matchCases: Array<[Parameters<typeof matchesPluginCommandShortcut>[0], string, Parameters<typeof matchesPluginCommandShortcut>[2], boolean]> = [
    [{ key: '.', ctrlKey: true }, 'Ctrl+.', undefined, true],
    [{ key: '。', code: 'Period', ctrlKey: true }, 'Ctrl+.', undefined, true],
    [{ key: 'Process', code: 'Period', keyCode: 229, ctrlKey: true, isComposing: false }, 'Ctrl+.', undefined, true],
    [{ key: '.', ctrlKey: true, isComposing: true }, 'Ctrl+.', undefined, false],
    [{ key: '.', ctrlKey: true, metaKey: true }, 'Ctrl+.', undefined, false],
    [{ key: 'p', metaKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: true }, true],
    [{ key: 'p', ctrlKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: true }, false],
    [{ key: 'p', metaKey: true, ctrlKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: true }, false],
    [{ key: 'p', ctrlKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: false }, true],
    [{ key: 'p', metaKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: false }, false],
    [{ key: 'p', ctrlKey: true, metaKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: false }, false],
    [{ key: 'n' }, 'N', undefined, false],
    [{ key: 'n' }, 'N', { allowBareKey: true }, true],
    [{ key: 'N', code: 'KeyN' }, 'n', { allowBareKey: true }, true],
    [{ key: 'n', shiftKey: true }, 'N', { allowBareKey: true }, false],
    [{ key: 'n', ctrlKey: true }, 'N', { allowBareKey: true }, false],
    [{ key: 'n', metaKey: true }, 'N', { allowBareKey: true }, false],
    [{ key: 'n', altKey: true }, 'N', { allowBareKey: true }, false],
    [{ key: 'n', isComposing: true }, 'N', { allowBareKey: true }, false],
    [{ key: 'Process', code: 'KeyN', keyCode: 229, isComposing: false }, 'N', { allowBareKey: true }, false],
  ]
  for (const [ev, chord, opts, expected] of matchCases) {
    assert.equal(matchesPluginCommandShortcut(ev, chord, opts), expected)
  }

  const displayCases: Array<[string, boolean, string]> = [
    ['Mod+K', true, '⌘K'], ['Mod+K', false, 'Ctrl+K'],
    ['Mod+Shift+O', true, '⌘⇧O'], ['Mod+Shift+O', false, 'Ctrl+Shift+O'],
    ['Mod+Alt+T', true, '⌘⌥T'], ['Mod+Alt+T', false, 'Ctrl+Alt+T'],
    ['Alt+W', true, '⌥W'], ['Alt+W', false, 'Alt+W'],
    ['Alt+↑', true, '⌥↑'], ['Alt+↑', false, 'Alt+↑'],
    ['Mod+Enter', true, '⌘Enter'], ['Mod+Enter', false, 'Ctrl+Enter'],
    ['Mod+=', true, '⌘='], ['Ctrl+Shift+=', false, 'Ctrl+Shift+='],
    ['Ctrl+.', true, 'Ctrl+.'], ['Ctrl+Shift+/', true, 'Ctrl+Shift+/'], ['Ctrl+Shift+/', false, 'Ctrl+Shift+/'],
    ['n', true, 'N'], ['n', false, 'N'], ['Esc × 2', true, 'Esc × 2'],
  ]
  for (const [chord, apple, expected] of displayCases) {
    assert.equal(formatShortcutDisplay(chord, { apple }), expected)
  }
  assert.equal(typeof isApplePlatform(), 'boolean')
})
