import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ASK_CORE_OPERATIONS, AUTH_CORE_OPERATIONS, CONVERSATION_CORE_OPERATIONS, CONVERSATION_DTO_SCHEMAS,
  CORE_CLI_COMMAND_PATHS, CORE_HTTP_ROUTES, CORE_OPERATIONS, CREDENTIAL_CORE_OPERATIONS,
  MODEL_CORE_OPERATIONS, NODE_CORE_OPERATIONS, OMNIBOX_CORE_OPERATIONS, PLUGIN_CORE_OPERATIONS,
  PREFERENCE_CORE_OPERATIONS, PROFILE_CORE_OPERATIONS, PROVIDER_CORE_OPERATIONS, REQUEST_SCHEMAS,
  SKILL_CORE_OPERATIONS, SKILL_KITS_ACTION_EXPORT, SKILL_KITS_ACTION_RECORD, SKILL_KITS_ACTION_STATUS,
  SKILL_KITS_EXPORT_OPERATION, SKILL_KITS_PLUGIN_ID, SKILL_KITS_RECORD_OPERATION, SKILL_KITS_STATUS_OPERATION,
  TEMPLATE_CORE_OPERATIONS, assertSchemaCompilable, compileValidator, validateOrThrow, type CoreOperationSpec,
} from '../src/index.js'
import { assertHelmxError, makeSummary } from './helpers/assert.js'

const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

function schemaProperties(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema['properties']
  return props !== null && typeof props === 'object' && !Array.isArray(props) ? (props as Record<string, unknown>) : {}
}

function queryParamFieldEntries(queryParams: CoreOperationSpec['http']['queryParams']): Array<readonly [string, string]> {
  if (!queryParams) return []
  return Array.isArray(queryParams)
    ? (queryParams as readonly string[]).map((name) => [name, name] as const)
    : Object.entries(queryParams as Readonly<Record<string, string>>)
}

test('CORE_OPERATIONS aggregates all 13 core domains with unique keys, valid schemas/HTTP routes, and CLI path parity', () => {
  const expectedMerged: readonly CoreOperationSpec[] = [
    ...NODE_CORE_OPERATIONS, ...CONVERSATION_CORE_OPERATIONS, ...ASK_CORE_OPERATIONS,
    ...PROFILE_CORE_OPERATIONS, ...MODEL_CORE_OPERATIONS, ...PROVIDER_CORE_OPERATIONS,
    ...CREDENTIAL_CORE_OPERATIONS, ...AUTH_CORE_OPERATIONS, ...PLUGIN_CORE_OPERATIONS,
    ...SKILL_CORE_OPERATIONS, ...OMNIBOX_CORE_OPERATIONS, ...TEMPLATE_CORE_OPERATIONS,
    ...PREFERENCE_CORE_OPERATIONS,
  ]
  assert.deepEqual(CORE_OPERATIONS, expectedMerged)
  assert.deepEqual(
    [
      NODE_CORE_OPERATIONS.length, PROFILE_CORE_OPERATIONS.length, MODEL_CORE_OPERATIONS.length,
      PROVIDER_CORE_OPERATIONS.length, CREDENTIAL_CORE_OPERATIONS.length, AUTH_CORE_OPERATIONS.length,
      PLUGIN_CORE_OPERATIONS.length, SKILL_CORE_OPERATIONS.length,
    ],
    [11, 5, 7, 2, 3, 3, 14, 8],
  )
  assert.deepEqual(
    [...new Set(CORE_OPERATIONS.map((op) => op.domain))].sort(),
    ['asks', 'auth', 'conversations', 'credentials', 'models', 'nodes', 'omnibox', 'plugins', 'preferences', 'profiles', 'providers', 'skills', 'templates'],
  )

  const seenKeys = new Set<string>()
  const seenHttpRoutes = new Set<string>()
  const cliPathSet = new Set<string>(CORE_CLI_COMMAND_PATHS)
  const opsByCliCommand = new Map<string, CoreOperationSpec[]>()

  for (const op of CORE_OPERATIONS as readonly CoreOperationSpec[]) {
    assert.equal(op.key, `${op.domain}.${op.id}`, `key mismatch on ${op.key}`)
    assert.ok(!seenKeys.has(op.key), `duplicate operation key: ${op.key}`)
    seenKeys.add(op.key)
    assert.ok(typeof op.description === 'string' && op.description.trim().length > 0, `empty description on ${op.key}`)
    assert.ok(VALID_HTTP_METHODS.has(op.http.method), `invalid HTTP method on ${op.key}`)
    assert.ok(op.http.path.startsWith('/api/'), `HTTP path must start with /api/ on ${op.key}`)

    const httpRoute = `${op.http.method} ${op.http.path}`
    assert.ok(!seenHttpRoutes.has(httpRoute), `duplicate HTTP route ${httpRoute}`)
    seenHttpRoutes.add(httpRoute)

    const canonical = CORE_HTTP_ROUTES[op.key as keyof typeof CORE_HTTP_ROUTES]
    assert.ok(canonical !== undefined, `missing CORE_HTTP_ROUTES entry for ${op.key}`)
    assert.deepEqual(
      {
        method: op.http.method, path: op.http.path, pathParams: op.http.pathParams,
        queryParams: op.http.queryParams, bodyMode: op.http.bodyMode, controlBodyFields: op.http.controlBodyFields,
      },
      {
        method: canonical.method, path: canonical.path,
        pathParams: 'pathParams' in canonical ? canonical.pathParams : undefined,
        queryParams: 'queryParams' in canonical ? canonical.queryParams : undefined,
        bodyMode: canonical.bodyMode,
        controlBodyFields: 'controlBodyFields' in canonical ? canonical.controlBodyFields : undefined,
      },
      `${op.key}: CORE_OPERATIONS http routing fields must match CORE_HTTP_ROUTES`,
    )
    if (op.http.bodyMode === 'none') assert.equal(op.http.bodySchema, undefined, `${op.key} must not declare bodySchema`)

    assertSchemaCompilable(op.inputSchema)
    assertSchemaCompilable(op.outputSchema)
    if (op.http.bodySchema !== undefined) assertSchemaCompilable(op.http.bodySchema)
    if (op.action !== false && op.action.inputSchema !== undefined) assertSchemaCompilable(op.action.inputSchema)

    const inputProps = schemaProperties(op.inputSchema)
    const urlParams = new Set<string>()
    for (const match of op.http.path.matchAll(/:([A-Za-z0-9_]+)/g)) {
      const paramName = match[1]!
      urlParams.add(paramName)
      const fieldName = op.http.pathParams?.[paramName] ?? paramName
      assert.ok(Object.hasOwn(inputProps, fieldName), `${op.key}: :${paramName} -> "${fieldName}" missing in inputSchema`)
    }
    for (const p of Object.keys(op.http.pathParams ?? {})) assert.ok(urlParams.has(p), `${op.key}: pathParams.${p} missing in URL`)
    for (const p of Object.keys(op.http.pathValidators ?? {})) assert.ok(urlParams.has(p), `${op.key}: pathValidators.${p} missing in URL`)
    for (const [, f] of queryParamFieldEntries(op.http.queryParams)) assert.ok(Object.hasOwn(inputProps, f), `${op.key}: query "${f}" missing in inputSchema`)

    assert.ok(op.cli.command.length > 0, `${op.key}: cli.command empty`)
    const cmdPath = op.cli.command.join(' ')
    assert.ok(cliPathSet.has(cmdPath), `${op.key}: CLI command "${cmdPath}" missing in CORE_CLI_COMMAND_PATHS`)
    for (const pos of op.cli.positional ?? []) assert.ok(Object.hasOwn(inputProps, pos.field), `${op.key}: positional "${pos.field}" missing`)
    for (const prop of Object.keys(op.cli.flagAliases ?? {})) assert.ok(Object.hasOwn(inputProps, prop), `${op.key}: flagAlias "${prop}" missing`)

    const group = opsByCliCommand.get(cmdPath) ?? []
    group.push(op)
    opsByCliCommand.set(cmdPath, group)
  }

  for (const [cmdPath, group] of opsByCliCommand) {
    if (group.length <= 1) continue
    assert.equal(new Set(group.map((op) => op.domain)).size, 1, `shared CLI "${cmdPath}" spans domains`)
    const fieldToFlag = new Map<string, string>()
    const flagToField = new Map<string, string>()
    let refPositional: readonly unknown[] | undefined
    for (const op of group) {
      assert.equal(op.cli.sharedCommand, true, `CLI collision on "${cmdPath}": ${op.key} must set sharedCommand: true`)
      if (op.cli.positional !== undefined) {
        if (refPositional === undefined) refPositional = op.cli.positional
        else assert.deepEqual(op.cli.positional, refPositional, `divergent positionals on "${cmdPath}"`)
      }
      for (const [field, flag] of Object.entries(op.cli.flagAliases ?? {})) {
        assert.ok((fieldToFlag.get(field) ?? flag) === flag, `conflicting flag for "${field}" on "${cmdPath}"`)
        assert.ok((flagToField.get(flag) ?? field) === field, `conflicting field for "--${flag}" on "${cmdPath}"`)
        fieldToFlag.set(field, flag)
        flagToField.set(flag, field)
      }
    }
  }
})

test('CORE_OPERATIONS enforces action exclusion allowlist, domain policies, and companion skill-kit delegation', () => {
  const ALLOWED_NON_ACTION: Readonly<Record<string, string>> = {
    'nodes.issue': 'Issues one-time plaintext node JOIN token; human HTTP/CLI only.',
    'providers.list': 'Exposes raw upstream gateway config; agents use core:models.providers.',
    'providers.set': 'Mutates upstream LLM gateway endpoints; human HTTP/CLI only.',
    'credentials.list': 'Enumerates encrypted credential IDs; human HTTP/CLI only.',
    'credentials.set': 'Writes secret API keys/tokens; never enters LLM context.',
    'credentials.delete': 'Deletes encrypted server credentials; human HTTP/CLI only.',
    'auth.status': 'Pre-auth bootstrap/session status probe; not an in-session capability.',
    'auth.setup': 'Initializes admin password and issues plaintext token; human HTTP/CLI only.',
    'auth.login': 'Exchanges admin password for plaintext token; human HTTP/CLI only.',
    'plugins.install': 'Installs arbitrary in-process Node plugin packages; human HTTP/CLI only.',
    'plugins.update': 'Replaces in-process plugin code; human HTTP/CLI only.',
    'plugins.remove': 'Uninstalls plugin packages from disk; human HTTP/CLI only.',
    'omnibox.search': 'Interactive Mod+K Omnibox UI view helper.',
    'omnibox.suggest': 'Interactive Mod+K Omnibox empty-state suggestion view helper.',
  }
  assert.equal('conversations.bulk_delete' in ALLOWED_NON_ACTION, false)

  const actualNonAction: string[] = []
  const byKey = new Map<string, CoreOperationSpec>()
  for (const op of CORE_OPERATIONS as readonly CoreOperationSpec[]) {
    byKey.set(op.key, op)
    if (op.action === false) actualNonAction.push(op.key)
    else assert.equal(op.action.exposeToPrompt, false, `${op.key} must keep exposeToPrompt: false`)
  }
  for (const [key, rationale] of Object.entries(ALLOWED_NON_ACTION)) {
    assert.ok(rationale.trim().length > 0)
    assert.equal(byKey.get(key)?.action, false, `SECURITY RED LINE: ${key} must keep action: false`)
  }
  assert.deepEqual(actualNonAction.sort(), Object.keys(ALLOWED_NON_ACTION).sort())

  // Domain-specific policies: profiles 405 & PUT/action split, providers 405 & action:false, nodes.issue/dirs, models.default_get
  for (const op of PROFILE_CORE_OPERATIONS) {
    assert.deepEqual([op.domain, op.http.methodNotAllowed, op.action !== false], ['profiles', true, true])
  }
  const profUpdate = byKey.get('profiles.update')!
  assert.deepEqual([profUpdate.http.method, profUpdate.http.pathParams?.id, profUpdate.http.bodySchema !== undefined], ['PUT', 'profileId', true])
  assert.ok(profUpdate.action !== false && profUpdate.action.inputSchema !== undefined)
  assert.deepEqual(profUpdate.action.inputSchema.required, ['id'])

  for (const op of [...PROVIDER_CORE_OPERATIONS, ...CREDENTIAL_CORE_OPERATIONS, ...AUTH_CORE_OPERATIONS]) assert.equal(op.action, false)
  for (const op of PROVIDER_CORE_OPERATIONS) assert.equal(op.http.methodNotAllowed, true)
  for (const key of ['credentials.set', 'credentials.delete']) assert.equal(byKey.get(key)?.http.processAuth, undefined)

  const modelsDefaultGet = byKey.get('models.default_get')!
  assert.ok(modelsDefaultGet.action !== false)
  assert.deepEqual([modelsDefaultGet.action.idempotent, modelsDefaultGet.cli.sharedCommand, modelsDefaultGet.cli.command], [true, true, ['models', 'default']])

  const nodesIssue = byKey.get('nodes.issue')!
  assert.deepEqual([nodesIssue.action, nodesIssue.http.status, nodesIssue.http.redactResponse, nodesIssue.http.responseHeaders], [false, 201, false, { 'cache-control': 'no-store' }])
  const nodesDirs = byKey.get('nodes.dirs')!
  assert.deepEqual([nodesDirs.action, nodesDirs.http.method, nodesDirs.http.path], [{ idempotent: true, exposeToPrompt: false }, 'GET', '/api/nodes/:id/dirs'])

  // Full agent-human parity: no retired scope locks, default processAuth 'allow'
  for (const key of [
    'nodes.remove', 'nodes.upgrade', 'nodes.auto_upgrade_retry', 'nodes.forward_stop',
    'asks.answer', 'asks.cancel',
    'plugins.config_set', 'plugins.enable', 'plugins.disable', 'plugins.reload', 'plugins.rescan',
    'skills.list', 'skills.catalog', 'skills.read', 'skills.save', 'skills.delete',
    'skills.kits_status', 'skills.kits_record', 'skills.kits_export',
    'templates.save', 'templates.delete',
  ]) {
    const op = byKey.get(key)
    assert.ok(op && op.action !== false, `missing parity operation ${key}`)
    assert.equal(op.action.scope, undefined)
    assert.equal(op.http.processAuth, undefined)
  }

  // Companion skill-kit operations: HTTP/schema/delegation contract
  const status: CoreOperationSpec = SKILL_KITS_STATUS_OPERATION
  const record: CoreOperationSpec = SKILL_KITS_RECORD_OPERATION
  const exp: CoreOperationSpec = SKILL_KITS_EXPORT_OPERATION
  assert.deepEqual([status.http.method, status.http.path, status.http.queryParams, status.http.bodyMode, status.http.methodNotAllowed], ['GET', '/api/skills/kits', ['nodeId', 'cwd', 'conversationId'], 'none', true])
  assert.deepEqual([record.http.method, record.http.path, record.http.pathParams, record.http.pathValidators, record.http.bodyMode, record.http.methodNotAllowed], ['POST', '/api/skills/kits/:id/record', { id: 'id' }, { id: 'id' }, 'optional', true])
  assert.deepEqual([exp.http.method, exp.http.path, exp.http.bodyMode, exp.http.methodNotAllowed], ['POST', '/api/skills/kits/export', 'required', true])
  assert.equal(exp.inputSchema, REQUEST_SCHEMAS.skillKitExport)
  assert.equal(exp.http.bodySchema, REQUEST_SCHEMAS.skillKitExport)
  assert.equal(compileValidator(exp.inputSchema), compileValidator(REQUEST_SCHEMAS.skillKitExport))
  assert.deepEqual(Object.keys((record.inputSchema as { properties: Record<string, unknown> }).properties).sort(), ['conversationId', 'cwd', 'id', 'nodeId', 'plugins', 'profiles', 'remove', 'templates'])
  assert.deepEqual((record.inputSchema as { required: string[] }).required, ['id'])
  assert.deepEqual([status.delegate, record.delegate, exp.delegate], [
    { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_STATUS },
    { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_RECORD },
    { pluginId: SKILL_KITS_PLUGIN_ID, actionId: SKILL_KITS_ACTION_EXPORT },
  ])
  assert.deepEqual(
    (CORE_OPERATIONS as readonly CoreOperationSpec[]).filter((op) => op.delegate !== undefined).map((op) => op.key),
    ['skills.kits_status', 'skills.kits_record', 'skills.kits_export'],
  )
})

test('CONVERSATION_DTO_SCHEMAS.summary validates optional forkedFrom lineage orthogonally to parentConversationId', () => {
  const base = makeSummary({ id: 2, title: 'Forked Chat', tags: [], cwd: '/workspace', model: 'faux/faux-1', thinkingLevel: 'off', status: 'idle', pinned: false, pendingAskCount: 0, ownedBy: 'human' })
  for (const ok of [base, { ...base, forkedFrom: { conversationId: 1 } }, { ...base, parentConversationId: 1, forkedFrom: { conversationId: 1, entryId: 12 } }]) {
    assert.doesNotThrow(() => validateOrThrow(CONVERSATION_DTO_SCHEMAS.summary, ok, 'invalid summary'))
  }
  for (const bad of [{}, { conversationId: 0 }, { conversationId: -1 }, { conversationId: 1.5 }, { conversationId: 1, entryId: 0 }, { conversationId: 1, entryId: -2 }, { conversationId: 1, entryId: 2, extra: true }]) {
    assertHelmxError(() => validateOrThrow(CONVERSATION_DTO_SCHEMAS.summary, { ...base, forkedFrom: bad }, 'invalid summary'), 'validation_error')
  }
})
