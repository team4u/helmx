import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import type { Profile, SkillSummary } from '@helmx/protocol'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'
import { summarizeSingleLine } from '../src/lib/format.js'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { actClick, actKey, actType, ensureHappyDom, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { jsonResponse } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

ensureHappyDom()
const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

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
  renderToStaticMarkup(e(HostStoreProviders, { value: makeTestStore({ profiles: [profile], models: [], skills }) }, e(ProfileDetailDrawer, { profile, isNew: false, open: true, inline: true, onClose: () => {} })))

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

async function mountSkillsDrawer(t: Pick<TestContext, 'onTestFinished'>, skills: SkillSummary[], onClose: () => void) {
  const detail: Profile = { ...allowlistProfile, name: '助手详情' }
  const restoreFetch = stubFetch(async (input) => (String(input) === '/api/profiles/helper' ? jsonResponse(detail) : jsonResponse({}, 404)))
  const store = makeTestStore({ profiles: [allowlistProfile], models: [], skills })
  const tree = (open: boolean) => e(HostStoreProviders, { value: store }, e(ProfileDetailDrawer, { profile: allowlistProfile, isNew: false, open, inline: true, onClose }))
  const mounted = await mountDomRoot(tree(true))
  t.onTestFinished(() => { mounted.unmount(); restoreFetch() })
  await waitForCondition(() => mounted.host.querySelector('.primary-drawer-title')?.textContent === detail.name)
  const searchInput = mounted.host.querySelector<HTMLInputElement>('.search-box input')!
  const content = mounted.host.querySelector<HTMLElement>('.primary-drawer-content')!
  assert.ok(searchInput !== null && content !== null)
  return { host: mounted.host, searchInput, content, setOpen: (open: boolean) => mounted.rerender(tree(open)) }
}

test('buildProfileSavePayload tri-state & summarizeSingleLine', () => {
  assert.equal('skills' in buildProfileSavePayload({ id: 'p', skills: undefined, source: { id: 'p', tags: [] }, isNew: false }), false)
  assert.deepEqual(buildProfileSavePayload({ id: 'p', skills: [], source: { id: 'p', tags: [], skills: [] }, isNew: false }).skills, [])
  assert.deepEqual(buildProfileSavePayload({ id: 'p', skills: ['review', 'ghost-skill'], source: { id: 'p', tags: [], skills: ['review', 'ghost-skill'] }, isNew: false }).skills, ['review', 'ghost-skill'])
  assert.deepEqual(buildProfileSavePayload({ id: 'p', name: '改名', skills: [], source: { id: 'p', tags: [], skills: [] }, isNew: false }).skills, [])
  assert.deepEqual(buildProfileSavePayload({ id: 'p', name: '改名', skills: ['review', 'ghost-skill'], source: { id: 'p', tags: [], skills: ['review', 'ghost-skill'] }, isNew: false }).skills, ['review', 'ghost-skill'])

  const exact = 'a'.repeat(120)
  for (const [inp, out] of [[undefined, ''], ['   \n\t  ', ''], ['审查当前改动。', '审查当前改动。'], ['第一行\n  第二行\t\t第三行', '第一行 第二行 第三行'], [exact, exact], [`${exact}x`, `${'a'.repeat(119)}…`]] as const) {
    assert.equal(summarizeSingleLine(inp), out)
  }
  const cut = summarizeSingleLine('😀'.repeat(130))
  assert.ok([...cut].every((ch) => ch === '😀' || ch === '…') && [...cut].length === 120)
})

test('ProfileDetailDrawer SSR: description summaries, threshold-gated search box (6 vs 5), and all-skills mode', () => {
  const longDesc = `开头 ${'很'.repeat(200)} 结尾`
  const descHtml = renderSkillsDrawerHtml(allowlistProfile, [
    { id: 'review', name: '代码审查', description: '审查当前改动。\n第二步核对一致性。', references: [] },
    { id: 'tally', name: '记账', references: [] },
    { id: 'long', name: '长描述', description: longDesc, references: [] },
  ])
  assert.ok(descHtml.includes('代码审查') && descHtml.includes('审查当前改动。 第二步核对一致性。') && descHtml.includes('记账'))
  assert.equal(descHtml.split(/<span class="profile-skill-desc"/).length - 1, 2)
  const expected = summarizeSingleLine(longDesc)
  assert.ok(expected.endsWith('…') && descHtml.includes(`>${expected}</span>`) && descHtml.includes(`title="${longDesc}"`))

  const overHtml = renderSkillsDrawerHtml(allowlistProfile, searchSkills)
  assert.ok(overHtml.includes('aria-label="Search skills"') && overHtml.includes('placeholder="Search skills by name, ID or description…"') && overHtml.includes('search-box'))
  assert.equal(countCheckboxes(overHtml), 6)
  assert.ok(overHtml.indexOf('class="search-box"') > 0 && overHtml.indexOf('profile-skills-scroll') > overHtml.indexOf('class="search-box"'))
  assert.doesNotMatch(overHtml, EMOJI_RE)
  assert.doesNotMatch(overHtml, /No matching skills/)

  const atLimitHtml = renderSkillsDrawerHtml(allowlistProfile, searchSkills.slice(0, 5))
  assert.ok(!atLimitHtml.includes('aria-label="Search skills"') && !atLimitHtml.includes('search-box') && countCheckboxes(atLimitHtml) === 5)

  const allModeHtml = renderSkillsDrawerHtml({ id: 'helper', name: '助手', tags: [] }, searchSkills)
  assert.ok(!allModeHtml.includes('aria-label="Search skills"') && !allModeHtml.includes('profile-skills-scroll') && countCheckboxes(allModeHtml) === 0)
  assert.match(allModeHtml, /This profile may use every available skill without restriction\./)
})

test('ProfileDetailDrawer DOM: search filtering, selection preservation, layered Escape, and query reset', async (t) => {
  let closeCalls = 0
  const { host, searchInput, content, setOpen } = await mountSkillsDrawer(t, searchSkills, () => { closeCalls += 1 })
  assert.ok(listCheckboxes(host).length === 6 && host.querySelector('.search-box-clear') === null)

  for (const [query, expectedId] of [['beta 审查', 'beta'], ['GAMMA', 'gamma'], ['migrations', 'gamma']] as const) {
    await actType(searchInput, query)
    assert.equal(listCheckboxes(host).length, 1)
    findCheckbox(host, expectedId)
  }
  assert.ok(host.querySelector('.search-box-clear') !== null)

  await actType(searchInput, 'no-such-skill')
  assert.equal(listCheckboxes(host).length, 0)
  assert.ok(host.querySelector('.profile-skills-scroll')?.textContent?.includes('No matching skills') && !host.textContent?.includes('No skills loaded'))

  const clearBtn = host.querySelector<HTMLButtonElement>('.search-box-clear')!
  assert.equal(clearBtn.getAttribute('aria-label'), 'Clear search')
  await actClick(clearBtn, {})
  assert.ok(searchInput.value === '' && listCheckboxes(host).length === 6 && host.querySelector('.search-box-clear') === null)

  // Focus-scoped layered Escape: IME guard -> clear -> close; unfocused closes immediately
  await act(async () => { searchInput.focus() })
  assert.ok(document.activeElement === searchInput)
  await actType(searchInput, 'alpha')
  await actKey(searchInput, 'Escape', { isComposing: true })
  await actKey(searchInput, 'Escape', { keyCode: 229 })
  assert.deepEqual([searchInput.value, closeCalls], ['alpha', 0])

  await actKey(searchInput, 'Escape')
  assert.deepEqual([searchInput.value, closeCalls, listCheckboxes(host).length], ['', 0, 6])
  await actKey(searchInput, 'Escape')
  assert.equal(closeCalls, 1)

  await actType(searchInput, 'beta')
  await act(async () => { content.focus() })
  assert.ok(document.activeElement === content)
  await actKey(content, 'Escape')
  assert.deepEqual([closeCalls, searchInput.value], [2, 'beta'])

  // Selection preserved after filtering & clearing
  await actType(searchInput, 'delta')
  const delta = findCheckbox(host, 'delta')
  assert.equal(delta.getAttribute('aria-checked'), 'false')
  await actClick(delta, {})
  assert.equal(delta.getAttribute('aria-checked'), 'true')
  await actType(searchInput, 'zeta')
  assert.equal(listCheckboxes(host).length, 1)
  await actClick(host.querySelector<HTMLButtonElement>('.search-box-clear'), {})
  assert.deepEqual([listCheckboxes(host).length, findCheckbox(host, 'delta').getAttribute('aria-checked'), findCheckbox(host, 'zeta').getAttribute('aria-checked'), listCheckboxes(host).filter((c) => c.getAttribute('aria-checked') === 'true').length], [6, 'true', 'false', 1])

  // Switching to all-skills & reopening drawer resets search query
  const skillSwitch = host.querySelector<HTMLButtonElement>('#profile-form-skills-switch')!
  await actClick(skillSwitch, {})
  assert.ok(skillSwitch.getAttribute('aria-checked') === 'true' && host.querySelector('.profile-skills-scroll') === null)
  await actClick(skillSwitch, {})
  const reopenedInput = host.querySelector<HTMLInputElement>('.search-box input')!
  assert.deepEqual([skillSwitch.getAttribute('aria-checked'), reopenedInput.value, listCheckboxes(host).length], ['false', '', 6])

  await actType(reopenedInput, 'zeta')
  assert.equal(listCheckboxes(host).length, 1)
  await setOpen(false)
  assert.ok(host.querySelector('.primary-drawer-content') === null)
  await setOpen(true)
  assert.deepEqual([host.querySelector<HTMLInputElement>('.search-box input')!.value, listCheckboxes(host).length], ['', 6])
})
