import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationEntry, ConversationSummary, InputOrigin, Profile, ProfileStarterPrompt } from '@helmx/protocol'
import { startersAtLimit, startersToDrafts, validateStarterDraft, validateStarterDrafts } from '../src/profiles/profile-center-model.js'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

;(globalThis as Record<string, unknown>).React = React
const e = React.createElement
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}][\u{2600}-\u{26FF}]?[\u{2700}-\u{27BF}]?/u

const profileWithStarters: Profile = {
  id: 'helper', name: '助手', tags: [],
  starters: [
    { label: '写日报', prompt: '请生成今日工作日报' },
    { label: '清空收件箱', prompt: '整理我的收件箱并汇总', model: 'openai/gpt-5', modelScope: 'session' },
  ],
}
const sampleStarters = [{ label: '写周报', prompt: '请汇总本周进展' }, { label: '代码审查', prompt: '审查当前分支' }]

const renderDrawerHtml = (profile: Profile | null, isNew = false, locale: 'en' | 'zh-CN' = 'en') =>
  renderToStaticMarkup(e(
    HostStoreProviders,
    { value: makeTestStore({ locale, profiles: profile ? [profile] : [profileWithStarters], models: [], nodes: [{ id: 'local', kind: 'local', online: true }], skills: [] }) },
    e(ProfileDetailDrawer, { profile, isNew, open: true, inline: true, onClose: () => {} }),
  ))

const convSummary = (status: ConversationSummary['status'] = 'idle'): ConversationSummary =>
  makeConversation({ id: 7, title: '空会话', profileId: 'helper', cwd: '/tmp', model: 'faux/model', status, stateChangeSeq: 1, completionSeq: 0 })

function renderTimeline(opts: {
  conversation?: ConversationSummary
  entries?: ConversationEntry[]
  nextCursor?: string
  omitDetail?: boolean
  loadErrors?: Record<string, string>
  starters?: ProfileStarterPrompt[]
  sendingPending?: boolean
  live?: { queuedInputs: Array<{ id: string; text: string; mode: 'steer' | 'followUp'; origin: InputOrigin; createdAt: number; submissionId: number }> }
}): string {
  const conversation = opts.conversation ?? convSummary()
  const store = makeTestStore({
    conversations: [conversation],
    conversationDetails: opts.omitDetail ? {} : { [conversation.id]: { ...conversation, entries: opts.entries ?? [], ...(opts.nextCursor !== undefined ? { nextCursor: opts.nextCursor } : {}) } },
    ...(opts.loadErrors !== undefined ? { loadErrors: opts.loadErrors } : {}),
    profiles: [{ id: 'helper', starters: opts.starters }],
    ...(opts.live !== undefined ? { conversationLives: { [conversation.id]: { conversationId: conversation.id, text: '', tools: [] as never[], queuedInputs: opts.live.queuedInputs, updatedAt: 1 } } } : {}),
  })
  return renderToStaticMarkup(e(
    HostStoreProviders, { value: store },
    e(ConversationTimeline, {
      conversation, detailEntries: opts.entries ?? [], starters: opts.starters, sendingPending: opts.sendingPending ?? false,
      ...(opts.live !== undefined ? { live: store.getConversationLive(conversation.id) } : {}),
      onRequestEdit: () => {}, onRequestStarter: () => {},
    }),
  ))
}

function extractCenterSlot(html: string): { html: string; endIndex: number } | null {
  const start = html.indexOf('<div class="timeline-center-slot">')
  if (start === -1) return null
  const tagRe = /<\/?div\b[^>]*>/g
  tagRe.lastIndex = start
  let depth = 0
  let match: RegExpExecArray | null
  while ((match = tagRe.exec(html)) !== null) {
    depth += match[0].startsWith('</div') ? -1 : 1
    if (depth === 0) return { html: html.slice(start, match.index + match[0].length), endIndex: match.index + match[0].length }
  }
  return null
}

test('starters pure functions: validation edges (en/zh-CN) and shape conversion', () => {
  assert.equal(validateStarterDraft({ label: '标题', prompt: '内容' }, enT), null)
  assert.equal(validateStarterDraft({ label: '  带空白  ', prompt: '内容' }, enT), null)
  assert.equal(validateStarterDraft({ label: '🎉'.repeat(24), prompt: 'x' }, enT), null)
  for (const [draft, t, re] of [
    [{ label: '', prompt: 'x' }, enT, /Title/], [{ label: '   ', prompt: 'x' }, enT, /Title/],
    [{ label: 'x', prompt: '' }, enT, /whitespace only/], [{ label: 'x', prompt: ' \n ' }, enT, /whitespace only/],
    [{ label: '🎉'.repeat(25), prompt: 'x' }, enT, /24/], [{ label: 'x', prompt: 'y'.repeat(4001) }, enT, /4000/],
    [{ label: 'Slotted', prompt: 'Check {{topic}}', autoSend: true }, enT, /variable slots/],
    [{ label: '', prompt: 'x' }, zhT, /标题去除首尾空白后不能为空/], [{ label: 'a', prompt: '   ' }, zhT, /提示词不能是纯空白/],
    [{ label: '🎉'.repeat(25), prompt: 'x' }, zhT, /最多 24 个 Unicode 码点/], [{ label: 'x', prompt: 'y'.repeat(4001) }, zhT, /最多 4000 个 Unicode 码点/],
  ] as const) assert.match(validateStarterDraft(draft, t)!, re)

  assert.equal(validateStarterDrafts([{ label: 'a', prompt: 'b' }], enT), null)
  assert.equal(validateStarterDrafts([{ label: 'a', prompt: 'b' }, { label: '', prompt: 'c' }], enT)!.index, 1)

  assert.deepEqual(startersToDrafts([{ label: 'L', prompt: 'P' }]), [{ label: 'L', prompt: 'P' }])
  const full = [{ label: 'L', prompt: 'P', pinToEmpty: false, autoSend: true, model: 'tier/reviewer', thinkingLevel: 'high', modelScope: 'session' as const }]
  assert.deepEqual(startersToDrafts(full), full)
  assert.deepEqual(startersToDrafts(undefined), [])
  assert.equal(startersAtLimit(Array.from({ length: 19 }, (_, i) => ({ label: `s${i}`, prompt: 'p' }))), false)
  assert.equal(startersAtLimit(Array.from({ length: 20 }, (_, i) => ({ label: `s${i}`, prompt: 'p' }))), true)
})

test('ProfileDetailDrawer SSR: collapsible starters, invalid auto-expand, zh-CN locale, and zero emoji', () => {
  const html = renderDrawerHtml(profileWithStarters)
  for (const s of ['Empty-conversation starters', '写日报', '清空收件箱', 'gpt-5 · Session', 'Pinned', '2/20', 'Add starter']) {
    assert.ok(html.includes(s), s)
  }
  assert.doesNotMatch(html, EMOJI_RE)

  const expanded = renderDrawerHtml({ ...profileWithStarters, starters: [{ label: '', prompt: '请生成今日工作日报' }] })
  for (const s of ['profile-starter-prompt', 'helmx-md-root--field', 'Insert variable', 'Pin to empty page', 'Model preset']) {
    assert.ok(expanded.includes(s), s)
  }
  assert.doesNotMatch(expanded, EMOJI_RE)

  const zhEdit = renderDrawerHtml(profileWithStarters, false, 'zh-CN')
  for (const s of ['角色 ID', '角色名称', '默认模型', '思考档位', '默认节点', '工作目录', '系统提示词 (SYSTEM.md)', '空白会话引导词', '添加引导词', '可用技能白名单', '删除角色', '保存角色']) {
    assert.ok(zhEdit.includes(s), s)
  }
  assert.doesNotMatch(zhEdit, /id="profile-form-desc"|Empty-conversation starters|Save profile/)

  const zhNew = renderDrawerHtml(null, true, 'zh-CN')
  assert.ok(zhNew.includes('新建智能体角色') && zhNew.includes('未配置时使用系统默认引导提示。'))
})

test('ConversationTimeline SSR: pinned top-6 chips, empty-page layout, and anti-misjudge gates', () => {
  const chipsHtml = renderTimeline({
    starters: [
      { label: 'Pinned 1', prompt: 'p1' }, { label: 'Hidden Unpinned', prompt: 'p-hidden', pinToEmpty: false },
      { label: 'Pinned 2', prompt: 'p2', pinToEmpty: true }, { label: 'Pinned 3', prompt: 'p3' },
      { label: 'Pinned 4', prompt: 'p4' }, { label: 'Pinned 5', prompt: 'p5' },
      { label: 'Pinned 6', prompt: 'p6' }, { label: 'Overflow 7', prompt: 'p7' },
    ],
  })
  assert.ok(chipsHtml.includes('Pinned 1') && chipsHtml.includes('Pinned 6') && !chipsHtml.includes('Hidden Unpinned') && !chipsHtml.includes('Overflow 7'))

  const emptyHtml = renderTimeline({ starters: sampleStarters })
  const slot = extractCenterSlot(emptyHtml)!
  assert.ok(slot !== null && slot.html.includes('timeline-empty-state') && slot.html.includes('timeline-starters'))
  assert.ok(emptyHtml.indexOf('<div class="timeline-inner">') >= slot.endIndex)
  assert.ok(emptyHtml.includes('写周报') && emptyHtml.includes('代码审查') && !emptyHtml.includes('msg-human-pill'))
  assert.doesNotMatch(emptyHtml, EMOJI_RE)

  // Anti-misjudge gates: paged, working, blocked, sending, queued, non-empty, loading, loadErrors, empty starters
  const paged = renderTimeline({ starters: sampleStarters, nextCursor: '{"after":5}' })
  const pagedSlot = extractCenterSlot(paged)!
  assert.ok(!paged.includes('timeline-starters') && pagedSlot.html.includes('timeline-load-older-btn') && paged.indexOf('<div class="timeline-inner">') >= pagedSlot.endIndex)

  for (const blockedHtml of [
    renderTimeline({ starters: sampleStarters, conversation: convSummary('working') }),
    renderTimeline({ starters: sampleStarters, sendingPending: true }),
  ]) assert.ok(!blockedHtml.includes('timeline-starters') && !blockedHtml.includes('timeline-center-slot'))

  assert.ok(!renderTimeline({ starters: sampleStarters, conversation: convSummary('blocked') }).includes('timeline-starters'))
  assert.ok(!renderTimeline({ starters: sampleStarters, live: { queuedInputs: [{ id: 'q1', submissionId: 10, text: 'x', mode: 'followUp', origin: 'human', createdAt: 1 }] } }).includes('timeline-starters'))

  const entry: ConversationEntry = { id: 1, kind: 'helmx.input', data: { id: 'i1', text: 'hello', origin: 'human', createdAt: 1 } }
  const nonEmpty = renderTimeline({ starters: sampleStarters, entries: [entry] })
  assert.ok(!nonEmpty.includes('timeline-starters') && !nonEmpty.includes('timeline-center-slot'))

  const nonEmptyPaged = renderTimeline({ starters: sampleStarters, nextCursor: '{"after":2}', entries: [entry] })
  const nonEmptyPagedSlot = extractCenterSlot(nonEmptyPaged)!
  assert.ok(nonEmptyPagedSlot.html.includes('timeline-load-older-btn') && nonEmptyPaged.indexOf('<div class="timeline-inner">') >= nonEmptyPagedSlot.endIndex)

  assert.ok(extractCenterSlot(renderTimeline({ omitDetail: true }))!.html.includes('timeline-loading-state'))
  assert.ok(extractCenterSlot(renderTimeline({ entries: [entry], loadErrors: { 'history:7': '历史加载失败' } }))!.html.includes('历史加载失败'))

  const emptyList = renderTimeline({ starters: [] })
  assert.ok(!emptyList.includes('timeline-starters') && extractCenterSlot(emptyList) !== null)
})
