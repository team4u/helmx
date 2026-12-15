import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  DEFAULT_HELMX_LOCALE,
  HELMX_LOCALES,
  LOCALIZED_TEXT_JSON_SCHEMA,
  createLocaleTranslator,
  isHelmxLocale,
  normalizeLocaleTag,
  parseLocalizedText,
  parseNonEmptyLocalizedText,
  resolveLocalizedText,
} from '../src/index.js'

test('HELMX_LOCALES, normalizeLocaleTag, and isHelmxLocale', () => {
  assert.deepEqual(HELMX_LOCALES, ['en', 'zh-CN'])
  assert.equal(DEFAULT_HELMX_LOCALE, 'en')

  for (const tag of ['zh', 'zh-CN', 'zh-cn', 'zh-TW', 'zh-HK', 'zh-SG', 'zh-Hans', 'zh-Hant', 'ZH', ' zh-CN ']) {
    assert.equal(normalizeLocaleTag(tag), 'zh-CN', JSON.stringify(tag))
  }
  for (const tag of ['en', 'EN', 'en-US', 'en-GB', 'fr', 'ja-JP', 'pt-BR', '', '   ', 'garbage', 'zh_CN', '42', null, undefined, 42]) {
    assert.equal(normalizeLocaleTag(tag as string | null | undefined), 'en', JSON.stringify(tag))
  }

  assert.deepEqual([isHelmxLocale('en'), isHelmxLocale('zh-CN')], [true, true])
  for (const bad of ['zh-cn', 'ZH-CN', 'EN', 'fr', '', 42, null, undefined, { en: 'x' }]) {
    assert.equal(isHelmxLocale(bad), false, JSON.stringify(bad))
  }
})

test('parseLocalizedText, parseNonEmptyLocalizedText, and LOCALIZED_TEXT_JSON_SCHEMA', () => {
  for (const ok of ['hello', '', { en: 'Hi' }, { 'zh-CN': '你好' }, { en: 'Hi', 'zh-CN': '你好' }]) {
    assert.deepEqual(parseLocalizedText(ok), ok)
  }
  for (const bad of [undefined, null, 42, true, [], {}, { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: 'Hi', fr: 'x' }]) {
    assert.equal(parseLocalizedText(bad), undefined, JSON.stringify(bad))
  }

  for (const ok of ['hello', '  padded  ', { en: 'Hi' }, { 'zh-CN': '你好' }, { en: 'Hi', 'zh-CN': '你好' }]) {
    assert.deepEqual(parseNonEmptyLocalizedText(ok), ok)
  }
  for (const bad of ['', '   ', '\t\n ', { en: '' }, { en: 'Hi', 'zh-CN': ' ' }, { 'zh-CN': '\t' }, { fr: 'x' }, { 'zh-cn': 'x' }, { 'ZH-CN': 'x' }, { en: 1 }, { en: 'Hi', fr: 'x' }, {}, [], 42, true, null, undefined]) {
    assert.equal(parseNonEmptyLocalizedText(bad), undefined, JSON.stringify(bad))
  }

  assert.deepEqual(LOCALIZED_TEXT_JSON_SCHEMA, {
    anyOf: [
      { type: 'string', minLength: 1 },
      { type: 'object', additionalProperties: false, minProperties: 1, properties: { en: { type: 'string' }, 'zh-CN': { type: 'string' } } },
    ],
  })
})

test('resolveLocalizedText & createLocaleTranslator fallback chains', () => {
  const both = { en: 'Hi', 'zh-CN': '你好' }
  assert.deepEqual(
    [
      resolveLocalizedText('hello', 'zh-CN'), resolveLocalizedText('hello', 'en'),
      resolveLocalizedText(both, 'zh-CN'), resolveLocalizedText(both, 'en'),
      resolveLocalizedText({ en: 'Hi' }, 'zh-CN'), resolveLocalizedText({ 'zh-CN': '你好' }, 'en'),
    ],
    ['hello', 'hello', '你好', 'Hi', 'Hi', '你好'],
  )
  const zh = createLocaleTranslator('zh-CN')
  const en = createLocaleTranslator('en')
  assert.deepEqual([zh('plain'), zh(both), en(both), en({ 'zh-CN': '你好' }), zh(both)], ['plain', '你好', 'Hi', '你好', zh(both)])
})
