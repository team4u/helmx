/**
 * Pure-model, SSR & DOM tests for the profile available-skills configuration:
 * - skills tri-state normalization in buildProfileSavePayload;
 * - summarizeSingleLine & drawer SSR allowlist description summaries;
 * - threshold-gated allowlist SearchBox, filtering, clear, selection preservation,
 *   focus-scoped layered Escape (IME guard -> clear -> close), and query reset.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import type { Profile, SkillSummary } from '@helmx/protocol'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'
import { summarizeSingleLine } from '../src/lib/format.js'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  mountDomRoot,
  waitForCondition,
} from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { jsonResponse } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

ensureHappyDom()
const e = React.createElement
const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const searchSkills: SkillSummary[] = [
  { id: 'alpha', name: '阿尔法', description: 'first skill', references: [] },
  { id: 'beta', name: 'Beta 审查', description: 'second skill', references: [] },
  { id: 'gamma', name: '伽马', description: 'runs database migrations', references: ['references/db.md'] },
  { id: 'delta', name: 'Delta', description: 'fourth skill', references: [] },
  { id: 'epsilon', name: 'Epsilon', description: 'fifth skill', references: [] },
  { id: 'zeta', name: 'Zeta', description: 'sixth skill', references: [] },
]
const allowlistProfile: Profile = { id: 'helper', name: '助手', tags: [], skills: [] }

const renderSkillsDrawerHtml = (profile: Profile, skills: SkillSummary[]) =>
  renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore({ profiles: [profile], models: [], skills }) },
      e(ProfileDetailDrawer, { profile, isNew: false, open: true, inline: true, onClose: () => {} }),
    ),
  )

const countCheckboxes = (html: string) => html.split('role="checkbox"').length - 1
const listCheckboxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.profile-skills-scroll [role="checkbox"]')]

function findCheckbox(host: HTMLElement, skillId: string): HTMLElement {
  for (const wrap of host.querySelectorAll<HTMLElement>('.profile-skills-scroll .helmx-checkbox-wrap')) {
    if (wrap.querySelector('.helmx-checkbox-label')?.textContent?.includes(`(${skillId})`)) {
      const btn = wrap.querySelector<HTMLElement>('[role="checkbox"]')
      assert.ok(btn !== null)
      return btn
    }
  }
  assert.fail(`checkbox for ${skillId} is rendered`)
}

async function mountSkillsDrawer(
  t: Pick<TestContext, 'onTestFinished'>,
  skills: SkillSummary[],
  onClose: () => void,
) {
  const detail: Profile = { ...allowlistProfile, name: '助手详情' }
  const restoreFetch = stubFetch(async (input) =>
    String(input) === '/api/profiles/helper' ? jsonResponse(detail) : jsonResponse({}, 404),
  )
  const store = makeTestStore({ profiles: [allowlistProfile], models: [], skills })
  const tree = (open: boolean) =>
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, { profile: allowlistProfile, isNew: false, open, inline: true, onClose }),
    )
  const mounted = await mountDomRoot(tree(true))
  t.onTestFinished(() => {
    mounted.unmount()
    restoreFetch()
  })
  await waitForCondition(() => mounted.host.querySelector('.primary-drawer-title')?.textContent === detail.name)
  const searchInput = mounted.host.querySelector<HTMLInputElement>('.search-box input')
  const content = mounted.host.querySelector<HTMLElement>('.primary-drawer-content')
  assert.ok(searchInput !== null && content !== null)
  return { host: mounted.host, searchInput, content, setOpen: (open: boolean) => mounted.rerender(tree(open)) }
}

test('buildProfileSavePayload: the skills tri-state is preserved in full; [] and undefined never normalize into each other', () => {
  assert.equal(
    'skills' in buildProfileSavePayload({ id: 'p', skills: undefined, source: { id: 'p', tags: [] }, isNew: false }),
    false,
  )
  assert.deepEqual(
    buildProfileSavePayload({ id: 'p', skills: [], source: { id: 'p', tags: [], skills: [] }, isNew: false }).skills,
    [],
  )
  assert.deepEqual(
    buildProfileSavePayload({
      id: 'p',
      skills: ['review', 'ghost-skill'],
      source: { id: 'p', tags: [], skills: ['review', 'ghost-skill'] },
      isNew: false,
    }).skills,
    ['review', 'ghost-skill'],
  )
  assert.deepEqual(
    buildProfileSavePayload({
      id: 'p',
      name: '改名',
      skills: [],
      source: { id: 'p', tags: [], skills: [] },
      isNew: false,
    }).skills,
    [],
  )
  assert.deepEqual(
    buildProfileSavePayload({
      id: 'p',
      name: '改名',
      skills: ['review', 'ghost-skill'],
      source: { id: 'p', tags: [], skills: ['review', 'ghost-skill'] },
      isNew: false,
    }).skills,
    ['review', 'ghost-skill'],
  )
})

test('summarizeSingleLine: 空白折叠为单行、边界与截断省略号', () => {
  assert.equal(summarizeSingleLine(undefined), '')
  assert.equal(summarizeSingleLine('   \n\t  '), '')
  assert.equal(summarizeSingleLine('审查当前改动。'), '审查当前改动。')
  assert.equal(summarizeSingleLine('第一行\n  第二行\t\t第三行'), '第一行 第二行 第三行')
  const exact = 'a'.repeat(120)
  assert.equal(summarizeSingleLine(exact), exact)
  assert.equal(summarizeSingleLine(`${exact}x`), `${'a'.repeat(119)}…`)
  const cut = summarizeSingleLine('😀'.repeat(130))
  assert.ok([...cut].every((ch) => ch === '😀' || ch === '…'))
  assert.equal([...cut].length, 120)
})

test('ProfileDetailDrawer: 技能白名单列表渲染名称行与描述摘要（无描述技能不渲染摘要行）', () => {
  const longDesc = `开头 ${'很'.repeat(200)} 结尾`
  const html = renderSkillsDrawerHtml(allowlistProfile, [
    { id: 'review', name: '代码审查', description: '审查当前改动。\n第二步核对一致性。', references: [] },
    { id: 'tally', name: '记账', references: [] },
    { id: 'long', name: '长描述', description: longDesc, references: [] },
  ])
  assert.match(html, /代码审查/)
  assert.match(html, /审查当前改动。 第二步核对一致性。/)
  assert.match(html, /记账/)
  assert.equal(html.split(/<span class="profile-skill-desc"/).length - 1, 2)
  const expected = summarizeSingleLine(longDesc)
  assert.ok(expected.endsWith('…'))
  assert.ok(html.includes(`>${expected}</span>`))
  assert.ok(html.includes(`title="${longDesc}"`))
})

test('ProfileDetailDrawer: 白名单模式候选技能超过阈值时渲染搜索框并保留全部复选框', () => {
  const html = renderSkillsDrawerHtml(allowlistProfile, searchSkills)
  assert.match(html, /aria-label="Search skills"/)
  assert.match(html, /placeholder="Search skills by name, ID or description…"/)
  assert.ok(html.includes('search-box'))
  assert.equal(countCheckboxes(html), 6)
  const searchIdx = html.indexOf('class="search-box"')
  const scrollIdx = html.indexOf('profile-skills-scroll')
  assert.ok(searchIdx > 0 && scrollIdx > searchIdx)
  assert.doesNotMatch(html, EMOJI_REGEX)
  assert.doesNotMatch(html, /No matching skills/)
})

test('ProfileDetailDrawer: 候选技能不超过阈值时不渲染搜索框（阈值边界 5 项）', () => {
  const html = renderSkillsDrawerHtml(allowlistProfile, searchSkills.slice(0, 5))
  assert.doesNotMatch(html, /aria-label="Search skills"/)
  assert.ok(!html.includes('search-box'))
  assert.equal(countCheckboxes(html), 5)
})

test('ProfileDetailDrawer: 全部可用技能模式不渲染搜索框', () => {
  const html = renderSkillsDrawerHtml({ id: 'helper', name: '助手', tags: [] }, searchSkills)
  assert.doesNotMatch(html, /aria-label="Search skills"/)
  assert.ok(!html.includes('profile-skills-scroll'))
  assert.equal(countCheckboxes(html), 0)
  assert.match(html, /This profile may use every available skill without restriction\./)
})

test('ProfileDetailDrawer: 技能搜索按名称 / ID / 描述过滤为匹配项，无匹配渲染空态，清除后恢复全量', async (t) => {
  const { host, searchInput } = await mountSkillsDrawer(t, searchSkills, () => {})
  assert.equal(listCheckboxes(host).length, 6)
  assert.ok(host.querySelector('.search-box-clear') === null)

  await actType(searchInput, 'beta 审查')
  assert.equal(listCheckboxes(host).length, 1)
  findCheckbox(host, 'beta')
  assert.ok(host.querySelector('.search-box-clear') !== null)

  await actType(searchInput, 'GAMMA')
  assert.equal(listCheckboxes(host).length, 1)
  findCheckbox(host, 'gamma')

  await actType(searchInput, 'migrations')
  assert.equal(listCheckboxes(host).length, 1)
  findCheckbox(host, 'gamma')

  await actType(searchInput, 'no-such-skill')
  assert.equal(listCheckboxes(host).length, 0)
  assert.match(host.querySelector('.profile-skills-scroll')?.textContent ?? '', /No matching skills/)
  assert.ok(!host.textContent?.includes('No skills loaded'))

  const clearBtn = host.querySelector<HTMLButtonElement>('.search-box-clear')!
  assert.equal(clearBtn.getAttribute('aria-label'), 'Clear search')
  await actClick(clearBtn, {})
  assert.equal(searchInput.value, '')
  assert.equal(listCheckboxes(host).length, 6)
  assert.ok(host.querySelector('.search-box-clear') === null)
})

test('ProfileDetailDrawer: 过滤态勾选的技能在清空搜索后仍保持选中', async (t) => {
  const { host, searchInput } = await mountSkillsDrawer(t, searchSkills, () => {})
  await actType(searchInput, 'delta')
  const delta = findCheckbox(host, 'delta')
  assert.equal(delta.getAttribute('aria-checked'), 'false')
  await actClick(delta, {})
  assert.equal(delta.getAttribute('aria-checked'), 'true')

  await actType(searchInput, 'zeta')
  assert.equal(listCheckboxes(host).length, 1)
  await actClick(host.querySelector<HTMLButtonElement>('.search-box-clear'), {})
  assert.equal(listCheckboxes(host).length, 6)
  assert.equal(findCheckbox(host, 'delta').getAttribute('aria-checked'), 'true')
  assert.equal(findCheckbox(host, 'zeta').getAttribute('aria-checked'), 'false')
  assert.equal(listCheckboxes(host).filter((c) => c.getAttribute('aria-checked') === 'true').length, 1)
})

test('ProfileDetailDrawer: 焦点在搜索框时 Esc 先清关键词再关抽屉；IME 中不关；焦点在别处直接关闭', async (t) => {
  let closeCalls = 0
  const { host, searchInput, content } = await mountSkillsDrawer(t, searchSkills, () => {
    closeCalls += 1
  })
  await act(async () => {
    searchInput.focus()
  })
  assert.ok(document.activeElement === searchInput)
  await actType(searchInput, 'alpha')
  assert.equal(listCheckboxes(host).length, 1)

  await actKey(searchInput, 'Escape', { isComposing: true })
  assert.equal(searchInput.value, 'alpha')
  assert.equal(closeCalls, 0)
  await actKey(searchInput, 'Escape', { keyCode: 229 })
  assert.equal(searchInput.value, 'alpha')
  assert.equal(closeCalls, 0)

  await actKey(searchInput, 'Escape')
  assert.equal(searchInput.value, '')
  assert.equal(closeCalls, 0)
  assert.equal(listCheckboxes(host).length, 6)

  await actKey(searchInput, 'Escape')
  assert.equal(closeCalls, 1)

  await actType(searchInput, 'beta')
  await act(async () => {
    content.focus()
  })
  assert.ok(document.activeElement === content)
  await actKey(content, 'Escape')
  assert.equal(closeCalls, 2)
  assert.equal(searchInput.value, 'beta')
})

test('ProfileDetailDrawer: 切回「全部可用技能」清空关键词，抽屉重开后关键词重置', async (t) => {
  const { host, searchInput, setOpen } = await mountSkillsDrawer(t, searchSkills, () => {})
  await actType(searchInput, 'alpha')
  assert.equal(listCheckboxes(host).length, 1)

  const skillSwitch = host.querySelector<HTMLButtonElement>('#profile-form-skills-switch')!
  await actClick(skillSwitch, {})
  assert.equal(skillSwitch.getAttribute('aria-checked'), 'true')
  assert.ok(host.querySelector('.profile-skills-scroll') === null)

  await actClick(skillSwitch, {})
  assert.equal(skillSwitch.getAttribute('aria-checked'), 'false')
  const reopenedInput = host.querySelector<HTMLInputElement>('.search-box input')!
  assert.equal(reopenedInput.value, '')
  assert.equal(listCheckboxes(host).length, 6)

  await actType(reopenedInput, 'zeta')
  assert.equal(listCheckboxes(host).length, 1)
  await setOpen(false)
  assert.ok(host.querySelector('.primary-drawer-content') === null)
  await setOpen(true)
  const afterReopen = host.querySelector<HTMLInputElement>('.search-box input')!
  assert.equal(afterReopen.value, '')
  assert.equal(listCheckboxes(host).length, 6)
})
