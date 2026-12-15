/**
 * Skill filtering regression for the conversation slash menu (Composer '/' completion).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginSummary, Profile, SkillSummary } from '@helmx/protocol'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { flushAct, flushMacrotask, resetHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { slashMenuSkills, slashMenuSkillsWithScope } from '../src/conversation/slash-menu-skills.js'
import { Composer } from '../src/conversation/Composer.js'
import { findVisibleComposerEditor, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

afterEach(() => resetHappyDom())

const conv = (id: number, profileId: string, extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({ id, title: `会话 ${id}`, profileId, cwd: '/tmp', model: 'p/m', ...extra })
const skill = (id: string, managedByPlugin?: string): SkillSummary => ({ id, name: `技能 ${id}`, references: [], ...(managedByPlugin ? { managedByPlugin } : {}) })
const CATALOG: SkillSummary[] = [skill('review'), skill('tally'), skill('herdr-tool', 'builtin:herdr')]

test('slashMenuSkills & slashMenuSkillsWithScope: whitelist, missing profile, disabled plugin, and node-skill merge', () => {
  const allOn = new Set(['builtin:mentions', 'builtin:herdr'])
  const herdrOff = new Set(['builtin:mentions'])
  assert.deepEqual(slashMenuSkills({ id: 'p', skills: undefined }, CATALOG, allOn).map((s) => s.id), ['review', 'tally', 'herdr-tool'])
  assert.deepEqual(slashMenuSkills({ id: 'p', skills: [] }, CATALOG, allOn), [])
  assert.deepEqual(slashMenuSkills({ id: 'p', skills: ['review'] }, CATALOG, allOn).map((s) => s.id), ['review'])
  assert.deepEqual(slashMenuSkills(undefined, CATALOG, herdrOff), [])
  assert.deepEqual(slashMenuSkills({ id: 'p', skills: undefined }, CATALOG, herdrOff).map((s) => s.id), ['review', 'tally'])
  assert.deepEqual(slashMenuSkills({ id: 'p', skills: ['herdr-tool', 'review'] }, CATALOG, herdrOff).map((s) => s.id), ['review'])
  assert.deepEqual(slashMenuSkills({ id: 'b', skills: ['tally'] }, CATALOG, herdrOff).map((s) => s.id), ['tally'])

  const hub: SkillSummary[] = [{ id: 'review', name: '审查', references: [] }, { id: 'deploy', name: '部署', references: [], managedByPlugin: 'builtin:mentions' }]
  const scoped: SkillSummary[] = [
    { id: 'node-runbook', name: '节点规程', references: [], source: 'node' },
    { id: 'review', name: '节点同名审查', references: [], source: 'node' },
    { id: 'deploy', name: '部署', references: [], managedByPlugin: 'builtin:mentions' },
  ]
  const p: Profile = { id: 'p', skills: undefined }
  assert.deepEqual(slashMenuSkillsWithScope(p, hub, herdrOff, scoped).map((s) => s.id), ['review', 'deploy', 'node-runbook'])
  assert.deepEqual(slashMenuSkillsWithScope({ id: 'p', skills: ['review'] }, hub, herdrOff, scoped).map((s) => s.id), ['review'])
  assert.deepEqual(slashMenuSkillsWithScope(p, hub, herdrOff, null).map((s) => s.id), ['review', 'deploy'])
  assert.deepEqual(slashMenuSkillsWithScope(p, hub, herdrOff, undefined).map((s) => s.id), ['review', 'deploy'])
  assert.deepEqual(slashMenuSkillsWithScope(undefined, hub, herdrOff, scoped), [])
})

async function withComposerPopover(
  conversation: ConversationSummary,
  opts: { profiles: Profile[]; skills?: SkillSummary[]; plugins?: PluginSummary[] },
  fn: (typeSlash: (text: string) => Promise<HTMLElement | null>) => Promise<void>,
) {
  const store = makeTestStore({
    conversations: [conversation],
    plugins: opts.plugins ?? [makePlugin({ id: 'builtin:mentions', name: 'mentions', enabled: true }), makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: true })],
    profiles: opts.profiles,
    skills: opts.skills ?? CATALOG,
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  await withStoreRoot(store, React.createElement(Composer, { conversation, prefill: null }), async ({ host }) => {
    await waitForComposerEditor(host)
    await fn(async (text) => {
      await act(async () => setComposerText(findVisibleComposerEditor(host)!, text))
      await flushAct()
      return host.querySelector<HTMLElement>('.composer-popover')
    })
  })
}

test('interaction: profile.skills unset / empty / whitelist+disabled plugin / missing profile', async () => {
  const cases: Array<[ConversationSummary, Profile[], PluginSummary[] | undefined, RegExp[], RegExp[]]> = [
    [conv(1, 'coder'), [{ id: 'coder', tags: [] }], undefined, [/\/new/, /\/compact/, /\/skill:review/, /\/skill:tally/, /\/skill:herdr-tool/], []],
    [conv(2, 'coder'), [{ id: 'coder', tags: [], skills: [] }], undefined, [/\/new/], [/skill:/]],
    [
      conv(3, 'coder'),
      [{ id: 'coder', tags: [], skills: ['tally', 'herdr-tool'] }],
      [makePlugin({ id: 'builtin:mentions', name: 'mentions', enabled: true }), makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: false })],
      [/\/skill:tally/],
      [/\/skill:review/, /\/skill:herdr-tool/],
    ],
    [conv(4, 'ghost'), [{ id: 'coder', tags: [] }], undefined, [/\/new/], [/skill:/]],
  ]
  for (const [c, profiles, plugins, mustMatch, mustNot] of cases) {
    await withComposerPopover(c, { profiles, plugins }, async (typeSlash) => {
      const text = (await typeSlash('/'))?.textContent ?? ''
      for (const re of mustMatch) assert.match(text, re)
      for (const re of mustNot) assert.doesNotMatch(text, re)
    })
  }
})

test('interaction: remote node conversation merges node skills into Composer / popover without dropping Hub skills', async () => {
  const queries: Array<{ nodeId: string; cwd?: string }> = []
  await withFetchJson(
    {
      'GET /api/skills/scoped/catalog': ({ url }: { url: string }) => {
        const sp = new URL(url, 'http://localhost').searchParams
        queries.push({ nodeId: sp.get('nodeId') ?? '', ...(sp.has('cwd') ? { cwd: sp.get('cwd')! } : {}) })
        return { nodeId: 'code2', skills: [...CATALOG, { id: 'remote-node-skill', name: '节点技能', references: [], source: 'node' }], shadowedNodeSkillIds: [] }
      },
    },
    () =>
      withComposerPopover(conv(5, 'coder', { nodeId: 'code2', cwd: '' }), { profiles: [{ id: 'coder', tags: [] }] }, async (typeSlash) => {
        await flushMacrotask(20)
        const text = (await typeSlash('/'))?.textContent ?? ''
        assert.match(text, /\/skill:review/)
        assert.match(text, /\/skill:remote-node-skill/)
        assert.deepEqual(queries, [{ nodeId: 'code2' }])
      }),
    { fallback: jsonOk({}, 404) },
  )
})
