/**
 * Pure unit tests for `@helmx/protocol` `template-slots.ts` (zero React / DOM / Node runtime dependencies):
 * - all 5 slot syntaxes (`{{name}}`, `{{name=default}}`, `{{name:a|b}}`, `{{name?}}`, `{{name@format}}` + `?`/`=default`);
 * - strict anti-false-positive guards (`${{...}}`, `{{ .Values }}`, `{{{...}}}`, nested braces, newlines, prototype keys);
 * - duplicate variable sharing, standalone-line multiline detection, session helpers, and `renderPromptTemplate`;
 * - `findTemplateSlotOccurrences` exact UTF-16 character range locator;
 * - `formatTemplateSlotToken` canonical token builder and invalid input rejection;
 * - parity between `@helmx/protocol` and `@helmx/protocol/browser` entrypoints.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as ProtocolRoot from '../src/index.js'
import * as ProtocolBrowser from '../src/browser.js'
import {
  TEMPLATE_SLOT_FORMATS,
  createInitialTemplateValues,
  createTemplateSession,
  findFirstMissingRequiredSlot,
  findTemplateSlotOccurrences,
  formatTemplateSlotToken,
  hasTemplateSlots,
  isTemplateUntouched,
  parsePromptTemplate,
  renderPromptTemplate,
  renderTemplateText,
  updateTemplateSessionValue,
} from '../src/template-slots.js'

const TIMEOUT = { timeout: 60_000 } as const

describe('protocol template-slots', () => {
  test('re-exports identical runtime helpers from both index.ts and browser.ts', TIMEOUT, () => {
    const names = [
      'TEMPLATE_SLOT_FORMATS',
      'parsePromptTemplate',
      'hasTemplateSlots',
      'createInitialTemplateValues',
      'renderTemplateText',
      'renderPromptTemplate',
      'findFirstMissingRequiredSlot',
      'isTemplateUntouched',
      'createTemplateSession',
      'updateTemplateSessionValue',
      'findTemplateSlotOccurrences',
      'formatTemplateSlotToken',
    ] as const
    for (const name of names) {
      assert.ok(name in ProtocolRoot, `index.ts must export ${name}`)
      assert.ok(name in ProtocolBrowser, `browser.ts must export ${name}`)
      assert.equal(
        (ProtocolRoot as Record<string, unknown>)[name],
        (ProtocolBrowser as Record<string, unknown>)[name],
        `${name} must match across index.ts and browser.ts`,
      )
    }
    assert.deepEqual(TEMPLATE_SLOT_FORMATS, ['directory', 'file', 'model', 'node', 'profile'])
  })

  test('parses all 5 slot syntaxes, renders via renderPromptTemplate & renderTemplateText, and tracks sessions', TIMEOUT, () => {
    const raw =
      '分析 {{目标}}，范围 {{范围:7天|14天|30天|14天}}，关注 {{方向=全部主题}}，目录 {{目录@directory?}}，模型 {{模型@model=tier/reviewer}}，补充 {{备注?}}'
    const parsed = parsePromptTemplate(raw)

    assert.equal(parsed.hasSlots, true)
    assert.equal(hasTemplateSlots(raw), true)
    assert.equal(parsed.occurrenceCount, 6)
    assert.equal(parsed.slots.length, 6)

    assert.deepEqual(parsed.slotByName['目标'], {
      name: '目标',
      kind: 'required',
      required: true,
      defaultValue: '',
      multiline: false,
    })
    assert.deepEqual(parsed.slotByName['范围'], {
      name: '范围',
      kind: 'enum',
      required: false,
      defaultValue: '7天',
      options: ['7天', '14天', '30天'],
      multiline: false,
    })
    assert.deepEqual(parsed.slotByName['方向'], {
      name: '方向',
      kind: 'default',
      required: false,
      defaultValue: '全部主题',
      multiline: false,
    })
    assert.deepEqual(parsed.slotByName['目录'], {
      name: '目录',
      kind: 'optional',
      format: 'directory',
      required: false,
      defaultValue: '',
      multiline: false,
    })
    assert.deepEqual(parsed.slotByName['模型'], {
      name: '模型',
      kind: 'default',
      format: 'model',
      required: false,
      defaultValue: 'tier/reviewer',
      multiline: false,
    })

    const initial = createInitialTemplateValues(parsed)
    assert.equal(isTemplateUntouched(parsed, initial), true)
    assert.equal(findFirstMissingRequiredSlot(parsed, initial)?.name, '目标')

    const filled = {
      ...initial,
      目标: '渲染管线',
      范围: '14天',
      目录: '/repo/packages/ui',
    }
    assert.equal(findFirstMissingRequiredSlot(parsed, filled), null)
    const expected =
      '分析 渲染管线，范围 14天，关注 全部主题，目录 /repo/packages/ui，模型 tier/reviewer，补充 '
    assert.equal(renderTemplateText(parsed, filled), expected)
    assert.equal(renderPromptTemplate(parsed, filled), expected)
    assert.equal(renderPromptTemplate(raw, filled), expected)

    const sessionInit = createTemplateSession(raw)
    assert.ok(sessionInit !== null)
    const updated = updateTemplateSessionValue(sessionInit.session, '目标', '渲染管线')
    assert.equal(isTemplateUntouched(parsed, updated.session.values), false)
    assert.ok(updated.text.startsWith('分析 渲染管线，'))
  })

  test('strictly rejects GitHub Actions, Go/Helm/Mustache, nested braces, newlines, prototype keys, and unknown @formats', TIMEOUT, () => {
    const falsePositives = [
      'Run with ${{ secrets.API_KEY }} and ${{env.NODE_ENV}}',
      'Helm value: {{ .Values.image.tag }}',
      'Leading space {{ name}} and trailing {{name }}',
      'Mustache triple {{{rawHtml}}}',
      'Empty {{}} or missing name {{=abc}} {{:a|b}} {{?}} {{@directory}}',
      'Single enum option {{env:prod}} or duplicate-only {{env:prod|prod}}',
      'Multiline brace {{\nfoo\n}} and nested {{a{b}}}',
      'Code-like spaces {{a = b}} {{a : x|y}} or equality {{a==b}}',
      'Prototype keys {{__proto__}} {{constructor}} {{prototype}}',
      'Unknown format {{foo@unknown}} or format with enum {{a@directory:x|y}}',
    ]

    for (const sample of falsePositives) {
      assert.equal(hasTemplateSlots(sample), false, `should ignore: ${sample}`)
      assert.deepEqual(findTemplateSlotOccurrences(sample), [], `no occurrences for: ${sample}`)
      assert.equal(renderPromptTemplate(sample, {}), sample)
    }
  })

  test('findTemplateSlotOccurrences returns exact [from, to) ranges while skipping surrounding false positives', TIMEOUT, () => {
    const sample =
      'Deploy ${{ secrets.TOKEN }} to {{env:staging|prod}} in {{dir@directory?}} ({{ .Values.tag }}) with {{model@model=openai/gpt-5}}!'
    const occurrences = findTemplateSlotOccurrences(sample)
    assert.equal(occurrences.length, 3)

    for (const occ of occurrences) {
      assert.equal(sample.slice(occ.from, occ.to), occ.raw)
    }

    assert.deepEqual(occurrences[0], {
      from: sample.indexOf('{{env:staging|prod}}'),
      to: sample.indexOf('{{env:staging|prod}}') + '{{env:staging|prod}}'.length,
      raw: '{{env:staging|prod}}',
      name: 'env',
      kind: 'enum',
      defaultValue: 'staging',
      options: ['staging', 'prod'],
    })
    assert.deepEqual(occurrences[1], {
      from: sample.indexOf('{{dir@directory?}}'),
      to: sample.indexOf('{{dir@directory?}}') + '{{dir@directory?}}'.length,
      raw: '{{dir@directory?}}',
      name: 'dir',
      kind: 'optional',
      format: 'directory',
      defaultValue: '',
    })
    assert.deepEqual(occurrences[2], {
      from: sample.indexOf('{{model@model=openai/gpt-5}}'),
      to: sample.indexOf('{{model@model=openai/gpt-5}}') + '{{model@model=openai/gpt-5}}'.length,
      raw: '{{model@model=openai/gpt-5}}',
      name: 'model',
      kind: 'default',
      format: 'model',
      defaultValue: 'openai/gpt-5',
    })
  })

  test('formatTemplateSlotToken builds canonical tokens for all valid presets and returns null on invalid specs', TIMEOUT, () => {
    assert.equal(formatTemplateSlotToken({ name: 'topic', kind: 'required' }), '{{topic}}')
    assert.equal(formatTemplateSlotToken({ name: 'lang', kind: 'default', defaultValue: 'zh-CN' }), '{{lang=zh-CN}}')
    assert.equal(
      formatTemplateSlotToken({ name: 'url', kind: 'default', defaultValue: 'https://example.com?a=1' }),
      '{{url=https://example.com?a=1}}',
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'env', kind: 'enum', options: [' dev ', 'prod', 'dev', ''] }),
      '{{env:dev|prod}}',
    )
    assert.equal(formatTemplateSlotToken({ name: 'notes', kind: 'optional' }), '{{notes?}}')
    assert.equal(
      formatTemplateSlotToken({ name: 'dir', kind: 'required', format: 'directory' }),
      '{{dir@directory}}',
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'dir', kind: 'optional', format: 'directory' }),
      '{{dir@directory?}}',
    )
    assert.equal(
      formatTemplateSlotToken({
        name: 'reviewer',
        kind: 'default',
        format: 'model',
        defaultValue: 'tier/reviewer',
      }),
      '{{reviewer@model=tier/reviewer}}',
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'entry', kind: 'required', format: 'file' }),
      '{{entry@file}}',
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'host', kind: 'required', format: 'node' }),
      '{{host@node}}',
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'agent', kind: 'required', format: 'profile' }),
      '{{agent@profile}}',
    )

    // Invalid inputs return null cleanly
    assert.equal(formatTemplateSlotToken({ name: '', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: ' space ', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: '__proto__', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'constructor', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'a?b', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'a:b', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'a=b', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'a@b', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'a{b}', kind: 'required' }), null)
    assert.equal(formatTemplateSlotToken({ name: 'env', kind: 'enum', options: ['only-one'] }), null)
    assert.equal(formatTemplateSlotToken({ name: 'env', kind: 'enum', options: ['dup', 'dup'] }), null)
    assert.equal(formatTemplateSlotToken({ name: 'env', kind: 'enum', options: ['a|b', 'c'] }), null)
    assert.equal(
      formatTemplateSlotToken({ name: 'env', kind: 'enum', format: 'directory', options: ['a', 'b'] }),
      null,
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'a', kind: 'default', defaultValue: '=eq' }),
      null,
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'a', kind: 'default', defaultValue: 'trailing ' }),
      null,
    )
    assert.equal(
      formatTemplateSlotToken({ name: 'a', kind: 'default', defaultValue: 'line1\nline2' }),
      null,
    )
    assert.equal(
      formatTemplateSlotToken({
        name: 'a',
        kind: 'required',
        format: 'unknown' as unknown as 'directory',
      }),
      null,
    )
  })
})
