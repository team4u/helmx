/**
 * Pure unit tests for `template-slots-model.ts` (zero React / DOM dependencies):
 * - all 4 slot syntaxes (required / default / enum / optional);
 * - strict anti-false-positive guards (`${{...}}`, `{{ .Values }}`, `{{{...}}}`,
 *   nested braces, newlines, invalid enum/name/prototype keys);
 * - same-name variable sharing and spec preservation across repeated occurrences;
 * - standalone-line multiline detection;
 * - initial value generation, text rendering, required validation, untouched detection,
 *   and session helpers.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  createInitialTemplateValues,
  createTemplateSession,
  findFirstMissingRequiredSlot,
  hasTemplateSlots,
  isTemplateUntouched,
  parsePromptTemplate,
  renderTemplateText,
  updateTemplateSessionValue,
} from '../src/conversation/template-slots-model.js'

describe('template-slots-model', () => {
  test('parses all 4 slot syntaxes and produces expected specs and initial values', { timeout: 60_000 }, () => {
    const raw =
      '分析 {{目标}}，范围 {{范围:7天|14天|30天|14天}}，关注 {{方向=全部主题}}，补充 {{备注?}}'
    const parsed = parsePromptTemplate(raw)

    assert.equal(parsed.hasSlots, true)
    assert.equal(hasTemplateSlots(raw), true)
    assert.equal(parsed.occurrenceCount, 4)
    assert.equal(parsed.slots.length, 4)

    assert.deepEqual(parsed.slots[0], {
      name: '目标',
      kind: 'required',
      required: true,
      defaultValue: '',
      multiline: false,
    })
    assert.deepEqual(parsed.slots[1], {
      name: '范围',
      kind: 'enum',
      required: false,
      defaultValue: '7天',
      options: ['7天', '14天', '30天'],
      multiline: false,
    })
    assert.deepEqual(parsed.slots[2], {
      name: '方向',
      kind: 'default',
      required: false,
      defaultValue: '全部主题',
      multiline: false,
    })
    assert.deepEqual(parsed.slots[3], {
      name: '备注',
      kind: 'optional',
      required: false,
      defaultValue: '',
      multiline: false,
    })

    const initial = createInitialTemplateValues(parsed)
    assert.deepEqual(initial, {
      目标: '',
      范围: '7天',
      方向: '全部主题',
      备注: '',
    })
    assert.equal(isTemplateUntouched(parsed, initial), true)
    assert.equal(findFirstMissingRequiredSlot(parsed, initial)?.name, '目标')
    assert.equal(
      renderTemplateText(parsed, { 目标: '性能瓶颈', 范围: '14天', 方向: '', 备注: '' }),
      '分析 性能瓶颈，范围 14天，关注 ，补充 ',
    )
    // Clearing a default slot or leaving optional blank does not block submit.
    assert.equal(
      findFirstMissingRequiredSlot(parsed, { 目标: '性能瓶颈', 范围: '14天', 方向: '', 备注: '' }),
      null,
    )
  })

  test('supports default values containing colons/URLs and trims/deduplicates enum options', { timeout: 60_000 }, () => {
    const raw = '参考 {{出处=https://example.com/a?x=1}}，风格 {{风格:简洁 | 详尽 | | 简洁}}'
    const parsed = parsePromptTemplate(raw)
    assert.equal(parsed.slots.length, 2)
    assert.deepEqual(parsed.slots[0], {
      name: '出处',
      kind: 'default',
      required: false,
      defaultValue: 'https://example.com/a?x=1',
      multiline: false,
    })
    assert.deepEqual(parsed.slots[1], {
      name: '风格',
      kind: 'enum',
      required: false,
      defaultValue: '简洁',
      options: ['简洁', '详尽'],
      multiline: false,
    })
    // Outer whitespace inside braces stays rejected even with valid pipe options.
    assert.equal(hasTemplateSlots('{{风格: 简洁 | 详尽 }}'), false)
  })

  test('strictly rejects GitHub Actions, Go/Helm/Mustache, nested braces, newlines, and invalid tokens', { timeout: 60_000 }, () => {
    const falsePositives = [
      'Run with ${{ secrets.API_KEY }} and ${{env.NODE_ENV}}',
      'Helm value: {{ .Values.image.tag }}',
      'Leading space {{ name}} and trailing {{name }}',
      'Mustache triple {{{rawHtml}}}',
      'Empty {{}} or missing name {{=abc}} {{:a|b}} {{?}}',
      'Single enum option {{env:prod}} or duplicate-only {{env:prod|prod}}',
      'Multiline brace {{\nfoo\n}} and nested {{a{b}}}',
      'Code-like spaces {{a = b}} {{a : x|y}} or equality {{a==b}}',
      'Prototype keys {{__proto__}} {{constructor}} {{prototype}}',
    ]

    for (const sample of falsePositives) {
      assert.equal(hasTemplateSlots(sample), false, `should ignore: ${sample}`)
      const parsed = parsePromptTemplate(sample)
      assert.equal(parsed.slots.length, 0)
      assert.equal(renderTemplateText(parsed, {}), sample)
    }

    // Valid slot mixed with ignored template code keeps ignored snippets verbatim.
    const mixed = '部署 ${{ secrets.TOKEN }} 到 {{环境:staging|prod}}（镜像 {{ .Values.tag }}）'
    const parsed = parsePromptTemplate(mixed)
    assert.equal(parsed.slots.length, 1)
    assert.equal(parsed.slots[0]?.name, '环境')
    assert.equal(
      renderTemplateText(parsed, { 环境: 'prod' }),
      '部署 ${{ secrets.TOKEN }} 到 prod（镜像 {{ .Values.tag }}）',
    )
  })

  test('synchronizes duplicate variable names across multiple occurrences', { timeout: 60_000 }, () => {
    const raw = '把 {{目标语言:中文|英文|日文}} 润色自然，并保留 {{目标语言}} 术语一致性。'
    const parsed = parsePromptTemplate(raw)

    assert.equal(parsed.slots.length, 1)
    assert.equal(parsed.occurrenceCount, 2)
    assert.equal(parsed.slots[0]?.kind, 'enum')
    assert.deepEqual(parsed.slots[0]?.options, ['中文', '英文', '日文'])

    const init = createTemplateSession(raw)
    assert.ok(init !== null)
    assert.equal(init.text, '把 中文 润色自然，并保留 中文 术语一致性。')

    const updated = updateTemplateSessionValue(init.session, '目标语言', '英文')
    assert.equal(updated.text, '把 英文 润色自然，并保留 英文 术语一致性。')
    assert.equal(isTemplateUntouched(parsed, updated.session.values), false)

    const reverted = updateTemplateSessionValue(updated.session, '目标语言', '中文')
    assert.equal(isTemplateUntouched(parsed, reverted.session.values), true)
  })

  test('detects standalone-line slots as multiline while keeping inline slots single-line', { timeout: 60_000 }, () => {
    const clip = '提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}'
    const parsedClip = parsePromptTemplate(clip)
    assert.equal(parsedClip.slots.length, 2)
    assert.equal(parsedClip.slotByName['出处']?.multiline, false)
    assert.equal(parsedClip.slotByName['原文内容']?.multiline, true)

    const padded = '前言\r\n  \t{{正文}}\t  \r\n后记'
    const parsedPadded = parsePromptTemplate(padded)
    assert.equal(parsedPadded.slots[0]?.multiline, true)

    const solo = '{{唯一内容}}'
    assert.equal(parsePromptTemplate(solo).slots[0]?.multiline, true)

    const pairOnLine = '{{甲}} {{乙}}'
    const parsedPair = parsePromptTemplate(pairOnLine)
    assert.equal(parsedPair.slots[0]?.multiline, false)
    assert.equal(parsedPair.slots[1]?.multiline, false)
  })

  test('validates whitespace-only required values and returns null session for plain prompts', { timeout: 60_000 }, () => {
    assert.equal(createTemplateSession('普通提示词没有变量'), null)

    const parsed = parsePromptTemplate('检索「{{关键词}}」并聚焦 {{目录=全部}}')
    assert.equal(findFirstMissingRequiredSlot(parsed, { 关键词: '   ', 目录: '全部' })?.name, '关键词')
    assert.equal(findFirstMissingRequiredSlot(parsed, { 关键词: '缓存', 目录: '' }), null)
  })
})
