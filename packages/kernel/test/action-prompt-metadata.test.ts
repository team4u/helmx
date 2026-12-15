import { test } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError, type ConversationSummary, type PluginActionSpec, type PluginToolSpec } from '@helmx/protocol'
import { CapabilityRegistry, actionToolAlias } from '../src/plugins/capability-registry.js'
import { actionCliCommand } from '../src/runtime/action-prompts.js'
import { actionToolResult } from '../src/runtime/tools/tool-result-contract.js'

const fakeConv = (tags: string[]): ConversationSummary => ({
  id: 1, title: 'test', profileId: 'assistant', tags, cwd: '/tmp', model: 'm', thinkingLevel: '',
  status: 'idle', stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: false, pendingAskCount: 0, createdAt: 1, updatedAt: 1,
})

const baseAction = (over: Partial<PluginActionSpec<unknown, unknown>> = {}): PluginActionSpec<unknown, unknown> => ({
  id: 'act', description: 'action description',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: {} },
  handler: () => ({}),
  ...over,
})

const baseTool = (over: Partial<PluginToolSpec> = {}): PluginToolSpec => ({
  name: 'toolX', description: 'tool description',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execute: () => 'ok',
  ...over,
})

const expectHelmxError = (code: string, field: string) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && err.message.includes(field)

test('malformed prompt metadata rejects explicitly for actions & tools and leaves no leftover registrations', () => {
  const cap = new CapabilityRegistry()
  const badActionCases: Array<[Partial<PluginActionSpec<unknown, unknown>>, string]> = [
    [{ promptSnippet: '   \t ' }, 'promptSnippet'],
    [{ promptSnippet: 42 as never }, 'promptSnippet'],
    [{ promptGuidelines: [] }, 'promptGuidelines'],
    [{ promptGuidelines: 'x' as never }, 'promptGuidelines'],
    [{ promptGuidelines: ['ok', '  '] }, 'promptGuidelines'],
    [{ promptGuidelines: [1] as never }, 'promptGuidelines'],
    [{ promptGuidelines: new Array<string>(1) }, 'promptGuidelines'],
    [{ exposeToPrompt: 'false' as never }, 'exposeToPrompt'],
  ]
  for (const [patch, field] of badActionCases) {
    assert.throws(() => cap.registerAction('p', baseAction(patch)), expectHelmxError('invalid_action_spec', field))
  }
  for (const [patch, field] of [
    [{ promptSnippet: '\n' }, 'promptSnippet'],
    [{ promptGuidelines: [' '] }, 'promptGuidelines'],
    [{ promptGuidelines: new Array<string>(1) }, 'promptGuidelines'],
  ] as Array<[Partial<PluginToolSpec>, string]>) {
    assert.throws(() => cap.registerTool('p', baseTool(patch)), expectHelmxError('invalid_tool_spec', field))
  }
  assert.deepEqual(cap.getActionIds('p'), [])
  assert.deepEqual(cap.getToolNames('p'), [])

  cap.registerAction('p', baseAction({ promptSnippet: ' sync config via act.', exposeToPrompt: false }))
  cap.registerTool('p', baseTool({ promptGuidelines: ['read SKILL.md first'] }))
  assert.deepEqual(cap.getActionIds('p'), ['act'])
  assert.deepEqual(cap.getToolNames('p'), ['toolX'])
  assert.equal(cap.listActions(['p'])[0]?.exposeToPrompt, false)
})

test('ActionManifest, scoped exposeAsTool, defensive copies, and visibility CLI suppression', () => {
  const cap = new CapabilityRegistry()
  const guidelines = ['verify target node is online first', 'result matching outputSchema is valid']
  cap.registerAction('p', baseAction({ id: 'withPrompt', promptSnippet: 'sync config via withPrompt.', promptGuidelines: guidelines }))
  cap.registerAction('p', baseAction({ id: 'bare' }))
  cap.registerAction('p', baseAction({
    id: 'scoped', exposeAsTool: true, scope: { tags: ['worker'] },
    promptSnippet: 'scoped action snippet.', promptGuidelines: ['only available in worker conversations'],
  }))
  const toolSpec = baseTool({ promptSnippet: 'original snippet', promptGuidelines: guidelines })
  cap.registerTool('p', toolSpec)

  // Mutate caller inputs after registration
  guidelines.push('polluted')
  guidelines[0] = 'overwritten'
  toolSpec.promptSnippet = 'rebound'
  toolSpec.promptGuidelines = ['rebound']

  const manifests = cap.listActions(['p'])
  const withPrompt = manifests.find((m) => m.id === 'withPrompt')!
  const bare = manifests.find((m) => m.id === 'bare')!
  assert.equal(withPrompt.promptSnippet, 'sync config via withPrompt.')
  assert.deepEqual(withPrompt.promptGuidelines, ['verify target node is online first', 'result matching outputSchema is valid'])
  assert.equal('promptSnippet' in bare, false)
  assert.equal('promptGuidelines' in bare, false)

  // Mutating returned manifest must not corrupt registry
  withPrompt.promptGuidelines!.push('external pollution')
  assert.deepEqual(cap.listActions(['p']).find((m) => m.id === 'withPrompt')!.promptGuidelines, ['verify target node is online first', 'result matching outputSchema is valid'])

  const worker = cap.listTools(['p'], fakeConv(['worker']))
  const derived = worker.find((t) => t.sourceKind === 'action')!
  assert.equal(derived.name, actionToolAlias('p', 'scoped'))
  assert.equal(derived.qualifiedId, 'p.scoped')
  assert.equal(derived.promptSnippet, 'scoped action snippet.')
  assert.deepEqual(derived.promptGuidelines, ['only available in worker conversations'])
  const direct = worker.find((t) => t.sourceKind === 'tool')!
  assert.equal(direct.promptSnippet, 'original snippet')
  assert.deepEqual(direct.promptGuidelines, ['verify target node is online first', 'result matching outputSchema is valid'])

  const other = cap.listTools(['p'], fakeConv(['other']))
  assert.equal(other.some((t) => t.sourceKind === 'action'), false)
  assert.equal(other.some((t) => t.name === 'toolX'), true)

  // actionCliCommand visibility filtering
  cap.registerAction('builtin:demo', baseAction({ id: 'pub', visibility: 'public' }))
  cap.registerAction('builtin:demo', baseAction({ id: 'ui_act', visibility: 'ui' }))
  cap.registerAction('builtin:demo', baseAction({ id: 'int_act', visibility: 'internal' }))
  const byId = new Map(cap.listActions(['builtin:demo']).map((m) => [m.id, m]))
  assert.equal(actionCliCommand(byId.get('pub')!), 'helmx demo pub')
  assert.equal(actionCliCommand(byId.get('ui_act')!), undefined)
  assert.equal(actionCliCommand(byId.get('int_act')!), undefined)
})

test('actionToolResult supports formatOutput with redaction, validation, and three-channel separation', () => {
  const redact = (text: string) => text.replaceAll('SECRET_TOKEN', '[REDACTED]')
  const outputSchema = { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id', 'note'], additionalProperties: false }
  const presentationMetaSchema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false }

  const strRes = actionToolResult({ id: 'item-1', note: 'val=SECRET_TOKEN' }, { q: '1' }, redact, {
    toolName: 'demo_tool', structuredOutputSchema: outputSchema, presentationMetaSchema,
    projectPresentationMeta: (_in, out) => ({ id: (out as { id: string }).id }),
    formatOutput: (_in, out) => `Formatted ${(out as { id: string; note: string }).id}: ${(out as { note: string }).note}`,
  })
  assert.deepEqual(strRes.output, [{ type: 'text', text: 'Formatted item-1: val=[REDACTED]' }])
  assert.deepEqual(strRes.structuredOutput, { id: 'item-1', note: 'val=[REDACTED]' })
  assert.deepEqual(strRes.details, { id: 'item-1' })

  const arrRes = actionToolResult({ id: 'item-2', note: 'ok' }, {}, redact, {
    toolName: 'demo_tool', structuredOutputSchema: outputSchema,
    formatOutput: () => [{ type: 'text', text: 'line SECRET_TOKEN' }],
  })
  assert.deepEqual(arrRes.output, [{ type: 'text', text: 'line [REDACTED]' }])
  assert.equal(arrRes.details, undefined)

  for (const formatOutput of [() => undefined as never, () => [{ type: 'image', data: 'abc' }] as never]) {
    assert.throws(
      () => actionToolResult({ id: 'item-3', note: 'ok' }, {}, redact, { toolName: 'demo_tool', formatOutput }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.status === 500,
    )
  }
})
