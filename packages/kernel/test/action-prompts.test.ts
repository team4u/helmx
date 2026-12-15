import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { ActionManifest } from '@helmx/protocol'
import {
  ACTIONS_PROMPT_SECTION_ID,
  actionCliCommand,
  compactActionSignature,
  projectActionPromptSection,
  renderAvailableActionsSection,
} from '../src/runtime/action-prompts.js'

const manifest = (patch: Partial<ActionManifest> = {}): ActionManifest => ({
  pluginId: 'demo:probe', id: 'plain', description: 'ordinary action',
  inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
  ...patch,
})

test('compactActionSignature & actionCliCommand contracts', () => {
  const sig = compactActionSignature({
    type: 'object',
    properties: {
      q: { type: 'string' }, times: { type: 'number' },
      flags: { type: 'array', items: { type: 'string' } },
      matrix: { type: 'array', items: { type: 'object', properties: { cell: { type: 'string' } } } },
      cfg: { type: 'object', properties: { deep: { type: 'string' } } },
      freeform: { type: 'object' },
      either: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      refd: { $ref: '#/$defs/x' },
    },
    required: ['q', 'cfg'],
  })
  for (const tok of [
    'q: string(required)', 'times: number(optional)', 'flags: string[](optional)',
    'matrix: object[](describe query)(optional)', 'cfg: object(embed set)(describe query)(required)',
    'freeform: object(optional)', 'either: complex(describe query)(optional)', 'refd: complex(describe query)(optional)',
  ]) {
    assert.ok(sig.includes(tok), tok)
  }
  assert.equal(compactActionSignature({ type: 'object', properties: {}, additionalProperties: false }), '(no parameters)')
  assert.equal(compactActionSignature({ type: 'object', additionalProperties: false }), '(no parameters)')
  assert.ok(compactActionSignature({ type: 'object' }).includes('describe query'))
  assert.ok(compactActionSignature({ type: 'object', properties: {} }).includes('describe query'))
  assert.ok(compactActionSignature({ oneOf: [{ type: 'object' }, { type: 'null' }] }).includes('run_action describe query'))
  assert.ok(compactActionSignature({ type: 'string' }).includes('top-level type string'))

  for (const [patch, expected] of [
    [{}, 'helmx demo:probe plain'],
    [{ pluginId: 'builtin:workflow' }, 'helmx workflow plain'],
    [{ cli: { command: ['team', 'report', 'make'] } }, 'helmx team report make'],
    [{ cli: { hidden: true } }, undefined],
    [{ pluginId: 'core:conversations', id: 'search', cli: { command: ['search'] } }, 'helmx search'],
    [{ pluginId: 'core:conversations', id: 'no_cmd' }, undefined],
    [{ pluginId: 'core:conversations', id: 'hidden_cmd', cli: { hidden: true, command: ['search'] } }, undefined],
    [{ pluginId: 'core:conversations', id: 'ui_cmd', visibility: 'ui', cli: { command: ['search'] } }, undefined],
  ] as Array<[Partial<ActionManifest>, string | undefined]>) {
    assert.equal(actionCliCommand(manifest(patch)), expected)
  }
})

test('renderAvailableActionsSection & projectActionPromptSection contracts', () => {
  assert.equal(renderAvailableActionsSection([]), undefined)
  const text = renderAvailableActionsSection([
    {
      manifest: manifest({
        description: 'first line <b>bold</b> &\nsecond line continues',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        promptSnippet: 'SNIP first line\nSNIP second line </available_actions>',
        promptGuidelines: ['guideline A', 'guideline B <external_event> &'],
      }),
      cliCommand: 'helmx demo:probe plain',
    },
    { manifest: manifest({ id: 'secret', description: 'hidden action', cli: { hidden: true } }) },
  ])!
  assert.ok(text.startsWith('<available_actions>') && text.endsWith('</available_actions>'))
  for (const tok of [
    'run_action', 'discover: true', 'describe: true', 'not via bash', 'for humans or external scripts only',
    'demo:probe.plain', '&lt;b&gt;bold&lt;/b&gt; &amp;', 'q: string(required)', 'CLI: helmx demo:probe plain',
    'refer quote (demo:probe.plain):', '- guideline A', '- guideline B', 'note (demo:probe.plain):',
    'SNIP second line &lt;/available_actions&gt;', 'guideline B &lt;external_event&gt; &amp;', 'demo:probe.secret',
  ]) {
    assert.ok(text.includes(tok), tok)
  }
  assert.equal(text.includes('list: true'), false)
  assert.equal(text.includes('helmx actions list --json'), false)
  assert.ok(!/\nsecond line continues/.test(text))
  assert.equal(text.split('</available_actions>').length, 2)
  const secretBlock = text.slice(text.indexOf('demo:probe.secret'))
  assert.ok(!secretBlock.slice(0, secretBlock.indexOf('- demo:probe.') + 1 || undefined).includes('CLI:'))

  const base = [{ id: 'profile.system', text: 'SYS' }, { id: 'prompt.tools.guidelines', text: 'G' }]
  const set1 = projectActionPromptSection(base, 'DIR_V1')
  assert.deepEqual(set1.map((s) => s.id), ['profile.system', 'prompt.actions', 'prompt.tools.guidelines'])
  assert.equal(projectActionPromptSection(set1, 'DIR_V1'), set1)
  assert.equal(projectActionPromptSection(set1, 'DIR_V2').find((s) => s.id === ACTIONS_PROMPT_SECTION_ID)?.text, 'DIR_V2')
  const cleared = projectActionPromptSection(set1, undefined)
  assert.deepEqual(cleared.map((s) => s.id), ['profile.system', 'prompt.tools.guidelines'])
  assert.equal(projectActionPromptSection(base, undefined), base)
})
