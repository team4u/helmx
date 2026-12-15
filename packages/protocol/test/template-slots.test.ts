import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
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

describe('protocol template-slots', () => {
  test('re-exports identical runtime helpers from both index.ts and browser.ts', () => {
    const names = [
      'TEMPLATE_SLOT_FORMATS', 'parsePromptTemplate', 'hasTemplateSlots', 'createInitialTemplateValues',
      'renderTemplateText', 'renderPromptTemplate', 'findFirstMissingRequiredSlot', 'isTemplateUntouched',
      'createTemplateSession', 'updateTemplateSessionValue', 'findTemplateSlotOccurrences', 'formatTemplateSlotToken',
    ] as const
    for (const name of names) {
      assert.ok(name in ProtocolRoot && name in ProtocolBrowser)
      assert.equal((ProtocolRoot as Record<string, unknown>)[name], (ProtocolBrowser as Record<string, unknown>)[name])
    }
    assert.deepEqual(TEMPLATE_SLOT_FORMATS, ['directory', 'file', 'model', 'node', 'profile'])
  })

  test('parses all 5 slot syntaxes, renders via renderPromptTemplate & renderTemplateText, and tracks sessions', () => {
    const raw = '分析 {{目标}}，范围 {{范围:7天|14天|30天|14天}}，关注 {{方向=全部主题}}，目录 {{目录@directory?}}，模型 {{模型@model=tier/reviewer}}，补充 {{备注?}}'
    const parsed = parsePromptTemplate(raw)
    assert.deepEqual([parsed.hasSlots, hasTemplateSlots(raw), parsed.occurrenceCount, parsed.slots.length], [true, true, 6, 6])
    assert.deepEqual(parsed.slotByName['目标'], { name: '目标', kind: 'required', required: true, defaultValue: '', multiline: false })
    assert.deepEqual(parsed.slotByName['范围'], { name: '范围', kind: 'enum', required: false, defaultValue: '7天', options: ['7天', '14天', '30天'], multiline: false })
    assert.deepEqual(parsed.slotByName['方向'], { name: '方向', kind: 'default', required: false, defaultValue: '全部主题', multiline: false })
    assert.deepEqual(parsed.slotByName['目录'], { name: '目录', kind: 'optional', format: 'directory', required: false, defaultValue: '', multiline: false })
    assert.deepEqual(parsed.slotByName['模型'], { name: '模型', kind: 'default', format: 'model', required: false, defaultValue: 'tier/reviewer', multiline: false })

    const initial = createInitialTemplateValues(parsed)
    assert.equal(isTemplateUntouched(parsed, initial), true)
    assert.equal(findFirstMissingRequiredSlot(parsed, initial)?.name, '目标')

    const filled = { ...initial, 目标: '渲染管线', 范围: '14天', 目录: '/repo/packages/ui' }
    assert.equal(findFirstMissingRequiredSlot(parsed, filled), null)
    const expected = '分析 渲染管线，范围 14天，关注 全部主题，目录 /repo/packages/ui，模型 tier/reviewer，补充 '
    assert.equal(renderTemplateText(parsed, filled), expected)
    assert.equal(renderPromptTemplate(parsed, filled), expected)
    assert.equal(renderPromptTemplate(raw, filled), expected)

    const sessionInit = createTemplateSession(raw)
    assert.ok(sessionInit !== null)
    const updated = updateTemplateSessionValue(sessionInit.session, '目标', '渲染管线')
    assert.equal(isTemplateUntouched(parsed, updated.session.values), false)
    assert.ok(updated.text.startsWith('分析 渲染管线，'))
  })

  test('strictly rejects false-positive braces and locates exact [from, to) slot ranges', () => {
    for (const sample of [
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
    ]) {
      assert.equal(hasTemplateSlots(sample), false, sample)
      assert.deepEqual(findTemplateSlotOccurrences(sample), [], sample)
      assert.equal(renderPromptTemplate(sample, {}), sample)
    }

    const sample = 'Deploy ${{ secrets.TOKEN }} to {{env:staging|prod}} in {{dir@directory?}} ({{ .Values.tag }}) with {{model@model=openai/gpt-5}}!'
    const occurrences = findTemplateSlotOccurrences(sample)
    assert.equal(occurrences.length, 3)
    for (const occ of occurrences) assert.equal(sample.slice(occ.from, occ.to), occ.raw)
    const at = (rawTok: string) => ({ from: sample.indexOf(rawTok), to: sample.indexOf(rawTok) + rawTok.length, raw: rawTok })
    assert.deepEqual(occurrences, [
      { ...at('{{env:staging|prod}}'), name: 'env', kind: 'enum', defaultValue: 'staging', options: ['staging', 'prod'] },
      { ...at('{{dir@directory?}}'), name: 'dir', kind: 'optional', format: 'directory', defaultValue: '' },
      { ...at('{{model@model=openai/gpt-5}}'), name: 'model', kind: 'default', format: 'model', defaultValue: 'openai/gpt-5' },
    ])
  })

  test('formatTemplateSlotToken builds canonical tokens for valid presets and returns null on invalid specs', () => {
    const valid: Array<[Parameters<typeof formatTemplateSlotToken>[0], string]> = [
      [{ name: 'topic', kind: 'required' }, '{{topic}}'],
      [{ name: 'lang', kind: 'default', defaultValue: 'zh-CN' }, '{{lang=zh-CN}}'],
      [{ name: 'url', kind: 'default', defaultValue: 'https://example.com?a=1' }, '{{url=https://example.com?a=1}}'],
      [{ name: 'env', kind: 'enum', options: [' dev ', 'prod', 'dev', ''] }, '{{env:dev|prod}}'],
      [{ name: 'notes', kind: 'optional' }, '{{notes?}}'],
      [{ name: 'dir', kind: 'required', format: 'directory' }, '{{dir@directory}}'],
      [{ name: 'dir', kind: 'optional', format: 'directory' }, '{{dir@directory?}}'],
      [{ name: 'reviewer', kind: 'default', format: 'model', defaultValue: 'tier/reviewer' }, '{{reviewer@model=tier/reviewer}}'],
      [{ name: 'entry', kind: 'required', format: 'file' }, '{{entry@file}}'],
      [{ name: 'host', kind: 'required', format: 'node' }, '{{host@node}}'],
      [{ name: 'agent', kind: 'required', format: 'profile' }, '{{agent@profile}}'],
    ]
    for (const [spec, expected] of valid) assert.equal(formatTemplateSlotToken(spec), expected)

    const invalid: Array<Parameters<typeof formatTemplateSlotToken>[0]> = [
      { name: '', kind: 'required' }, { name: ' space ', kind: 'required' },
      { name: '__proto__', kind: 'required' }, { name: 'constructor', kind: 'required' },
      { name: 'a?b', kind: 'required' }, { name: 'a:b', kind: 'required' }, { name: 'a=b', kind: 'required' },
      { name: 'a@b', kind: 'required' }, { name: 'a{b}', kind: 'required' },
      { name: 'env', kind: 'enum', options: ['only-one'] }, { name: 'env', kind: 'enum', options: ['dup', 'dup'] },
      { name: 'env', kind: 'enum', options: ['a|b', 'c'] },
      { name: 'env', kind: 'enum', format: 'directory', options: ['a', 'b'] },
      { name: 'a', kind: 'default', defaultValue: '=eq' }, { name: 'a', kind: 'default', defaultValue: 'trailing ' },
      { name: 'a', kind: 'default', defaultValue: 'line1\nline2' },
      { name: 'a', kind: 'required', format: 'unknown' as unknown as 'directory' },
    ]
    for (const spec of invalid) assert.equal(formatTemplateSlotToken(spec), null)
  })
})
