/**
 * Profile.starters web tests:
 * 1. Pure functions (validation edges & shape conversion);
 * 2. ProfileDetailDrawer SSR (starters editor, zero emoji, zh-CN);
 * 3. ConversationTimeline SSR (empty-page chips, anti-misjudge gates).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationEntry, ConversationSummary, InputOrigin, Profile, ProfileStarterPrompt } from '@helmx/protocol'
import {
  startersAtLimit,
  startersToDrafts,
  validateStarterDraft,
  validateStarterDrafts,
} from '../src/profiles/profile-center-model.js'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

;(globalThis as Record<string, unknown>).React = React
const e = React.createElement
const enT = createWebTranslator('en')
const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}][\u{2600}-\u{26FF}]?[\u{2700}-\u{27BF}]?/u

const profileWithStarters: Profile = {
  id: 'helper',
  name: '助手',
  tags: [],
  starters: [
    { label: '写日报', prompt: '请生成今日工作日报' },
    { label: '清空收件箱', prompt: '整理我的收件箱并汇总', model: 'openai/gpt-5', modelScope: 'session' },
  ],
}

const renderDrawerHtml = (profile: Profile | null, isNew = false, locale: 'en' | 'zh-CN' = 'en') =>
  renderToStaticMarkup(
    e(
      HostStoreProviders,
      {
        value: makeTestStore({
          locale,
          profiles: profile ? [profile] : [profileWithStarters],
          models: [],
          nodes: [{ id: 'local', kind: 'local', online: true }],
          skills: [],
        }),
      },
      e(ProfileDetailDrawer, { profile, isNew, open: true, inline: true, onClose: () => {} }),
    ),
  )

const convSummary = (status: ConversationSummary['status'] = 'idle'): ConversationSummary =>
  makeConversation({
    id: 7,
    title: '空会话',
    profileId: 'helper',
    cwd: '/tmp',
    model: 'faux/model',
    status,
    stateChangeSeq: 1,
    completionSeq: 0,
  })

function renderTimeline(opts: {
  conversation?: ConversationSummary
  entries?: ConversationEntry[]
  nextCursor?: string
  omitDetail?: boolean
  loadErrors?: Record<string, string>
  starters?: ProfileStarterPrompt[]
  sendingPending?: boolean
  live?: {
    tools?: never[]
    queuedInputs: Array<{
      id: string;
      text: string;
      mode: 'steer' | 'followUp';
      origin: InputOrigin;
      createdAt: number;
      submissionId: string
    }>
  }
}): { html: string; clicks: string[] } {
  const conversation = opts.conversation ?? convSummary()
  const clicks: string[] = []
  const store = makeTestStore({
    conversations: [conversation],
    conversationDetails: opts.omitDetail
      ? {}
      : {
          [conversation.id]: {
            ...conversation,
            entries: opts.entries ?? [],
            ...(opts.nextCursor !== undefined ? { nextCursor: opts.nextCursor } : {}),
          },
        },
    ...(opts.loadErrors !== undefined ? { loadErrors: opts.loadErrors } : {}),
    profiles: [{ id: 'helper', starters: opts.starters }],
    ...(opts.live !== undefined
      ? { conversationLives: { [conversation.id]: {
        conversationId: conversation.id,
        text: '',
        tools: [] as never[],
        queuedInputs: opts.live.queuedInputs,
        updatedAt: 1,
      } } }
      : {}),
  })
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ConversationTimeline, {
        conversation,
        detailEntries: opts.entries ?? [],
        starters: opts.starters,
        sendingPending: opts.sendingPending ?? false,
        ...(opts.live !== undefined ? { live: store.getConversationLive(conversation.id) } : {}),
        onRequestEdit: () => {},
        onRequestStarter: (text) => { clicks.push(text) },
      }),
    ),
  )
  return { html, clicks }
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
    if (depth === 0) return {
      html: html.slice(start, match.index + match[0].length),
      endIndex: match.index + match[0].length,
    }
  }
  return null
}

const sampleStarters = [
  { label: '写周报', prompt: '请汇总本周进展' },
  { label: '代码审查', prompt: '审查当前分支' },
]

test('starters pure functions: validation edges and shape conversion', () => {
  assert.equal(validateStarterDraft({ label: '标题', prompt: '内容' }, enT), null)
  assert.equal(validateStarterDraft({ label: '  带空白  ', prompt: '内容' }, enT), null)
  assert.match(validateStarterDraft({ label: '', prompt: 'x' }, enT)!, /Title/)
  assert.match(validateStarterDraft({ label: '   ', prompt: 'x' }, enT)!, /Title/)
  assert.match(validateStarterDraft({ label: 'x', prompt: '' }, enT)!, /whitespace only/)
  assert.match(validateStarterDraft({ label: 'x', prompt: ' \n ' }, enT)!, /whitespace only/)
  assert.equal(validateStarterDraft({ label: '🎉'.repeat(24), prompt: 'x' }, enT), null)
  assert.match(validateStarterDraft({ label: '🎉'.repeat(25), prompt: 'x' }, enT)!, /24/)
  assert.match(validateStarterDraft({ label: 'x', prompt: 'y'.repeat(4001) }, enT)!, /4000/)

  assert.equal(validateStarterDrafts([{ label: 'a', prompt: 'b' }], enT), null)
  assert.equal(validateStarterDrafts([{ label: 'a', prompt: 'b' }, { label: '', prompt: 'c' }], enT)!.index, 1)

  assert.deepEqual(startersToDrafts([{ label: 'L', prompt: 'P' }]), [{ label: 'L', prompt: 'P' }])
  const full = [{
    label: 'L',
    prompt: 'P',
    pinToEmpty: false,
    autoSend: true,
    model: 'tier/reviewer',
    thinkingLevel: 'high',
    modelScope: 'session' as const,
  }]
  assert.deepEqual(startersToDrafts(full), full)
  assert.match(
    validateStarterDraft({ label: 'Slotted', prompt: 'Check {{topic}}', autoSend: true }, enT)!,
    /variable slots/,
  )
  assert.deepEqual(startersToDrafts(undefined), [])
  assert.equal(startersAtLimit(Array.from({ length: 19 }, (_, i) => ({ label: `s${i}`, prompt: 'p' }))), false)
  assert.equal(startersAtLimit(Array.from({ length: 20 }, (_, i) => ({ label: `s${i}`, prompt: 'p' }))), true)
})

test('ProfileDetailDrawer: starters editor renders collapsible entries and auto-expands invalid (zero emoji)', () => {
  const html = renderDrawerHtml(profileWithStarters)
  for (const re of [
    /Empty-conversation starters/,
    /写日报/,
    /清空收件箱/,
    /gpt-5 · Session/,
    /Pinned/,
    /2\/20/,
    /Add starter/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_REGEX)

  const expandedHtml = renderDrawerHtml({ ...profileWithStarters, starters: [{ label: '', prompt: '请生成今日工作日报' }] })
  for (const re of [
    /profile-starter-prompt/,
    /helmx-md-root--field/,
    /Insert variable/,
    /Pin to empty page/,
    /Model preset/,
  ]) {
    assert.match(expandedHtml, re)
  }
  assert.doesNotMatch(expandedHtml, EMOJI_REGEX)
})

test('ConversationTimeline empty-page chips only display first 6 starters with pinToEmpty !== false', () => {
  const { html } = renderTimeline({
    starters: [
      { label: 'Pinned 1', prompt: 'p1' },
      { label: 'Hidden Unpinned', prompt: 'p-hidden', pinToEmpty: false },
      { label: 'Pinned 2', prompt: 'p2', pinToEmpty: true },
      { label: 'Pinned 3', prompt: 'p3' },
      { label: 'Pinned 4', prompt: 'p4' },
      { label: 'Pinned 5', prompt: 'p5' },
      { label: 'Pinned 6', prompt: 'p6' },
      { label: 'Overflow 7', prompt: 'p7' },
    ],
  })
  assert.match(html, /Pinned 1/)
  assert.match(html, /Pinned 6/)
  assert.doesNotMatch(html, /Hidden Unpinned/)
  assert.doesNotMatch(html, /Overflow 7/)
})

test('ConversationTimeline: empty conversations render starter buttons (not history edit anchors)', () => {
  const { html } = renderTimeline({ starters: sampleStarters })
  const slot = extractCenterSlot(html)
  assert.ok(slot !== null)
  assert.match(slot.html, /timeline-empty-state/)
  assert.match(slot.html, /timeline-starters/)
  assert.ok(html.indexOf('<div class="timeline-inner">') >= slot.endIndex)
  assert.match(html, /写周报/)
  assert.match(html, /代码审查/)
  assert.doesNotMatch(html, /msg-human-pill/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ConversationTimeline: nothing renders with earlier pages/working/sending/queued/non-empty history', () => {
  const paged = renderTimeline({ starters: sampleStarters, nextCursor: '{"after":5}' })
  assert.doesNotMatch(paged.html, /timeline-starters/)
  const pagedSlot = extractCenterSlot(paged.html)!
  assert.match(pagedSlot.html, /timeline-load-older-btn/)
  assert.ok(paged.html.indexOf('<div class="timeline-inner">') >= pagedSlot.endIndex)

  const working = renderTimeline({ starters: sampleStarters, conversation: convSummary('working') })
  assert.doesNotMatch(working.html, /timeline-starters/)
  assert.doesNotMatch(working.html, /timeline-center-slot/)

  assert.doesNotMatch(
    renderTimeline({ starters: sampleStarters, conversation: convSummary('blocked') }).html,
    /timeline-starters/,
  )

  const sending = renderTimeline({ starters: sampleStarters, sendingPending: true })
  assert.doesNotMatch(sending.html, /timeline-starters/)
  assert.doesNotMatch(sending.html, /timeline-center-slot/)

  assert.doesNotMatch(
    renderTimeline({
      starters: sampleStarters,
      live: { queuedInputs: [{
        id: 'q1',
        submissionId: '10',
        text: 'x',
        mode: 'followUp',
        origin: 'human',
        createdAt: 1,
      }] },
    }).html,
    /timeline-starters/,
  )

  const entry: ConversationEntry = {
    id: 'e1',
    kind: 'helmx.input',
    data: { id: 'i1', text: 'hello', origin: 'human', createdAt: 1 },
  }
  const nonEmpty = renderTimeline({ starters: sampleStarters, entries: [entry] })
  assert.doesNotMatch(nonEmpty.html, /timeline-starters/)
  assert.doesNotMatch(nonEmpty.html, /timeline-center-slot/)

  const nonEmptyPaged = renderTimeline({ starters: sampleStarters, nextCursor: '{"after":2}', entries: [entry] })
  const nonEmptyPagedSlot = extractCenterSlot(nonEmptyPaged.html)!
  assert.match(nonEmptyPagedSlot.html, /timeline-load-older-btn/)
  assert.ok(nonEmptyPaged.html.indexOf('<div class="timeline-inner">') >= nonEmptyPagedSlot.endIndex)

  assert.match(extractCenterSlot(renderTimeline({ omitDetail: true }).html)!.html, /timeline-loading-state/)
  assert.match(
    extractCenterSlot(renderTimeline({ entries: [entry], loadErrors: { 'history:7': '历史加载失败' } }).html)!.html,
    /历史加载失败/,
  )

  const emptyList = renderTimeline({ starters: [] })
  assert.doesNotMatch(emptyList.html, /timeline-starters/)
  assert.ok(extractCenterSlot(emptyList.html) !== null)
})

test('ProfileDetailDrawer & validateStarterDraft: zh-CN locale renders localized drawer fields and errors', () => {
  const zh = createWebTranslator('zh-CN')
  assert.match(validateStarterDraft({ label: '', prompt: 'x' }, zh)!, /标题去除首尾空白后不能为空/)
  assert.match(validateStarterDraft({ label: 'a', prompt: '   ' }, zh)!, /提示词不能是纯空白/)
  assert.match(validateStarterDraft({ label: '🎉'.repeat(25), prompt: 'x' }, zh)!, /最多 24 个 Unicode 码点/)
  assert.match(validateStarterDraft({ label: 'x', prompt: 'y'.repeat(4001) }, zh)!, /最多 4000 个 Unicode 码点/)

  const zhEditHtml = renderDrawerHtml(profileWithStarters, false, 'zh-CN')
  for (const re of [
    /角色 ID/,
    /角色名称/,
    /默认模型/,
    /思考档位/,
    /默认节点/,
    /工作目录/,
    /系统提示词 \(SYSTEM\.md\)/,
    /空白会话引导词/,
    /添加引导词/,
    /可用技能白名单/,
    /删除角色/,
    /保存角色/,
  ]) {
    assert.match(zhEditHtml, re)
  }
  assert.doesNotMatch(zhEditHtml, /id="profile-form-desc"/)
  assert.doesNotMatch(zhEditHtml, /Empty-conversation starters/)
  assert.doesNotMatch(zhEditHtml, /Save profile/)

  const zhNewHtml = renderDrawerHtml(null, true, 'zh-CN')
  assert.match(zhNewHtml, /新建智能体角色/)
  assert.match(zhNewHtml, /未配置时使用系统默认引导提示。/)
})
