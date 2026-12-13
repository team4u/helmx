import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import * as browserExports from '../src/browser.js'
import * as rootExports from '../src/index.js'
import type { CoreOperationSpec } from '../src/index.js'
import {
  KNOWN_PLUGIN_UI_SURFACES,
  formatShortcutDisplay,
  isApplePlatform,
  isReservedPluginCommandShortcut,
  matchesPluginCommandShortcut,
  parsePluginCommandShortcut,
  parsePluginUiContribution,
  pluginShortcutConflictKey,
  type KnownPluginUiContribution,
  type PluginUiContribution,
} from '../src/browser.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('@helmx/protocol/browser: export declarations aligned with the root entry\'s pure cross-runtime surface', async () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
    exports?: Record<string, { types?: string; default?: string }>
  }
  assert.deepEqual(pkg.exports?.['./browser'], {
    types: './dist/browser.d.ts',
    default: './dist/browser.js',
  })

  const pkgBrowser = (await import('@helmx/protocol/browser')) as Record<string, unknown>

  const requiredRuntimeExports = [
    'HelmxError',
    'PLUGIN_HOOK_NAMES',
    'PLUGIN_CONFIG_FIELD_TYPES',
    'PLUGIN_CONFIG_FIELD_FORMATS',
    'UI_SHARED_EXPORTS',
    'PLUGIN_CLIENT_SHARED_EXPORTS',
    'UI_SURFACES',
    'PLUGIN_UI_METHOD_NAMES',
    'KNOWN_PLUGIN_UI_SURFACES',
    'SIDEBAR_BADGE_TONES',
    'SIDEBAR_ITEM_BADGE_FIELDS',
    'WORKBENCH_PANEL_BADGE_FIELDS',
    'WORKBENCH_PANEL_PURPOSES',
    'COMPOSER_COMPLETER_TRIGGERS',
    'COMPOSER_COMPLETER_DOC_KINDS',
    'COMPOSER_COMPLETER_PURPOSES',
    'parsePluginUiContribution',
    'RESERVED_SLASH_COMMANDS',
    'RESERVED_PLUGIN_COMMAND_SHORTCUTS',
    'parsePluginCommandShortcut',
    'isReservedPluginCommandShortcut',
    'pluginShortcutConflictKey',
    'matchesPluginCommandShortcut',
    'isApplePlatform',
    'formatShortcutDisplay',
    'PLUGIN_CLIENT_CSS_EXPORT',
    'PROFILE_DETAIL_SECTION_SLOT',
    'MODEL_PROVIDER_DETAIL_SECTION_SLOT',
    'NODE_DETAIL_SECTION_SLOT',
    'COMPOSER_STATUS_SLOT',
    'COMPOSER_TOOLBAR_SLOT',
    'COMPOSER_MENU_SLOT',
    'COMPOSER_DOCK_SLOT',
    'OVERVIEW_CARD_META_SLOT',
    'PREVIEW_TOOLBAR_SLOT',
    'HOST_SLOT_TARGETS',
    'HOST_SLOT_CATALOG',
    'MODEL_EXECUTION_MODES',
    'matchesConversationScope',
    'isPluginSummaryActive',
    'isSkillOwnerActive',
    'isSkillAvailable',
    'CORE_NAMESPACE_PREFIX',
    'BUILTIN_NAMESPACE_PREFIX',
    'CORE_OWNER_ID_PATTERN',
    'isCoreNamespace',
    'isValidCoreOwnerId',
    'isBuiltinNamespace',
    'isReservedPluginNamespace',
    'stripBuiltinNamespace',
    'NODE_ID_PATTERN',
    'NODE_ID_REGEX',
    'isValidNodeId',
    'isAbsoluteAgentPath',
    'sanitizeAgentExecutionInfo',
    'sanitizeAgentGateResult',
    'agentGateResultMissingError',
    'isAbsoluteTargetPath',
    'safeResultText',
    'redactJsonValue',
    'isArtifactKind',
    'ARTIFACT_KINDS',
    'compareStrictSemver',
    'HELMX_LOCALES',
    'DEFAULT_HELMX_LOCALE',
    'isHelmxLocale',
    'normalizeLocaleTag',
    'parseLocalizedText',
    'resolveLocalizedText',
    'createLocaleTranslator',
    'encodeSessionDocSubParam',
    'parseSessionDocSubParam',
    'TOOL_PRESENTATION_META_MAX_BYTES',
    'TOOL_PRESENTATION_META_MAX_DEPTH',
    'TOOL_PRESENTATION_META_MAX_NODES',
    'validateEditToolResult',
    'EDIT_TOOL_RESULT_SCHEMA',
    'READ_TOOL_TRUNCATION_SCHEMA',
    'READ_TOOL_META_SCHEMA',
    'WRITE_TOOL_META_SCHEMA',
    'BASH_TOOL_META_SCHEMA',
    'ARTIFACT_REGISTER_META_SCHEMA',
    'ARTIFACT_READ_META_SCHEMA',
    'ASK_USER_TOOL_META_SCHEMA',
    'KERNEL_TOOL_NAMES',
    'KERNEL_TOOL_PRESENTATION_META_SCHEMAS',
    'MODEL_THINKING_LEVELS',
    'assertJsonSafe',
    'resolveConversationTiming',
    'compareCodeUnit',
    'isJsonObject',
    'isPlainObject',
    'isRecord',
    'errorMessageOf',
    'formatModelShortName',
    'isLoopbackHubUrl',
    'formatHubListenSummary',
    'resolveDefaultHubUrl',
    'buildNodeConnectGuide',
    'HELMX_SEARCH_CAPABILITY_ID',
    'CORE_WORKSPACE_REF_PROVIDER',
    'HELMX_CONTEXT_RESOLVER_CAPABILITY_ID',
    'HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID',
    'MCP_DIRECT_TOOL_LIMIT',
    'MCP_META_TOOL_NAME',
    'sanitizeMcpBaseToolName',
    'buildDirectMcpToolMap',
    'resolveMcpToolProjection',
    'createExternalMcpActionToolResolver',
    'MAX_CONTEXT_REFERENCES_PER_INPUT',
    'CONTEXT_REF_MAX_SINGLE_BYTES',
    'CONTEXT_REF_MAX_TOTAL_BYTES',
    'PLUGIN_SEARCH_ITEM_KINDS',
    'OMNIBOX_SURFACE_KINDS',
    'isOmniboxSurfaceKind',
    'SKILL_KIT_SCHEMA_VERSION',
    'SKILL_KIT_MANIFEST_PATH',
    'SKILL_KIT_DIR_PREFIX',
    'SKILL_KIT_EXPORT_MAX_BYTES',
    'SKILL_KIT_PLUGIN_MODES',
    'SKILL_KIT_STATUSES',
    'SKILL_KIT_ASSET_STATUSES',
    'SKILL_KIT_PLUGIN_STATUSES',
    'SKILL_KIT_FORBIDDEN_PROFILE_FIELDS',
    'isValidExternalPluginId',
    'assertSafeKitRelativePath',
    'assertRemotePluginSource',
    'isValidRemotePluginSource',
    'SKILL_KITS_PLUGIN_ID',
    'SKILL_KITS_SKILL_ID',
    'SKILL_KITS_ACTION_STATUS',
    'SKILL_KITS_ACTION_RECORD',
    'SKILL_KITS_ACTION_EXPORT',
    's',
    'SCHEMA_PRIMITIVES',
    'CORE_HTTP_ROUTES',
    'CoreRpcError',
    'buildCoreHttpRequestTarget',
    'createCoreRpcClient',
    'FORWARD_ID_PATTERN',
    'FORWARD_ID_REGEX',
    'isValidForwardId',
    'validateConversationListFilterInput',
    'validateConversationPaginationInput',
    'validateConversationRuntimeModelInput',
  ] as const

  /** Server-only contract validators and TypeBox UI/request schemas that must NOT bloat `@helmx/protocol/browser`. */
  const serverOnlyRuntimeExports = [
    'UI_SPEC_PATTERNS',
    'UI_SPEC_SCHEMAS',
    'COMPOSER_COMPLETION_ITEM_SCHEMA',
    'REQUEST_SCHEMA_PATTERNS',
    'CORE_NODE_ID_SCHEMA',
    'CORE_SKILL_ID_SCHEMA',
    'cloneProtocolJsonSchema',
    'extendCoreObjectSchema',
    'SKILL_KITS_STATUS_OPERATION',
    'SKILL_KITS_RECORD_OPERATION',
    'SKILL_KITS_EXPORT_OPERATION',
    'REQUEST_SCHEMAS',
    'ACTION_SPEC_SCHEMAS',
    'ACTION_CLI_RESERVED_FLAG_NAMES',
    'actionCliKebabCase',
    'validateActionCliExtensions',
    'EVENT_PAYLOAD_SCHEMAS',
    'CONVERSATION_DTO_SCHEMAS',
    'assertBoundedPresentationMeta',
    'assertSchemaCompilable',
    'compileValidator',
    'checkSchema',
    'formatValidationIssues',
    'findIssueByPathPrefix',
    'parseOrThrow',
    'validateOrThrow',
    'validatePluginConfigFieldSchema',
    'validatePluginConfigFieldValue',
    'NODE_CORE_OPERATIONS',
    'CONVERSATION_CORE_OPERATIONS',
    'ASK_CORE_OPERATIONS',
    'PROFILE_CORE_OPERATIONS',
    'TEMPLATE_CORE_OPERATIONS',
    'PREFERENCE_CORE_OPERATIONS',
    'MODEL_CORE_OPERATIONS',
    'PROVIDER_CORE_OPERATIONS',
    'CREDENTIAL_CORE_OPERATIONS',
    'AUTH_CORE_OPERATIONS',
    'PLUGIN_CORE_OPERATIONS',
    'SKILL_CORE_OPERATIONS',
    'DISPATCH_TOOLS_CAPABILITY_ID',
    'MODEL_TIERS_CAPABILITY_ID',
    'CONVERSATION_ACTION_GUARD_CAPABILITY_ID',
    'FORK_CWD_RESOLVER_CAPABILITY_ID',
    'OMNIBOX_CORE_OPERATIONS',
    'CORE_OPERATIONS',
    'isInlineSafeMime',
    'sniffBinaryMime',
    'buildSafeContentDisposition',
  ] as const

  const browserRecord = browserExports as Record<string, unknown>
  const rootRecord = rootExports as Record<string, unknown>
  const browserKeys = Object.keys(browserRecord)
  const expectedRootKeys = [...browserKeys, ...serverOnlyRuntimeExports].sort()
  assert.deepEqual(expectedRootKeys, Object.keys(rootRecord).sort())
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
    const item: PluginUiContribution = {
      pluginId: 'demo:plugin',
      surface,
      spec: { id: `spec-${surface}`, label: surface },
    }
    const parsed = parsePluginUiContribution(item)
    assert.ok(parsed !== undefined, `known surface "${surface}" should narrow successfully`)
    assert.equal(parsed.pluginId, 'demo:plugin')
    assert.equal(parsed.surface, surface)
    // Verify the discriminated union narrows by surface
    const narrowed: KnownPluginUiContribution = parsed
    assert.equal(narrowed.spec.id, `spec-${surface}`)
  }

  const invalidCases: Array<{ label: string; value: PluginUiContribution }> = [
    { label: 'unknown surface', value: { pluginId: 'demo:plugin', surface: 'unknown.surface', spec: { id: 'x' } } },
    { label: 'empty surface', value: { pluginId: 'demo:plugin', surface: '', spec: { id: 'x' } } },
    { label: 'prototype-pollution surface', value: { pluginId: 'demo:plugin', surface: '__proto__', spec: { id: 'x' } } },
    { label: 'null spec', value: { pluginId: 'demo:plugin', surface: 'screen', spec: null } },
    { label: 'undefined spec', value: { pluginId: 'demo:plugin', surface: 'screen', spec: undefined } },
    { label: 'array spec', value: { pluginId: 'demo:plugin', surface: 'screen', spec: [] } },
    { label: 'primitive spec', value: { pluginId: 'demo:plugin', surface: 'screen', spec: 'bad' } },
  ]
  for (const c of invalidCases) {
    assert.equal(parsePluginUiContribution(c.value), undefined, `${c.label} must return undefined`)
  }

  // Command shortcut parsing: validates & canonicalizes chord syntax, rejects reserved/invalid/blank/overlong values
  const clean = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c1', title: 'Toggle', shortcut: 'Ctrl+.' },
  })
  assert.ok(clean !== undefined && clean.surface === 'commandPalette')
  assert.equal(clean.spec.shortcut, 'Ctrl+.')

  const trimmed = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c2', title: 'Toggle', shortcut: '  Ctrl+.  ' },
  })
  assert.ok(trimmed !== undefined && trimmed.surface === 'commandPalette')
  assert.equal(trimmed.spec.shortcut, 'Ctrl+.')

  const canonicalized = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c3', title: 'Toggle', shortcut: 'mod+shift+p' },
  })
  assert.ok(canonicalized !== undefined && canonicalized.surface === 'commandPalette')
  assert.equal(canonicalized.spec.shortcut, 'Mod+Shift+P')

  for (const badShortcut of ['', '   ', 'A'.repeat(32), 'Ctrl+K', 'Mod+K', 'Mod+G', 'Ctrl+G', 'N', 'Shift+A', 'A'.repeat(33), 42, null, undefined]) {
    const stripped = parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'commandPalette',
      spec: { id: 'c4', title: 'Toggle', shortcut: badShortcut },
    })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(stripped.spec.shortcut, undefined)
    assert.equal(Object.hasOwn(stripped.spec, 'shortcut'), false)
  }

  // Screen-scoped commands (non-empty screenIds) may declare bare single-letter shortcuts; reserved bare keys are stripped
  const scopedBare = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c4-bare', title: 'New Note', shortcut: 'n', screenIds: ['library'] },
  })
  assert.ok(scopedBare !== undefined && scopedBare.surface === 'commandPalette')
  assert.equal(scopedBare.spec.shortcut, 'N')

  for (const badBare of ['/', 'Escape', 'Enter', 'Space', 'Tab', '0', '.']) {
    const stripped = parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'commandPalette',
      spec: { id: 'c4-bad-bare', title: 'Bad Bare', shortcut: badBare, screenIds: ['library'] },
    })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(Object.hasOwn(stripped.spec, 'shortcut'), false)
  }

  const invalidScreenIdsBare = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c4-empty-screens', title: 'Bad Scope', shortcut: 'N', screenIds: [] },
  })
  assert.ok(invalidScreenIdsBare !== undefined && invalidScreenIdsBare.surface === 'commandPalette')
  assert.equal(Object.hasOwn(invalidScreenIdsBare.spec, 'screenIds'), false)
  assert.equal(Object.hasOwn(invalidScreenIdsBare.spec, 'shortcut'), false)

  // Command target parsing: trims non-empty single-line strings <= 512 chars, strips invalid values
  const targetClean = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c5', title: 'Open', target: '  screen:demo:plugin/main?create=1  ' },
  })
  assert.ok(targetClean !== undefined && targetClean.surface === 'commandPalette')
  assert.equal(targetClean.spec.target, 'screen:demo:plugin/main?create=1')

  const targetBoundary = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: { id: 'c6', title: 'Open', target: 'a'.repeat(512) },
  })
  assert.ok(targetBoundary !== undefined && targetBoundary.surface === 'commandPalette')
  assert.equal(targetBoundary.spec.target, 'a'.repeat(512))

  for (const badTarget of ['', '   ', 'a\nb', 'a'.repeat(513), 42, null, undefined]) {
    const stripped = parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'commandPalette',
      spec: { id: 'c7', title: 'Open', target: badTarget },
    })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(stripped.spec.target, undefined)
    assert.equal(Object.hasOwn(stripped.spec, 'target'), false)
  }

  // Command surfaces & screenIds: valid arrays preserved, malformed/empty/duplicate arrays stripped
  const scopedCmd = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'commandPalette',
    spec: {
      id: 'c8',
      title: 'Scoped',
      target: 'screen:demo:plugin/main',
      surfaces: ['screen', 'conversation'],
      screenIds: ['main', 'editor'],
    },
  })
  assert.ok(scopedCmd !== undefined && scopedCmd.surface === 'commandPalette')
  assert.deepEqual(scopedCmd.spec.surfaces, ['screen', 'conversation'])
  assert.deepEqual(scopedCmd.spec.screenIds, ['main', 'editor'])

  for (const badSurfaces of [[], ['unknown'], ['screen', 'screen'], 'screen', [42]]) {
    const stripped = parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'commandPalette',
      spec: { id: 'c9', title: 'Bad surfaces', surfaces: badSurfaces },
    })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(Object.hasOwn(stripped.spec, 'surfaces'), false)
  }
  for (const badScreenIds of [[], [''], [' padded'], ['main', 'main'], ['a\nb'], 'main']) {
    const stripped = parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'commandPalette',
      spec: { id: 'c10', title: 'Bad screenIds', screenIds: badScreenIds },
    })
    assert.ok(stripped !== undefined && stripped.surface === 'commandPalette')
    assert.equal(Object.hasOwn(stripped.spec, 'screenIds'), false)
  }

  // Workbench panel purpose parsing: preserves declared purpose, strips unknown/non-string values
  const validPurpose = parsePluginUiContribution({
    pluginId: 'demo:plugin',
    surface: 'workbench.panel',
    spec: { id: 'diff-panel', label: 'Diff', purpose: 'workspace-changes' },
  })
  assert.ok(validPurpose !== undefined && validPurpose.surface === 'workbench.panel')
  assert.equal(validPurpose.spec.purpose, 'workspace-changes')

  for (const badPurpose of ['', 'unknown', 'workspace-files', 42, null, undefined]) {
    const stripped = parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'workbench.panel',
      spec: { id: 'bad-purpose', label: 'Diff', purpose: badPurpose },
    })
    assert.ok(stripped !== undefined && stripped.surface === 'workbench.panel')
    assert.equal(stripped.spec.purpose, undefined)
    assert.equal(Object.hasOwn(stripped.spec, 'purpose'), false)
  }

  // Legacy 'command' alias is retired and rejected as unknown surface
  assert.equal(
    parsePluginUiContribution({
      pluginId: 'demo:plugin',
      surface: 'command',
      spec: { id: 'legacy', title: 'Toggle' },
    }),
    undefined,
  )
})

test('isPluginSummaryActive: unified truth table across enabled/status/error combinations', () => {
  const err = { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' as const }
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true }), true)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true, status: 'active' }), true)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: false }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: false, status: 'active' }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: false, status: 'disabled' }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true, status: 'disabled' }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true, status: 'failed' }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true, status: 'failed', error: err }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true, status: 'active', error: err }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: true, error: err }), false)
  assert.equal(browserExports.isPluginSummaryActive({ enabled: false, status: 'failed', error: err }), false)
})

test('validatePluginConfigFieldSchema and validatePluginConfigFieldValue enforce enum and string[] contracts', () => {
  const { validatePluginConfigFieldSchema, validatePluginConfigFieldValue } = rootExports
  const declOpts = { allowSecretDefault: true, requireBooleanFlags: false } as const

  // Valid enum and string[] declarations
  assert.equal(
    validatePluginConfigFieldSchema({ type: 'string', enum: ['fast', 'balanced'], default: 'fast' }, declOpts),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ type: 'number', enum: [1, 2, 4], integer: true, minimum: 1, maximum: 4, default: 2 }, declOpts),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ type: 'string[]', default: ['a', 'b'] }, declOpts),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ type: 'string[]', enum: ['cron', 'webhook', 'manual'], default: ['cron'] }, declOpts),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ type: 'string', format: 'directory', description: '/srv/work' }, declOpts),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ type: 'string', format: 'file', description: '/srv/work/config.json' }, declOpts),
    undefined,
  )

  // Invalid declarations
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
    assert.ok(
      validatePluginConfigFieldSchema(schema, declOpts) !== undefined,
      `expected rejection for ${label}`,
    )
  }
  assert.equal(
    validatePluginConfigFieldSchema({ key: 'model', type: 'string', secret: false, required: true, format: 'model' }, { allowSecretDefault: false, requireBooleanFlags: true }),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ key: 'workDir', type: 'string', secret: false, required: false, format: 'directory' }, { allowSecretDefault: false, requireBooleanFlags: true }),
    undefined,
  )
  assert.equal(
    validatePluginConfigFieldSchema({ key: 'configFile', type: 'string', secret: false, required: false, format: 'file' }, { allowSecretDefault: false, requireBooleanFlags: true }),
    undefined,
  )
  assert.ok(
    validatePluginConfigFieldSchema({ key: 'model', type: 'string', secret: false, required: true, bogus: 1 }, { allowSecretDefault: false, requireBooleanFlags: true }) !== undefined,
  )

  // Runtime value checks
  const enumTags = { type: 'string[]' as const, enum: ['alpha', 'beta'] }
  assert.equal(validatePluginConfigFieldValue(enumTags, []), undefined)
  assert.equal(validatePluginConfigFieldValue(enumTags, ['alpha', 'beta']), undefined)
  assert.ok(validatePluginConfigFieldValue(enumTags, ['alpha', 'gamma']) !== undefined)
  assert.ok(validatePluginConfigFieldValue(enumTags, 'alpha') !== undefined)
  const sparse: unknown[] = []
  sparse[1] = 'alpha'
  assert.ok(validatePluginConfigFieldValue(enumTags, sparse) !== undefined)
})

test('validateActionCliExtensions: enforces shared rules and explicit CLI vs Kernel policy flags', () => {
  const { ACTION_CLI_RESERVED_FLAG_NAMES, actionCliKebabCase, validateActionCliExtensions } = rootExports

  assert.equal(actionCliKebabCase('resumeFromRunId'), 'resume-from-run-id')
  assert.equal(ACTION_CLI_RESERVED_FLAG_NAMES.has('current'), true)
  assert.equal(ACTION_CLI_RESERVED_FLAG_NAMES.has('input'), true)

  const cliPolicy = {
    subject: 'action demo.run',
    fail: (msg: string): never => {
      throw new Error(`CLI:${msg}`)
    },
    requireSchemaObjectType: false,
    requirePropertiesForPositional: false,
    rejectReservedPositionalFields: true,
  } as const

  const kernelPolicy = {
    subject: 'Plugin demo action run',
    fail: (msg: string): never => {
      throw new Error(`KERNEL:${msg}`)
    },
    requireSchemaObjectType: true,
    requirePropertiesForPositional: true,
    rejectReservedPositionalFields: false,
  } as const

  const baseSchema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      script: { type: 'string' },
      cwd: { type: 'string' },
      nodeId: { type: 'string' },
      args: {},
      wait: { type: 'boolean' },
      current: { type: 'string' },
    },
  }

  // Happy path returns defensive normalized copies under both policies
  const validCli = {
    positional: [{ field: 'name', required: true, readFileInto: 'script' }],
    timeoutMs: 0,
    defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['wait'] },
    resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
    jsonFileFields: ['args'],
  }
  const parsed = validateActionCliExtensions(validCli, baseSchema, cliPolicy)
  assert.deepEqual(parsed.positionals, [{ field: 'name', required: true, readFileInto: 'script' }])
  assert.equal(parsed.timeoutMs, 0)
  assert.deepEqual(parsed.defaultCwd, { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['wait'] })
  assert.deepEqual(parsed.resultExtract, { path: ['run', 'result'], requiresFlag: 'wait' })
  assert.deepEqual(parsed.jsonFileFields, [{ field: 'args', flagName: 'args-file' }])
  assert.notEqual(parsed.positionals, validCli.positional)
  assert.notEqual(parsed.resultExtract?.path, validCli.resultExtract.path)
  validateActionCliExtensions(validCli, baseSchema, kernelPolicy)

  // Policy divergence 1: reserved positional field/readFileInto rejected by CLI, allowed by Kernel
  for (const reservedPos of [
    [{ field: 'current' }],
    [{ field: 'name', readFileInto: 'current' }],
  ]) {
    assert.throws(
      () => validateActionCliExtensions({ positional: reservedPos }, baseSchema, cliPolicy),
      /CLI:.*collides with a reserved flag name/,
    )
    validateActionCliExtensions({ positional: reservedPos }, baseSchema, kernelPolicy)
  }

  // Policy divergence 2: schema without explicit `type: 'object'` allowed by CLI, rejected by Kernel
  const typelessSchema = { properties: { cwd: { type: 'string' } } }
  validateActionCliExtensions({ defaultCwd: { field: 'cwd' } }, typelessSchema, cliPolicy)
  assert.throws(
    () => validateActionCliExtensions({ defaultCwd: { field: 'cwd' } }, typelessSchema, kernelPolicy),
    /KERNEL:.*inputSchema is not an object with properties/,
  )

  // Policy divergence 3: empty `positional: []` on schema without `properties` allowed by CLI, rejected by Kernel
  validateActionCliExtensions({ positional: [] }, { type: 'object' }, cliPolicy)
  assert.throws(
    () => validateActionCliExtensions({ positional: [] }, { type: 'object' }, kernelPolicy),
    /KERNEL:.*declared cli\.positional, but inputSchema is not an object with properties/,
  )

  // Shared security & structural invariants: prototype keys, non-plain objects, sparse arrays, flag collisions
  const sparsePath: string[] = []
  sparsePath[1] = 'result'
  const sparseUnless: string[] = []
  sparseUnless[1] = 'wait'
  const sparseJsonFiles: string[] = []
  sparseJsonFiles[1] = 'args'

  const sharedInvalidCases: Array<[unknown, RegExp]> = [
    [null, /cli must be an object/],
    [{ defaultCwd: new Date() }, /cli\.defaultCwd must be an object/],
    [{ defaultCwd: { field: 'cwd', bogus: 1 } }, /unknown key "bogus"/],
    [{ defaultCwd: { field: 'cwd', unlessFields: sparseUnless } }, /unlessFields\[\] must be a non-empty string/],
    [{ resultExtract: { path: ['__proto__'] } }, /path segments must be safe non-empty strings/],
    [{ resultExtract: { path: sparsePath } }, /path segments must be safe non-empty strings/],
    [{ jsonFileFields: sparseJsonFiles }, /jsonFileFields\[\] must be a non-empty string/],
    [{ jsonFileFields: ['args', 'args'] }, /duplicates field "args"/],
    [{ timeoutMs: -1 }, /cli\.timeoutMs/],
    [{ timeoutMs: Number.NaN }, /cli\.timeoutMs/],
    [{ positional: [{ field: 'name' }, { field: 'cwd', required: true }] }, /cannot appear after an optional positional/],
  ]
  for (const [badCli, match] of sharedInvalidCases) {
    assert.throws(
      () => validateActionCliExtensions(badCli as never, baseSchema, cliPolicy),
      match,
    )
    assert.throws(
      () => validateActionCliExtensions(badCli as never, baseSchema, kernelPolicy),
      match,
    )
  }

  // `result-only` collision with inputSchema property
  assert.throws(
    () =>
      validateActionCliExtensions(
        { resultExtract: { path: ['out'] } },
        { type: 'object', properties: { resultOnly: { type: 'boolean' } } },
        kernelPolicy,
      ),
    /result-only.*collides with property "resultOnly"/,
  )
})

test('core-ops/plugins & skills: declarative specs stay structurally valid and security-compliant', () => {
  const {
    CORE_CLI_COMMAND_PATHS,
    CORE_OPERATIONS,
    PLUGIN_CORE_OPERATIONS,
    SKILL_CORE_OPERATIONS,
    SKILL_KITS_ACTION_EXPORT,
    SKILL_KITS_ACTION_RECORD,
    SKILL_KITS_ACTION_STATUS,
    SKILL_KITS_PLUGIN_ID,
    assertSchemaCompilable,
  } = rootExports

  assert.equal(PLUGIN_CORE_OPERATIONS.length, 14)
  assert.equal(SKILL_CORE_OPERATIONS.length, 8)
  assert.ok(CORE_OPERATIONS.length >= PLUGIN_CORE_OPERATIONS.length + SKILL_CORE_OPERATIONS.length)

  const seenKeys = new Set<string>()
  const seenHttpRoutes = new Set<string>()
  const cliPathSet = new Set<string>(CORE_CLI_COMMAND_PATHS)

  const ops: readonly CoreOperationSpec[] = CORE_OPERATIONS
  const pluginOps: readonly CoreOperationSpec[] = PLUGIN_CORE_OPERATIONS
  const skillOps: readonly CoreOperationSpec[] = SKILL_CORE_OPERATIONS

  for (const op of ops) {
    assert.ok(!seenKeys.has(op.key), `duplicate core operation key: ${op.key}`)
    seenKeys.add(op.key)

    const httpRoute = `${op.http.method} ${op.http.path}`
    assert.ok(!seenHttpRoutes.has(httpRoute), `duplicate core HTTP route: ${httpRoute}`)
    seenHttpRoutes.add(httpRoute)

    assertSchemaCompilable(op.inputSchema)
    assertSchemaCompilable(op.outputSchema)
    if (op.http.bodySchema !== undefined) assertSchemaCompilable(op.http.bodySchema)
    if (op.action !== false && op.action.inputSchema !== undefined) {
      assertSchemaCompilable(op.action.inputSchema)
    }
    assert.ok(cliPathSet.has(op.cli.command.join(' ')), `CLI command missing in CORE_CLI_COMMAND_PATHS: ${op.cli.command.join(' ')}`)
  }

  for (const key of ['plugins.install', 'plugins.update', 'plugins.remove'] as const) {
    const op = pluginOps.find((item) => item.key === key)
    assert.ok(op, `missing plugin operation: ${key}`)
    assert.equal(op.action, false, `${key} must remain excluded from core:* actions`)
  }
  for (const key of ['plugins.config_set', 'plugins.enable', 'plugins.disable', 'plugins.reload', 'plugins.rescan'] as const) {
    const op = pluginOps.find((item) => item.key === key)
    assert.ok(op && op.action !== false, `missing actionable plugin operation: ${key}`)
    assert.equal(op.action.scope, undefined)
    assert.equal(op.http.processAuth, undefined)
  }
  for (const key of ['skills.list', 'skills.catalog', 'skills.read'] as const) {
    const op = skillOps.find((item) => item.key === key)
    assert.ok(op && op.action !== false, `missing skill read operation: ${key}`)
    assert.equal(op.action.scope, undefined)
    assert.equal(op.http.processAuth, undefined)
  }
  for (const key of ['skills.save', 'skills.delete'] as const) {
    const op = skillOps.find((item) => item.key === key)
    assert.ok(op && op.action !== false, `missing skill operation: ${key}`)
    assert.equal(op.action.scope, undefined)
    assert.equal(op.http.processAuth, undefined)
  }
  for (const delegatedKey of ['skills.kits_status', 'skills.kits_record', 'skills.kits_export'] as const) {
    const op = skillOps.find((item) => item.key === delegatedKey)
    assert.ok(op, `missing companion kit operation ${delegatedKey}`)
    assert.equal(op.delegate?.pluginId, SKILL_KITS_PLUGIN_ID, `${delegatedKey} must delegate to the kit plugin`)
    assert.equal(op.delegate?.actionId, delegatedKey === 'skills.kits_status' ? SKILL_KITS_ACTION_STATUS : delegatedKey === 'skills.kits_record' ? SKILL_KITS_ACTION_RECORD : SKILL_KITS_ACTION_EXPORT)
  }
})

test('skills.kits_* core operations keep the original HTTP/CLI contract and delegate execution to builtin:skill-kits', () => {
  const {
    CORE_CLI_COMMAND_PATHS,
    CORE_OPERATIONS,
    REQUEST_SCHEMAS,
    SKILL_KITS_ACTION_EXPORT,
    SKILL_KITS_ACTION_RECORD,
    SKILL_KITS_ACTION_STATUS,
    SKILL_KITS_PLUGIN_ID,
    SKILL_KITS_EXPORT_OPERATION,
    SKILL_KITS_RECORD_OPERATION,
    SKILL_KITS_STATUS_OPERATION,
    assertSchemaCompilable,
  } = rootExports
  const status: CoreOperationSpec = SKILL_KITS_STATUS_OPERATION
  const record: CoreOperationSpec = SKILL_KITS_RECORD_OPERATION
  const exp: CoreOperationSpec = SKILL_KITS_EXPORT_OPERATION
  // Original HTTP contract preserved verbatim inside CORE_OPERATIONS (no separate operation list).
  const coreOps = CORE_OPERATIONS as readonly CoreOperationSpec[]
  for (const op of [status, record, exp]) {
    assert.ok(coreOps.some((item) => item.key === op.key), `${op.key} must stay in CORE_OPERATIONS`)
  }
  assert.deepEqual([status.http.method, status.http.path, status.http.queryParams, status.http.bodyMode, status.http.methodNotAllowed], ['GET', '/api/skills/kits', ['nodeId', 'cwd'], 'none', true])
  assert.deepEqual([record.http.method, record.http.path, record.http.pathParams, record.http.pathValidators, record.http.bodyMode, record.http.methodNotAllowed], ['POST', '/api/skills/kits/:id/record', { id: 'id' }, { id: 'id' }, 'optional', true])
  assert.deepEqual([exp.http.method, exp.http.path, exp.http.bodyMode, exp.http.methodNotAllowed], ['POST', '/api/skills/kits/export', 'required', true])
  assert.deepEqual((exp.inputSchema as { properties: Record<string, unknown> }).properties['plugins'], (REQUEST_SCHEMAS.skillKitExport as { properties: Record<string, unknown> }).properties['plugins'])
  assert.deepEqual(Object.keys((record.inputSchema as { properties: Record<string, unknown> }).properties).sort(), ['cwd', 'id', 'nodeId', 'plugins', 'profiles', 'remove', 'templates'])
  assert.deepEqual((record.inputSchema as { required: string[] }).required, ['id'])
  for (const op of [status, record, exp]) {
    assertSchemaCompilable(op.inputSchema)
    assertSchemaCompilable(op.outputSchema)
    if (op.http.bodySchema !== undefined) assertSchemaCompilable(op.http.bodySchema)
    assert.deepEqual(op.delegate?.pluginId, SKILL_KITS_PLUGIN_ID)
    assert.equal(op.http.processAuth, undefined, `${op.key} must default processAuth to 'allow'`)
    assert.ok(op.action !== false && op.action.scope === undefined, `${op.key} must not carry a conversation scope`)
    assert.ok((CORE_CLI_COMMAND_PATHS as readonly string[]).includes(op.cli.command.join(' ')), `static CLI command ${op.cli.command.join(' ')} must stay declared`)
  }
  assert.equal(status.delegate?.actionId, SKILL_KITS_ACTION_STATUS)
  assert.equal(record.delegate?.actionId, SKILL_KITS_ACTION_RECORD)
  assert.equal(exp.delegate?.actionId, SKILL_KITS_ACTION_EXPORT)
  // Exactly the three companion kit operations are delegated today; everything else is kernel-handled.
  assert.deepEqual(
    coreOps.filter((op) => op.delegate !== undefined).map((op) => op.key),
    ['skills.kits_status', 'skills.kits_record', 'skills.kits_export'],
  )
})

test('parsePluginCommandShortcut & matchesPluginCommandShortcut: enforces single-chord grammar, platform Mod, bare keys, reserved list, and IME code matching', () => {
  const dot = parsePluginCommandShortcut('Ctrl+.')
  assert.deepEqual(dot, {
    canonical: 'Ctrl+.',
    primary: 'ctrl',
    bare: false,
    alt: false,
    shift: false,
    key: '.',
    keyLower: '.',
    code: 'Period',
  })
  assert.equal(parsePluginCommandShortcut('shift+alt+mod+p')?.canonical, 'Mod+Alt+Shift+P')
  assert.equal(parsePluginCommandShortcut('Mod+0')?.code, 'Digit0')

  // Screen-scoped bare keys (A-Z only, rejected without allowBareKey)
  assert.equal(parsePluginCommandShortcut('N'), null)
  assert.deepEqual(parsePluginCommandShortcut('n', { allowBareKey: true }), {
    canonical: 'N',
    primary: 'none',
    bare: true,
    alt: false,
    shift: false,
    key: 'N',
    keyLower: 'n',
    code: 'KeyN',
  })
  for (const badBare of ['/', 'Escape', 'Enter', 'Space', 'Tab', '0', '.', 'NA', 'Shift+N']) {
    assert.equal(
      parsePluginCommandShortcut(badBare, { allowBareKey: true }),
      null,
      `expected invalid bare shortcut "${badBare}" to return null`,
    )
  }

  for (const bad of ['', '   ', 'K', 'Shift+A', 'Alt+Shift+P', 'Mod+Ctrl+P', 'Mod+Mod+P', 'Mod+Shift+F1', 'Ctrl+K L']) {
    assert.equal(parsePluginCommandShortcut(bad), null, `expected invalid shortcut "${bad}" to return null`)
  }

  for (const reserved of ['Mod+K', 'Ctrl+K', 'Mod+/', 'Mod+J', 'Mod+I', 'Mod+B', 'Mod+G', 'Ctrl+G', 'Mod+Shift+O', 'Ctrl+Shift+O', 'Ctrl+;', 'Ctrl+L', 'Mod+L', 'Ctrl+O']) {
    assert.equal(isReservedPluginCommandShortcut(reserved), true, `expected ${reserved} to be reserved`)
    assert.equal(matchesPluginCommandShortcut({ key: '.', code: 'Period', ctrlKey: true, metaKey: true }, reserved), false)
  }
  assert.equal(isReservedPluginCommandShortcut('Ctrl+.'), false)
  assert.equal(isReservedPluginCommandShortcut('N', { allowBareKey: true }), false)
  assert.equal(pluginShortcutConflictKey('Mod+P'), pluginShortcutConflictKey('Ctrl+P'))
  assert.notEqual(
    pluginShortcutConflictKey('N', { allowBareKey: true }),
    pluginShortcutConflictKey('Mod+N'),
    'bare key conflict bucket must remain disjoint from Mod/Ctrl chords',
  )

  assert.equal(matchesPluginCommandShortcut({ key: '.', ctrlKey: true }, 'Ctrl+.'), true)
  assert.equal(matchesPluginCommandShortcut({ key: '。', code: 'Period', ctrlKey: true }, 'Ctrl+.'), true)
  assert.equal(matchesPluginCommandShortcut({ key: 'Process', code: 'Period', keyCode: 229, ctrlKey: true, isComposing: false }, 'Ctrl+.'), true)
  assert.equal(matchesPluginCommandShortcut({ key: '.', ctrlKey: true, isComposing: true }, 'Ctrl+.'), false)
  assert.equal(matchesPluginCommandShortcut({ key: '.', ctrlKey: true, metaKey: true }, 'Ctrl+.'), false)

  // Strict platform Mod semantics: Apple requires metaKey && !ctrlKey; non-Apple requires ctrlKey && !metaKey
  assert.equal(matchesPluginCommandShortcut({ key: 'p', metaKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: true }), true)
  assert.equal(matchesPluginCommandShortcut({ key: 'p', ctrlKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'p', metaKey: true, ctrlKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'p', ctrlKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: false }), true)
  assert.equal(matchesPluginCommandShortcut({ key: 'p', metaKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: false }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'p', ctrlKey: true, metaKey: true, shiftKey: true }, 'Mod+Shift+P', { apple: false }), false)

  // Bare key matching: requires allowBareKey and rejects any held modifier or IME composition / keyCode 229
  assert.equal(matchesPluginCommandShortcut({ key: 'n' }, 'N'), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'n' }, 'N', { allowBareKey: true }), true)
  assert.equal(matchesPluginCommandShortcut({ key: 'N', code: 'KeyN' }, 'n', { allowBareKey: true }), true)
  assert.equal(matchesPluginCommandShortcut({ key: 'n', shiftKey: true }, 'N', { allowBareKey: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'n', ctrlKey: true }, 'N', { allowBareKey: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'n', metaKey: true }, 'N', { allowBareKey: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'n', altKey: true }, 'N', { allowBareKey: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'n', isComposing: true }, 'N', { allowBareKey: true }), false)
  assert.equal(matchesPluginCommandShortcut({ key: 'Process', code: 'KeyN', keyCode: 229, isComposing: false }, 'N', { allowBareKey: true }), false)

  // Platform shortcut display formatting
  assert.equal(formatShortcutDisplay('Mod+K', { apple: true }), '⌘K')
  assert.equal(formatShortcutDisplay('Mod+K', { apple: false }), 'Ctrl+K')
  assert.equal(formatShortcutDisplay('Mod+Shift+O', { apple: true }), '⌘⇧O')
  assert.equal(formatShortcutDisplay('Mod+Shift+O', { apple: false }), 'Ctrl+Shift+O')
  assert.equal(formatShortcutDisplay('Mod+Alt+T', { apple: true }), '⌘⌥T')
  assert.equal(formatShortcutDisplay('Mod+Alt+T', { apple: false }), 'Ctrl+Alt+T')
  assert.equal(formatShortcutDisplay('Alt+W', { apple: true }), '⌥W')
  assert.equal(formatShortcutDisplay('Alt+W', { apple: false }), 'Alt+W')
  assert.equal(formatShortcutDisplay('Alt+↑', { apple: true }), '⌥↑')
  assert.equal(formatShortcutDisplay('Alt+↑', { apple: false }), 'Alt+↑')
  assert.equal(formatShortcutDisplay('Mod+Enter', { apple: true }), '⌘Enter')
  assert.equal(formatShortcutDisplay('Mod+Enter', { apple: false }), 'Ctrl+Enter')
  assert.equal(formatShortcutDisplay('Mod+=', { apple: true }), '⌘=')
  assert.equal(formatShortcutDisplay('Ctrl+Shift+=', { apple: false }), 'Ctrl+Shift+=')
  assert.equal(formatShortcutDisplay('Ctrl+.', { apple: true }), 'Ctrl+.')
  assert.equal(formatShortcutDisplay('Ctrl+Shift+/', { apple: true }), 'Ctrl+Shift+/')
  assert.equal(formatShortcutDisplay('Ctrl+Shift+/', { apple: false }), 'Ctrl+Shift+/')
  assert.equal(formatShortcutDisplay('n', { apple: true }), 'N')
  assert.equal(formatShortcutDisplay('n', { apple: false }), 'N')
  assert.equal(formatShortcutDisplay('Esc × 2', { apple: true }), 'Esc × 2')
  assert.equal(typeof isApplePlatform(), 'boolean')
})
