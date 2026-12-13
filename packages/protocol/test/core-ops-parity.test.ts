import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ASK_CORE_OPERATIONS,
  AUTH_CORE_OPERATIONS,
  CONVERSATION_CORE_OPERATIONS,
  CONVERSATION_DTO_SCHEMAS,
  CORE_CLI_COMMAND_PATHS,
  CORE_HTTP_ROUTES,
  CORE_OPERATIONS,
  CREDENTIAL_CORE_OPERATIONS,
  HelmxError,
  MODEL_CORE_OPERATIONS,
  NODE_CORE_OPERATIONS,
  OMNIBOX_CORE_OPERATIONS,
  PLUGIN_CORE_OPERATIONS,
  PREFERENCE_CORE_OPERATIONS,
  PROFILE_CORE_OPERATIONS,
  PROVIDER_CORE_OPERATIONS,
  SKILL_CORE_OPERATIONS,
  TEMPLATE_CORE_OPERATIONS,
  assertSchemaCompilable,
  validateOrThrow,
  type CoreOperationSpec,
} from '../src/index.js'

const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

function schemaProperties(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema['properties']
  return props !== null && typeof props === 'object' && !Array.isArray(props)
    ? (props as Record<string, unknown>)
    : {}
}

function queryParamFieldEntries(
  queryParams: CoreOperationSpec['http']['queryParams'],
): Array<readonly [queryKey: string, fieldName: string]> {
  if (!queryParams) return []
  if (Array.isArray(queryParams)) {
    return (queryParams as readonly string[]).map((name) => [name, name] as const)
  }
  return Object.entries(queryParams as Readonly<Record<string, string>>)
}

test('CORE_OPERATIONS aggregates all 7 core domains with unique keys, valid schemas/HTTP routes, and CLI path parity', () => {
  const expectedMerged: readonly CoreOperationSpec[] = [
    ...NODE_CORE_OPERATIONS,
    ...CONVERSATION_CORE_OPERATIONS,
    ...ASK_CORE_OPERATIONS,
    ...PROFILE_CORE_OPERATIONS,
    ...MODEL_CORE_OPERATIONS,
    ...PROVIDER_CORE_OPERATIONS,
    ...CREDENTIAL_CORE_OPERATIONS,
    ...AUTH_CORE_OPERATIONS,
    ...PLUGIN_CORE_OPERATIONS,
    ...SKILL_CORE_OPERATIONS,
    ...OMNIBOX_CORE_OPERATIONS,
    ...TEMPLATE_CORE_OPERATIONS,
    ...PREFERENCE_CORE_OPERATIONS,
  ]
  assert.deepEqual(CORE_OPERATIONS, expectedMerged)

  const expectedNamespaces = [
    'asks',
    'auth',
    'conversations',
    'credentials',
    'models',
    'nodes',
    'omnibox',
    'plugins',
    'preferences',
    'profiles',
    'providers',
    'skills',
    'templates',
  ]
  const actualNamespaces = [...new Set(CORE_OPERATIONS.map((op) => op.domain))].sort()
  assert.deepEqual(actualNamespaces, expectedNamespaces)

  const seenKeys = new Set<string>()
  const seenHttpRoutes = new Set<string>()
  const cliPathSet = new Set<string>(CORE_CLI_COMMAND_PATHS)
  const opsByCliCommand = new Map<string, CoreOperationSpec[]>()

  for (const op of CORE_OPERATIONS as readonly CoreOperationSpec[]) {
    assert.equal(op.key, `${op.domain}.${op.id}`, `key must equal "<domain>.<id>" for ${op.key}`)
    assert.ok(!seenKeys.has(op.key), `duplicate operation key: ${op.key}`)
    seenKeys.add(op.key)

    assert.ok(typeof op.description === 'string' && op.description.trim().length > 0, `empty description on ${op.key}`)

    assert.ok(VALID_HTTP_METHODS.has(op.http.method), `invalid HTTP method on ${op.key}: ${op.http.method}`)
    assert.ok(op.http.path.startsWith('/api/'), `HTTP path must start with /api/ on ${op.key}: ${op.http.path}`)
    const httpRoute = `${op.http.method} ${op.http.path}`
    assert.ok(!seenHttpRoutes.has(httpRoute), `duplicate HTTP route ${httpRoute}`)
    seenHttpRoutes.add(httpRoute)

    const canonicalRoute = CORE_HTTP_ROUTES[op.key as keyof typeof CORE_HTTP_ROUTES]
    assert.ok(canonicalRoute !== undefined, `missing CORE_HTTP_ROUTES entry for ${op.key}`)
    assert.deepEqual(
      {
        method: op.http.method,
        path: op.http.path,
        pathParams: op.http.pathParams,
        queryParams: op.http.queryParams,
        bodyMode: op.http.bodyMode,
        controlBodyFields: op.http.controlBodyFields,
      },
      {
        method: canonicalRoute.method,
        path: canonicalRoute.path,
        pathParams: 'pathParams' in canonicalRoute ? canonicalRoute.pathParams : undefined,
        queryParams: 'queryParams' in canonicalRoute ? canonicalRoute.queryParams : undefined,
        bodyMode: canonicalRoute.bodyMode,
        controlBodyFields: 'controlBodyFields' in canonicalRoute ? canonicalRoute.controlBodyFields : undefined,
      },
      `${op.key}: CORE_OPERATIONS http routing fields must match CORE_HTTP_ROUTES verbatim`,
    )

    if (op.http.bodyMode === 'none') {
      assert.equal(op.http.bodySchema, undefined, `${op.key} has bodyMode: 'none' and must not declare bodySchema`)
    }

    assertSchemaCompilable(op.inputSchema)
    assertSchemaCompilable(op.outputSchema)
    if (op.http.bodySchema !== undefined) {
      assertSchemaCompilable(op.http.bodySchema)
    }
    if (op.action !== false && op.action.inputSchema !== undefined) {
      assertSchemaCompilable(op.action.inputSchema)
    }

    const inputProps = schemaProperties(op.inputSchema)

    // Verify URL :param segments and pathValidators map cleanly onto inputSchema properties.
    const urlParams = new Set<string>()
    for (const match of op.http.path.matchAll(/:([A-Za-z0-9_]+)/g)) {
      const paramName = match[1]!
      urlParams.add(paramName)
      const fieldName = op.http.pathParams?.[paramName] ?? paramName
      assert.ok(
        Object.hasOwn(inputProps, fieldName),
        `${op.key}: path param :${paramName} -> "${fieldName}" missing in inputSchema.properties`,
      )
    }
    if (op.http.pathParams) {
      for (const paramName of Object.keys(op.http.pathParams)) {
        assert.ok(urlParams.has(paramName), `${op.key}: pathParams.${paramName} not present in ${op.http.path}`)
      }
    }
    if (op.http.pathValidators) {
      for (const paramName of Object.keys(op.http.pathValidators)) {
        assert.ok(urlParams.has(paramName), `${op.key}: pathValidators.${paramName} not present in ${op.http.path}`)
      }
    }

    for (const [, fieldName] of queryParamFieldEntries(op.http.queryParams)) {
      assert.ok(
        Object.hasOwn(inputProps, fieldName),
        `${op.key}: query field "${fieldName}" missing in inputSchema.properties`,
      )
    }

    assert.ok(op.cli.command.length > 0, `${op.key}: cli.command must not be empty`)
    const cmdPath = op.cli.command.join(' ')
    assert.ok(
      cliPathSet.has(cmdPath),
      `${op.key}: CLI command "${cmdPath}" missing in CORE_CLI_COMMAND_PATHS`,
    )
    if (op.cli.positional) {
      for (const pos of op.cli.positional) {
        assert.ok(
          Object.hasOwn(inputProps, pos.field),
          `${op.key}: cli.positional field "${pos.field}" missing in inputSchema.properties`,
        )
      }
    }
    if (op.cli.flagAliases) {
      for (const propName of Object.keys(op.cli.flagAliases)) {
        assert.ok(
          Object.hasOwn(inputProps, propName),
          `${op.key}: cli.flagAliases key "${propName}" missing in inputSchema.properties`,
        )
      }
    }

    const group = opsByCliCommand.get(cmdPath) ?? []
    group.push(op)
    opsByCliCommand.set(cmdPath, group)
  }

  // Verify sharedCommand invariants: colliding cli.command entries must opt into sharedCommand: true
  // and stay compatible across domain, positional definitions, and flag aliases.
  for (const [cmdPath, group] of opsByCliCommand) {
    if (group.length > 1) {
      const domains = new Set(group.map((op) => op.domain))
      assert.equal(domains.size, 1, `shared CLI command "${cmdPath}" spans incompatible domains: ${[...domains].join(', ')}`)

      const fieldToFlag = new Map<string, string>()
      const flagToField = new Map<string, string>()
      let referencePositional: readonly unknown[] | undefined

      for (const op of group) {
        assert.equal(
          op.cli.sharedCommand,
          true,
          `CLI command collision on "${cmdPath}": ${op.key} must declare sharedCommand: true`,
        )
        if (op.cli.positional !== undefined) {
          if (referencePositional === undefined) {
            referencePositional = op.cli.positional
          } else {
            assert.deepEqual(
              op.cli.positional,
              referencePositional,
              `shared CLI command "${cmdPath}" has divergent positional definitions on ${op.key}`,
            )
          }
        }
        if (op.cli.flagAliases) {
          for (const [field, flag] of Object.entries(op.cli.flagAliases)) {
            const existingFlag = fieldToFlag.get(field)
            assert.ok(
              existingFlag === undefined || existingFlag === flag,
              `shared CLI command "${cmdPath}" maps field "${field}" to conflicting flags: ${existingFlag} vs ${flag}`,
            )
            fieldToFlag.set(field, flag)

            const existingField = flagToField.get(flag)
            assert.ok(
              existingField === undefined || existingField === field,
              `shared CLI command "${cmdPath}" maps flag "--${flag}" to conflicting fields: ${existingField} vs ${field}`,
            )
            flagToField.set(flag, field)
          }
        }
      }
    }
  }
})

test('CORE_OPERATIONS enforces exact action exclusion and governance scope security invariants across all domains', () => {
  /**
   * Frozen allowlist of Core Operations permitted to declare `action: false` (every entry requires an explicit
   * security red-line or UI/view-helper rationale). Business mutations such as `conversations.bulk_delete` and
   * `skills.{save,delete}` must remain actionable `core:*` operations.
   */
  const ALLOWED_NON_ACTION_CORE_OPERATIONS: Readonly<Record<string, string>> = {
    'nodes.issue':
      'Security red line: issues a one-time plaintext node JOIN token; must remain human HTTP/CLI only.',
    'providers.list':
      'Security red line: exposes raw upstream gateway configuration; agents inspect sanitized summaries via core:models.providers.',
    'providers.set':
      'Security red line: mutates upstream LLM gateway endpoints and routing; must remain human HTTP/CLI only.',
    'credentials.list':
      'Security red line: enumerates encrypted server credential IDs; must remain human HTTP/CLI only.',
    'credentials.set':
      'Security red line: writes secret API keys/tokens; secrets must never enter model/action context.',
    'credentials.delete':
      'Security red line: deletes encrypted server credentials; must remain human HTTP/CLI only.',
    'auth.status':
      'Pre-auth bootstrap/session status probe for Web/CLI login flows; not an in-session capability.',
    'auth.setup':
      'Security red line: initializes admin password and issues plaintext auth token; human HTTP/CLI only.',
    'auth.login':
      'Security red line: exchanges admin password for plaintext auth token; human HTTP/CLI only.',
    'plugins.install':
      'Security red line: installs arbitrary trusted in-process Node plugin packages; human HTTP/CLI only.',
    'plugins.update':
      'Security red line: downloads and replaces trusted in-process plugin code; human HTTP/CLI only.',
    'plugins.remove':
      'Security red line: uninstalls and removes plugin packages from disk; human HTTP/CLI only.',
    'omnibox.search':
      'Web/CLI interactive Mod+K Omnibox aggregate view helper across UI screens/commands/resources; agents search via core:conversations.search and domain actions.',
    'omnibox.suggest':
      'Web/CLI interactive Mod+K Omnibox empty-state surface suggestion view helper across active UI providers; agents query domain actions directly.',
  }

  const expectedNonActionKeys = new Set(Object.keys(ALLOWED_NON_ACTION_CORE_OPERATIONS))
  assert.equal(
    expectedNonActionKeys.has('conversations.bulk_delete'),
    false,
    'conversations.bulk_delete must be an actionable core:* operation, never excluded with action: false',
  )

  const actualNonActionKeys = new Set<string>()
  const byKey = new Map<string, CoreOperationSpec>()

  for (const op of CORE_OPERATIONS as readonly CoreOperationSpec[]) {
    byKey.set(op.key, op)
    if (op.action === false) {
      actualNonActionKeys.add(op.key)
    } else {
      assert.equal(
        op.action.exposeToPrompt,
        false,
        `core:* action ${op.key} must keep exposeToPrompt: false`,
      )
    }
  }

  for (const [key, rationale] of Object.entries(ALLOWED_NON_ACTION_CORE_OPERATIONS)) {
    assert.ok(rationale.trim().length > 0, `non-action entry ${key} must document a non-empty rationale`)
    const op = byKey.get(key)
    assert.ok(op !== undefined, `missing expected security/non-action operation ${key}`)
    assert.equal(op.action, false, `SECURITY RED LINE: ${key} must keep action: false`)
  }
  assert.deepEqual(
    [...actualNonActionKeys].sort(),
    [...expectedNonActionKeys].sort(),
    'non-action operation set must match the frozen ALLOWED_NON_ACTION_CORE_OPERATIONS allowlist',
  )

  // Verify models.default_get matches core:models action contract (`idempotent: true`, shared CLI command)
  const modelsDefaultGet = byKey.get('models.default_get')
  assert.ok(modelsDefaultGet && modelsDefaultGet.action !== false)
  assert.equal(modelsDefaultGet.action.idempotent, true)

  // Verify full agent-human parity: core:* operations carry no Watchdog ownership/no-conversation scope locks
  // and default processAuth to 'allow' (credentials.* stays action: false for LLM secret hygiene while allowing CLI/process token).
  for (const key of [
    'nodes.remove',
    'nodes.upgrade',
    'nodes.auto_upgrade_retry',
    'nodes.forward_stop',
    'asks.answer',
    'asks.cancel',
    'plugins.config_set',
    'plugins.enable',
    'plugins.disable',
    'plugins.reload',
    'plugins.rescan',
    'skills.list',
    'skills.catalog',
    'skills.read',
    'skills.save',
    'skills.delete',
    'skills.kits_status',
    'skills.kits_record',
    'skills.kits_export',
    'templates.save',
    'templates.delete',
  ]) {
    const op = byKey.get(key)
    assert.ok(op && op.action !== false, `missing actionable parity operation ${key}`)
    assert.equal(op.action.scope, undefined, `${key} must not enforce retired conversation scope restrictions`)
    assert.equal(op.http.processAuth, undefined, `${key} must default processAuth to 'allow'`)
  }

  // Companion kit operations keep their core:* identity (run_action / Workflow callers unchanged) while the
  // execution is delegated to the `builtin:skill-kits` plugin; only plugin-owned operations carry `delegate`.
  for (const key of ['skills.kits_status', 'skills.kits_record', 'skills.kits_export']) {
    const op = byKey.get(key)
    assert.ok(op, `missing delegated companion kit operation ${key}`)
    assert.equal(op.delegate?.pluginId, 'builtin:skill-kits', `${key} must delegate to builtin:skill-kits`)
    assert.ok(op.delegate?.actionId, `${key} must name its delegate action`)
  }
  const delegated = (CORE_OPERATIONS as readonly CoreOperationSpec[]).filter((op) => op.delegate !== undefined)
  assert.deepEqual(delegated.map((op) => op.key), ['skills.kits_status', 'skills.kits_record', 'skills.kits_export'])

  for (const key of ['credentials.set', 'credentials.delete']) {
    const op = byKey.get(key)
    assert.ok(op && op.action === false, `${key} must keep action: false to protect plaintext secrets from LLM context`)
    assert.equal(op.http.processAuth, undefined, `${key} must allow CLI/process tokens`)
  }
})

test('CONVERSATION_DTO_SCHEMAS.summary validates optional forkedFrom lineage orthogonally to parentConversationId', () => {
  const baseSummary = {
    id: 2,
    profileId: 'assistant',
    title: 'Forked Chat',
    tags: [],
    cwd: '/workspace',
    model: 'faux/faux-1',
    thinkingLevel: 'off',
    status: 'idle',
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    stateChangeSeq: 1,
    completionSeq: 0,
    ownedBy: 'human',
  }

  assert.doesNotThrow(() => validateOrThrow(CONVERSATION_DTO_SCHEMAS.summary, baseSummary, 'invalid summary'))
  assert.doesNotThrow(() =>
    validateOrThrow(
      CONVERSATION_DTO_SCHEMAS.summary,
      {
        ...baseSummary,
        forkedFrom: { conversationId: 1 },
      },
      'invalid summary',
    ),
  )
  assert.doesNotThrow(() =>
    validateOrThrow(
      CONVERSATION_DTO_SCHEMAS.summary,
      {
        ...baseSummary,
        parentConversationId: 1,
        forkedFrom: { conversationId: 1, entryId: 12 },
      },
      'invalid summary',
    ),
  )

  for (const badForkedFrom of [
    {},
    { conversationId: 0 },
    { conversationId: -1 },
    { conversationId: 1.5 },
    { conversationId: 1, entryId: 0 },
    { conversationId: 1, entryId: -2 },
    { conversationId: 1, entryId: 2, extra: true },
  ]) {
    assert.throws(
      () => validateOrThrow(CONVERSATION_DTO_SCHEMAS.summary, { ...baseSummary, forkedFrom: badForkedFrom }, 'invalid summary'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      `expected invalid forkedFrom ${JSON.stringify(badForkedFrom)} to fail schema validation`,
    )
  }
})
