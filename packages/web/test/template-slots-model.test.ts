/**
 * Pure unit tests for `template-slots-model.ts` & `prompt-templates-model.ts`.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { DEFAULT_NOTES_STARTERS } from '@helmx/plugins'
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
import { formatTemplateModelBadge, mergePromptTemplates, presetOfTemplate, selectEmptyPinnedStarters } from '../src/conversation/prompt-templates-model.js'
import { detectCompletionToken } from '../src/conversation/composer-completion-model.js'
import { buildSlashMenuItems, filterSlashMenuItems, removeTokenBeforeCaret } from '../src/lib/commands-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'

describe('template-slots-model', () => {
  test('parses 4 slot syntaxes, URL defaults, trimmed/deduped enums, duplicate sync, and multiline detection', () => {
    const raw = '分析 {{目标}}，范围 {{范围:7天|14天|30天|14天}}，关注 {{方向=全部主题}}，补充 {{备注?}}'
    const parsed = parsePromptTemplate(raw)
    assert.ok(parsed.hasSlots && hasTemplateSlots(raw) && parsed.occurrenceCount === 4)
    assert.deepEqual(parsed.slots, [
      { name: '目标', kind: 'required', required: true, defaultValue: '', multiline: false },
      { name: '范围', kind: 'enum', required: false, defaultValue: '7天', options: ['7天', '14天', '30天'], multiline: false },
      { name: '方向', kind: 'default', required: false, defaultValue: '全部主题', multiline: false },
      { name: '备注', kind: 'optional', required: false, defaultValue: '', multiline: false },
    ])
    const initial = createInitialTemplateValues(parsed)
    assert.deepEqual(initial, { 目标: '', 范围: '7天', 方向: '全部主题', 备注: '' })
    assert.ok(isTemplateUntouched(parsed, initial) && findFirstMissingRequiredSlot(parsed, initial)?.name === '目标')
    assert.equal(renderTemplateText(parsed, { 目标: '性能瓶颈', 范围: '14天', 方向: '', 备注: '' }), '分析 性能瓶颈，范围 14天，关注 ，补充 ')
    assert.equal(findFirstMissingRequiredSlot(parsed, { 目标: '性能瓶颈', 范围: '14天', 方向: '', 备注: '' }), null)

    const urlParsed = parsePromptTemplate('参考 {{出处=https://example.com/a?x=1}}，风格 {{风格:简洁 | 详尽 | | 简洁}}')
    assert.deepEqual(urlParsed.slots, [
      { name: '出处', kind: 'default', required: false, defaultValue: 'https://example.com/a?x=1', multiline: false },
      { name: '风格', kind: 'enum', required: false, defaultValue: '简洁', options: ['简洁', '详尽'], multiline: false },
    ])
    assert.equal(hasTemplateSlots('{{风格: 简洁 | 详尽 }}'), false)

    // Duplicate variable synchronization
    const dupRaw = '把 {{目标语言:中文|英文|日文}} 润色自然，并保留 {{目标语言}} 术语一致性。'
    const dupParsed = parsePromptTemplate(dupRaw)
    assert.ok(dupParsed.slots.length === 1 && dupParsed.occurrenceCount === 2 && dupParsed.slots[0]?.kind === 'enum')
    const init = createTemplateSession(dupRaw)!
    assert.equal(init.text, '把 中文 润色自然，并保留 中文 术语一致性。')
    const updated = updateTemplateSessionValue(init.session, '目标语言', '英文')
    assert.equal(updated.text, '把 英文 润色自然，并保留 英文 术语一致性。')
    assert.equal(isTemplateUntouched(dupParsed, updated.session.values), false)
    assert.equal(isTemplateUntouched(dupParsed, updateTemplateSessionValue(updated.session, '目标语言', '中文').session.values), true)

    // Multiline detection & plain/whitespace validation
    const clip = parsePromptTemplate('提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}')
    assert.deepEqual([clip.slotByName['出处']?.multiline, clip.slotByName['原文内容']?.multiline], [false, true])
    assert.equal(parsePromptTemplate('前言\r\n  \t{{正文}}\t  \r\n后记').slots[0]?.multiline, true)
    assert.equal(parsePromptTemplate('{{唯一内容}}').slots[0]?.multiline, true)
    assert.deepEqual(parsePromptTemplate('{{甲}} {{乙}}').slots.map((s) => s.multiline), [false, false])

    assert.equal(createTemplateSession('普通提示词没有变量'), null)
    const ws = parsePromptTemplate('检索「{{关键词}}」并聚焦 {{目录=全部}}')
    assert.equal(findFirstMissingRequiredSlot(ws, { 关键词: '   ', 目录: '全部' })?.name, '关键词')
    assert.equal(findFirstMissingRequiredSlot(ws, { 关键词: '缓存', 目录: '' }), null)
  })

  test('strictly rejects non-slot template syntaxes and keeps ignored snippets verbatim when mixed', () => {
    for (const sample of [
      'Run with ${{ secrets.API_KEY }} and ${{env.NODE_ENV}}',
      'Helm value: {{ .Values.image.tag }}',
      'Leading space {{ name}} and trailing {{name }}',
      'Mustache triple {{{rawHtml}}}',
      'Empty {{}} or missing name {{=abc}} {{:a|b}} {{?}}',
      'Single enum option {{env:prod}} or duplicate-only {{env:prod|prod}}',
      'Multiline brace {{\nfoo\n}} and nested {{a{b}}}',
      'Code-like spaces {{a = b}} {{a : x|y}} or equality {{a==b}}',
      'Prototype keys {{__proto__}} {{constructor}} {{prototype}}',
    ]) {
      assert.equal(hasTemplateSlots(sample), false, sample)
      const parsed = parsePromptTemplate(sample)
      assert.equal(parsed.slots.length, 0)
      assert.equal(renderTemplateText(parsed, {}), sample)
    }
    const mixed = parsePromptTemplate('部署 ${{ secrets.TOKEN }} 到 {{环境:staging|prod}}（镜像 {{ .Values.tag }}）')
    assert.ok(mixed.slots.length === 1 && mixed.slots[0]?.name === '环境')
    assert.equal(renderTemplateText(mixed, { 环境: 'prod' }), '部署 ${{ secrets.TOKEN }} 到 prod（镜像 {{ .Values.tag }}）')
  })

  test('parses @format suffixes, rejects @unknown, and propagates format on duplicate names', () => {
    const parsed = parsePromptTemplate(
      '检查 {{目录@directory}} 下的 {{文件@file?}}，用 {{评审模型@model=tier/reviewer}} 在 {{节点@node}} 由 {{角色@profile=coder}} 执行，邮箱 {{邮箱=user@example.com}}，忽略 {{未知@unknown}} 和 {{@directory}}',
    )
    assert.deepEqual(parsed.slots, [
      { name: '目录', kind: 'required', required: true, defaultValue: '', multiline: false, format: 'directory' },
      { name: '文件', kind: 'optional', required: false, defaultValue: '', multiline: false, format: 'file' },
      { name: '评审模型', kind: 'default', required: false, defaultValue: 'tier/reviewer', multiline: false, format: 'model' },
      { name: '节点', kind: 'required', required: true, defaultValue: '', multiline: false, format: 'node' },
      { name: '角色', kind: 'default', required: false, defaultValue: 'coder', multiline: false, format: 'profile' },
      { name: '邮箱', kind: 'default', required: false, defaultValue: 'user@example.com', multiline: false },
    ])
    const rendered = renderTemplateText(parsed, { ...createInitialTemplateValues(parsed), 目录: '/repo/app', 节点: 'gpu-1' })
    for (const s of ['/repo/app', 'tier/reviewer', 'user@example.com', '{{未知@unknown}}']) assert.ok(rendered.includes(s))
    for (const bad of ['{{foo@bar}}', '{{@directory}}', '{{a@directory:opt1|opt2}}']) assert.equal(hasTemplateSlots(bad), false)
    assert.equal(parsePromptTemplate('先看 {{目标}}，再在 {{目标@directory}} 运行测试').slotByName['目标']?.format, 'directory')
  })

  test('parses and renders all 4 builtin:notes default starters cleanly without unresolved braces', () => {
    assert.equal(DEFAULT_NOTES_STARTERS.length, 4)
    for (const starter of DEFAULT_NOTES_STARTERS) {
      const parsed = parsePromptTemplate(starter.prompt)
      assert.ok(parsed.hasSlots && parsed.slots.length > 0)
      for (const seg of parsed.segments) if (seg.kind === 'text') assert.ok(!seg.text.includes('{{') && !seg.text.includes('}}'))
      const init = createTemplateSession(starter.prompt)!
      assert.ok(init !== null && !init.text.includes('{{') && !init.text.includes('}}') && init.text.trim().length > 0)
      const filled = { ...init.session.values }
      for (const slot of parsed.slots) if (slot.required) filled[slot.name] = `示例_${slot.name}`
      assert.equal(findFirstMissingRequiredSlot(parsed, filled), null)
      const rendered = renderTemplateText(parsed, filled)
      assert.ok(!rendered.includes('{{') && !rendered.includes('}}'))
      for (const slot of parsed.slots) assert.ok(rendered.includes(filled[slot.name]!))
    }
    const [qc, clip, org, search] = DEFAULT_NOTES_STARTERS.map((s) => parsePromptTemplate(s.prompt))
    assert.deepEqual([qc?.slotByName['内容']?.multiline, clip?.slotByName['出处']?.defaultValue, clip?.slotByName['原文内容']?.multiline, org?.slotByName['笔记本']?.defaultValue, org?.slotByName['关注方向']?.defaultValue], [true, '无', true, '默认笔记库', '全部主题'])
    assert.deepEqual(org?.slotByName['范围']?.options, ['7天', '14天', '30天'])
    assert.equal(findFirstMissingRequiredSlot(org!, createInitialTemplateValues(org!)), null)
    assert.deepEqual([search?.slotByName['关键词或问题']?.required, search?.slotByName['关键词或问题']?.multiline], [true, false])
  })

  test('prompt-templates-model helpers and Chinese slash fuzzy template search', () => {
    const starters = [
      { label: 'P1', prompt: 'p1' }, { label: 'Unpinned', prompt: 'p-hide', pinToEmpty: false },
      { label: 'P2', prompt: 'p2', pinToEmpty: true, model: 'openai/gpt-5', thinkingLevel: 'high' },
      { label: 'P3', prompt: 'p3' }, { label: 'P4', prompt: 'p4' }, { label: 'P5', prompt: 'p5' },
      { label: 'P6', prompt: 'p6' }, { label: 'P7', prompt: 'p7' },
    ]
    assert.deepEqual(selectEmptyPinnedStarters(starters).map((s) => s.label), ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'])
    assert.deepEqual(presetOfTemplate(starters[2]!), { model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'nextTurn' })
    assert.deepEqual(presetOfTemplate({ model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'session' }), { model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'session' })
    assert.equal(presetOfTemplate(starters[0]!), undefined)
    assert.equal(formatTemplateModelBadge(starters[2]!), 'gpt-5 · high')
    assert.equal(formatTemplateModelBadge(starters[2]!, { session: '会话', nextTurn: '临时' }), 'gpt-5 · high · 临时')
    assert.equal(formatTemplateModelBadge({ model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'session' }, { session: '会话', nextTurn: '临时' }), 'gpt-5 · high · 会话')

    const merged = mergePromptTemplates(
      [{ label: '角色代码审查', prompt: '审查 {{目录@directory}}', model: 'tier/reviewer' }],
      [{ id: 'daily-summary', label: '每日进度总结', prompt: '总结今天的工作' }],
    )
    assert.deepEqual(merged.map((m) => m.source), ['profile', 'global'])

    const picked: string[] = []
    const slashItems = buildSlashMenuItems([], [], () => {}, 'zh-CN', createWebTranslator('zh-CN'), { templates: merged, onSelectTemplate: (tpl) => picked.push(tpl.key) })
    const bySubstr = filterSlashMenuItems(slashItems, '代码')
    assert.deepEqual([bySubstr[0]?.label, bySubstr[0]?.badge, bySubstr[0]?.apply], ['角色代码审查', '角色', undefined])
    assert.deepEqual([filterSlashMenuItems(slashItems, '每总')[0]?.label, filterSlashMenuItems(slashItems, '每总')[0]?.badge], ['每日进度总结', '通用'])
    assert.equal(filterSlashMenuItems(slashItems, 'daily')[0]?.label, '每日进度总结')
    bySubstr[0]?.run?.()
    assert.deepEqual(picked, [merged[0]!.key])

    assert.deepEqual(detectCompletionToken('/代码评审'), { trigger: '/', query: '代码评审', tokenStart: 0 })
    assert.deepEqual(detectCompletionToken('先看 /每总'), { trigger: '/', query: '每总', tokenStart: 3 })
    assert.deepEqual([detectCompletionToken('/root/code'), detectCompletionToken('a/b')], [null, null])
    assert.deepEqual(removeTokenBeforeCaret('/代码评审', 5), { next: '', nextCaret: 0 })
    assert.deepEqual(removeTokenBeforeCaret('已有草稿 /代码评审', 10), { next: '已有草稿 ', nextCaret: 5 })
  })
})
