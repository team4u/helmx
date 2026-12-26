import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'vitest'
import { validateVisual } from '../src/visual/validate.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

test('Visual exposes a public, read-only validator and installs the matching capability reference', async t => {
  const { kernel: { plugins, skills } } = await openHelmxApp({ t, prefix: 'visual-validate-' })
  const plugin = 'builtin:visual'
  const manifest = () => plugins.listActions().find(action => action.pluginId === plugin && action.id === 'validate')
  const validate = (input: unknown) => plugins.invokeAction(plugin, 'validate', input)
  const action = manifest()
  assert.ok(action?.readOnly && action.idempotent)
  assert.equal(action.visibility, 'public')
  assert.deepEqual(action.cli?.command, ['visual', 'validate'])
  const reference = await skills.readFile('visual-cards', 'references/capabilities.md')
  const input = { language: 'svg', code: '<svg viewBox="0 0 10 10"><path marker-end="url(#a)"/><marker id="a"/></svg>' } as const
  const result = validateVisual(input)
  assert.ok(result.ok)
  assert.deepEqual(await validate(input), result)
  assert.deepEqual(result.capabilities.referenceTargets['marker-end'], ['marker'])
  assert.equal(result.stats.references, 1)
  assert.ok(reference.includes('marker-end') && reference.includes('clipPathUnits'))
  for (const property of result.capabilities.cssProperties) assert.ok(reference.includes(property))
  assert.ok(reference.includes(`${result.limits.bytes}`))
  const bad = { language: 'visual', code: '<p>sample</p>\n<img src="/">' } as const
  const failure = validateVisual(bad)
  assert.ok(!failure.ok && failure.issues[0]?.line === 2)
  assert.deepEqual(await validate(bad), failure)
  for (const invalid of [{}, { ...input, code: 42 }, { ...input, language: 'html' }, { ...input, bypass: true }]) {
    await assert.rejects(() => validate(invalid))
  }
  const demo = { language: 'html-preview', code: '<html><body>Hi<script>throw Error("never evaluated")</script></body></html>' }
  await assert.rejects(() => validate(demo))
  const present = (input: unknown) => plugins.invokeAction(plugin, 'present', input)
  const receipt = await plugins.executeTool('present_visual', demo, { conversationId: 1 }) as Record<string, unknown>
  assert.deepEqual(receipt, await present(demo))
  assert.ok(receipt.accepted && receipt.language === demo.language && !('code' in receipt))
  assert.equal(receipt.inputSha256, createHash('sha256').update(JSON.stringify({ code: demo.code, language: demo.language })).digest('hex'))
  await assert.rejects(() => present({ ...demo, language: 'html' }))
  for (const language of ['visual', 'svg']) await assert.rejects(() => present({ ...demo, language }), /Card rejected/)
  await assert.rejects(() => present({ ...demo, code: '<p>fragment</p>' }), /complete <html>/)
  await assert.rejects(() => present({ ...demo, code: demo.code.repeat(700) }), /Artifact.*index.html/)
  await plugins.disable(plugin)
  assert.equal(manifest(), undefined)
  await assert.rejects(() => validate(input))
  await plugins.enable(plugin)
  assert.deepEqual(await validate(input), result)
})
