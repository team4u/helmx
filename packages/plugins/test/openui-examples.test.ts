import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { openHelmxApp } from './helpers/hub-app-harness.js'

test('all interactive-card examples work against the actual Hub action catalog', async t => {
  const app = await openHelmxApp({ t, prefix: 'openui-docs-' })
  const source = '../src/openui/skill/'
  for (const file of [source + 'SKILL.md', source + 'references/examples.md', '../../../docs/plugins/openui.md']) {
    const markdown = readFileSync(new URL(file, import.meta.url), 'utf8')
    const examples = [...markdown.matchAll(/^```ui\n([\s\S]*?)^```/gm)]
    assert.ok(examples.length, file)
    for (const [, code] of examples) {
      const result = (await app.kernel.plugins.invokeAction('builtin:openui', 'validate_spec', { code })) as {
        ok: boolean
        issues: unknown[]
      }
      assert.ok(result.ok, `${file}\n${code}\n${JSON.stringify(result.issues)}`)
    }
  }
})
