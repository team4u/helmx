/**
 * Skill filtering regression for the conversation slash menu (Composer '/' completion):
 * - pure model slashMenuSkills & slashMenuSkillsWithScope: profile.skills whitelist + plugin enablement + node merge;
 * - real mounted Composer: typing '/' opens the slash popover with skills filtered by the conversation's Profile.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginSummary, Profile, SkillSummary } from '@helmx/protocol'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { flushAct, flushMacrotask, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { slashMenuSkills, slashMenuSkillsWithScope } from '../src/conversation/slash-menu-skills.js'
import { Composer } from '../src/conversation/Composer.js'
import {
  findVisibleComposerEditor,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

afterEach(() => resetHappyDom())

const conv = (id: number, profileId: string, extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({ id, title: `会话 ${id}`, profileId, cwd: '/tmp', model: 'p/m', ...extra })

const skill = (id: string, managedByPlugin?: string): SkillSummary => ({
  id, name: `技能 ${id}`, references: [], ...(managedByPlugin ? { managedByPlugin } : {}),
})

const CATALOG: SkillSummary[] = [
  skill('review'),
  skill('tally'),
  skill('herdr-tool', 'builtin:herdr'),
]

test('slashMenuSkills: undefined -> all visible skills; [] -> all hidden; whitelist filters exactly', () => {
  const enabled = new Set(['builtin:mentions', 'builtin:herdr'])
  assert.deepEqual(
    slashMenuSkills({ id: 'p', skills: undefined }, CATALOG, enabled).map((s) => s.id),
    ['review', 'tally', 'herdr-tool'],
  )
  assert.deepEqual(slashMenuSkills({ id: 'p', skills: [] }, CATALOG, enabled), [])
  assert.deepEqual(
    slashMenuSkills({ id: 'p', skills: ['review'] }, CATALOG, enabled).map((s) => s.id),
    ['review'],
  )
})

test('slashMenuSkills: a missing Profile shows no skills yet (never accidentally exposing all)', () => {
  assert.deepEqual(slashMenuSkills(undefined, CATALOG, new Set(['builtin:mentions'])), [])
})

test('slashMenuSkills: skills of a disabled plugin are always unavailable (even on a whitelist hit)', () => {
  const disabled = new Set(['builtin:mentions'])
  assert.deepEqual(
    slashMenuSkills({ id: 'p', skills: undefined }, CATALOG, disabled).map((s) => s.id),
    ['review', 'tally'],
  )
  assert.deepEqual(
    slashMenuSkills({ id: 'p', skills: ['herdr-tool', 'review'] }, CATALOG, disabled).map((s) => s.id),
    ['review'],
  )
})

test('slashMenuSkillsWithScope: 节点来源技能补入，Hub 同名胜出，白名单与启用态同样生效', () => {
  const enabled = new Set(['builtin:mentions'])
  const profile: Profile = { id: 'p', skills: undefined }
  const hubSkills: SkillSummary[] = [
    { id: 'review', name: '审查', references: [] },
    { id: 'deploy', name: '部署', references: [], managedByPlugin: 'builtin:mentions' },
  ]
  const scoped: SkillSummary[] = [
    { id: 'node-runbook', name: '节点规程', references: [], source: 'node' },
    { id: 'review', name: '节点同名审查', references: [], source: 'node' },
    { id: 'deploy', name: '部署', references: [], managedByPlugin: 'builtin:mentions' },
  ]
  assert.deepEqual(
    slashMenuSkillsWithScope(profile, hubSkills, enabled, scoped).map((s) => s.id),
    ['review', 'deploy', 'node-runbook'],
  )
  assert.deepEqual(
    slashMenuSkillsWithScope({ id: 'p', skills: ['review'] }, hubSkills, enabled, scoped).map((s) => s.id),
    ['review'],
  )
  assert.deepEqual(slashMenuSkillsWithScope(profile, hubSkills, enabled, null).map((s) => s.id), ['review', 'deploy'])
  assert.deepEqual(
    slashMenuSkillsWithScope(profile, hubSkills, enabled, undefined).map((s) => s.id),
    ['review', 'deploy'],
  )
  assert.deepEqual(slashMenuSkillsWithScope(undefined, hubSkills, enabled, scoped), [])
})

interface MountOptions {
  profiles: Profile[]
  skills?: SkillSummary[]
  plugins?: PluginSummary[]
}

async function withComposerPopover(
  conversation: ConversationSummary,
  opts: MountOptions,
  fn: (typeSlash: (text: string) => Promise<HTMLElement | null>) => Promise<void>,
): Promise<void> {
  const store = makeTestStore({
    conversations: [conversation],
    plugins: opts.plugins ?? [
      makePlugin({ id: 'builtin:mentions', name: 'mentions', enabled: true }),
      makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: true }),
    ],
    profiles: opts.profiles,
    skills: opts.skills ?? CATALOG,
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  const mounted = await mountDomRoot(
    React.createElement(
      HostStoreProviders,
      { value: store },
      React.createElement(Composer, { conversation, prefill: null }),
    ),
  )
  try {
    await waitForComposerEditor(mounted.host)
    const typeSlash = async (text: string): Promise<HTMLElement | null> => {
      const ta = findVisibleComposerEditor(mounted.host)!
      await act(async () => setComposerText(ta, text))
      await flushAct()
      return mounted.host.querySelector<HTMLElement>('.composer-popover')
    }
    await fn(typeSlash)
  } finally {
    await mounted.unmount()
  }
}

test('interaction: profile.skills unset -> all visible skills enter the slash popover; builtin commands unaffected', async () => {
  await withComposerPopover(conv(1, 'coder'), { profiles: [{ id: 'coder', tags: [] }] }, async (typeSlash) => {
    const popover = await typeSlash('/')
    assert.ok(popover, "'/' opens the slash popover")
    const text = popover.textContent ?? ''
    assert.match(text, /\/new/)
    assert.match(text, /\/compact/)
    assert.match(text, /\/skill:review/)
    assert.match(text, /\/skill:tally/)
    assert.match(text, /\/skill:herdr-tool/)
  })
})

test('interaction: profile.skills=[] -> no skills at all, only builtin commands', async () => {
  await withComposerPopover(conv(2, 'coder'), { profiles: [{
    id: 'coder',
    tags: [],
    skills: [],
  }] }, async (typeSlash) => {
    const popover = await typeSlash('/')
    assert.ok(popover)
    assert.match(popover.textContent ?? '', /\/new/)
    assert.doesNotMatch(popover.textContent ?? '', /skill:/)
  })
})

test('interaction: whitelisted profile -> only whitelisted skills; disabled-plugin managed skills never appear', async () => {
  const plugins = [
    makePlugin({ id: 'builtin:mentions', name: 'mentions', enabled: true }),
    makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: false }),
  ]
  await withComposerPopover(
    conv(3, 'coder'),
    { profiles: [{ id: 'coder', tags: [], skills: ['tally', 'herdr-tool'] }], plugins },
    async (typeSlash) => {
      const popover = await typeSlash('/')
      assert.ok(popover)
      const text = popover.textContent ?? ''
      assert.doesNotMatch(text, /\/skill:review/)
      assert.match(text, /\/skill:tally/)
      assert.doesNotMatch(text, /\/skill:herdr-tool/)
    },
  )
})

test('interaction: current Profile missing -> no skills shown yet (better absent than overexposed)', async () => {
  await withComposerPopover(conv(4, 'ghost'), { profiles: [{ id: 'coder', tags: [] }] }, async (typeSlash) => {
    const popover = await typeSlash('/')
    assert.ok(popover)
    assert.match(popover.textContent ?? '', /\/new/)
    assert.doesNotMatch(popover.textContent ?? '', /skill:/)
  })
})

test('interaction: switching Profile (simulating a store refresh) updates dependencies dynamically', () => {
  const enabled = new Set(['builtin:mentions'])
  assert.deepEqual(
    slashMenuSkills({ id: 'a', skills: undefined }, CATALOG, enabled).map((s) => s.id),
    ['review', 'tally'],
  )
  assert.deepEqual(slashMenuSkills({ id: 'b', skills: ['tally'] }, CATALOG, enabled).map((s) => s.id), ['tally'])
})

test('interaction: remote node conversation merges node skills into Composer / popover without dropping Hub skills', async () => {
  const catalogQueries: Array<{ nodeId: string; cwd?: string }> = []
  await withFetchJson(
    {
      'GET /api/skills/scoped/catalog': ({ url }: { url: string }) => {
        const parsed = new URL(url, 'http://localhost')
        catalogQueries.push({
          nodeId: parsed.searchParams.get('nodeId') ?? '',
          ...(parsed.searchParams.has('cwd') ? { cwd: parsed.searchParams.get('cwd')! } : {}),
        })
        return {
          nodeId: 'code2',
          skills: [...CATALOG, { id: 'remote-node-skill', name: '节点技能', references: [], source: 'node' }],
          shadowedNodeSkillIds: [],
        }
      },
    },
    () =>
      withComposerPopover(
        conv(5, 'coder', { nodeId: 'code2', cwd: '' }),
        { profiles: [{ id: 'coder', tags: [] }] },
        async (typeSlash) => {
          await flushMacrotask(20)
          const popover = await typeSlash('/')
          assert.ok(popover)
          const text = popover.textContent ?? ''
          assert.match(text, /\/skill:review/)
          assert.match(text, /\/skill:remote-node-skill/)
          assert.deepEqual(catalogQueries, [{ nodeId: 'code2' }])
        },
      ),
    { fallback: jsonOk({}, 404) },
  )
})
