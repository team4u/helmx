import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { atomicWriteFileSync } from '@helmx/env-io'
import { RESOURCE_TICKS, type ResourceRef, type ResourceTick } from '@helmx/protocol'
import { useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import { createPlatform, type ResourceAccessPolicy } from '../src/index.js'
import { isHelmx } from './helpers/platform-fixtures.js'

const hub = { provider: 'core:hub', kind: 'hub', id: 'local' }
const project = { provider: 'builtin:projects', kind: 'project', id: 'a' }
const target = { provider: 'core:conversation', kind: 'conversation', id: '12' }
const agent = 'agent:42'
const denied = isHelmx('resource_forbidden', 403)
const corrupt = isHelmx('config_corrupt', 500)
type Grant = ResourceAccessPolicy['subjects'][number]['grants'][number]
const grant = (scope: ResourceRef, role: Grant['role']): Grant => ({ scope, role })
const subject = (id: string, grants: Grant[] = [], groups: string[] = []) => ({ id, grants, groups })

function usePolicyFixture(t: CleanupRegistrar) {
  const dataDir = useTempDir(t, 'helmx-access-')
  const dir = join(dataDir, 'resource-access')
  const file = join(dir, 'policy.json')
  const open = () => createPlatform({
    dataDir, externalSkillRoots: [], publish: () => {}, addRedaction: () => () => {},
    assertWritable: () => assert.fail('policy reads must not write'),
  }).resourceAccess
  const access = open()
  const save = (subjects: ResourceAccessPolicy['subjects'], groups: ResourceAccessPolicy['groups'] = []) => {
    atomicWriteFileSync(file, JSON.stringify({ version: 1, subjects, groups }))
  }
  return { access, open, save, dir, file }
}

test('a read batch fences policy changes, refreshes writes and releases its view after errors', t => {
  const { access, save } = usePolicyFixture(t)
  save([subject(agent, [grant(project, 'Admin')])])
  const check = () => access.assertAccess(agent, [target, project], 'read')
  assert.throws(() => access.withReadSnapshot(() => {
    check()
    save([subject(agent)])
    access.withReadSnapshot(check)
    assert.throws(() => access.assertAccess(agent, [target, project], 'write'), denied)
  }), denied)
  assert.throws(check, denied)
  assert.throws(() => access.withReadSnapshot(check), denied)
  save([subject(agent, [grant(project, 'Viewer')])])
  access.withReadSnapshot(check)
})

test('personal defaults cover only the exact host subjects and require a valid target and tick', t => {
  const { access } = usePolicyFixture(t)
  for (const id of ['user:owner', agent, 'agent:1', 'plugin:builtin:notes', 'plugin:my-plugin_1', 'service:host']) {
    for (const tick of RESOURCE_TICKS) access.assertAccess(id, [target], tick)
  }
  for (const id of [
    '', 'user:other', 'user:owner ', 'service:other', 'custom:service', 'group:ops', 'plugin:', 'plugin:bad id',
    'agent:', 'agent:01', 'agent:-1', 'agent:0', 'agent:1.2', 'agent:9007199254740992', 'agent:1:2',
  ]) assert.throws(() => access.assertAccess(id, [target], 'read'), denied, id)
  for (const chain of [[], [target, target], [hub, target]]) {
    assert.throws(() => access.assertAccess(agent, chain, 'read'), denied)
  }
  assert.throws(() => access.assertAccess(agent, [{ ...target, id: ' ' }], 'read'), isHelmx('invalid_resource', 400))
  assert.throws(() => access.assertAccess(agent, [target], 'unknown' as ResourceTick), denied)
})

test('preset ticks, explicit restriction of trusted subjects and implicit Hub grants survive restart', t => {
  const { save, open } = usePolicyFixture(t)
  const matrix: [string, Grant['role'], ResourceTick[]][] = [
    ['user:owner', 'None', []],
    [agent, 'Viewer', ['read']],
    ['plugin:builtin:notes', 'Participant', ['read', 'run', 'send']],
    ['service:host', 'Editor', ['read', 'write', 'run', 'send', 'control']],
    ['user:guest', 'Admin', [...RESOURCE_TICKS]],
  ]
  save(matrix.map(([id, role]) => subject(id, [grant(hub, role)])))
  const access = open()
  for (const [id, role, allowed] of matrix) {
    for (const tick of RESOURCE_TICKS) {
      const check = () => access.assertAccess(id, [target, project], tick)
      if (allowed.includes(tick)) check()
      else assert.throws(check, denied, `${role} ${tick}`)
    }
  }
  access.assertAccess('agent:43', [hub], 'manage')
  access.assertAccess('user:guest', [target, hub], 'manage')
})

test('nearest scope wins, own grants override group unions and all explicit denials veto', t => {
  const { access, save } = usePolicyFixture(t)
  const check = (tick: ResourceTick) => access.assertAccess(agent, [target, project], tick)
  const apply = (own: Grant[], ...second: Grant[]) => save([
    subject(agent, own, ['group:a', 'group:b']),
  ], [
    { id: 'group:a', grants: [grant(project, 'Viewer')] },
    { id: 'group:b', grants: second },
  ])
  apply([grant(hub, 'Admin')], grant(project, 'Editor'))
  check('write')
  assert.throws(() => check('manage'), denied)
  assert.throws(() => access.assertAccess('group:b', [project], 'read'), denied)
  apply([grant(project, 'Viewer')], grant(project, 'Admin'))
  check('read')
  assert.throws(() => check('write'), denied)
  apply([grant(project, 'Admin')], grant(target, 'Participant'))
  check('send')
  assert.throws(() => check('write'), denied)
  apply([grant(target, 'Admin')], grant(target, 'None'))
  assert.throws(() => check('read'), denied)
  apply([grant(target, 'Admin')], grant(project, 'None'))
  assert.throws(() => check('read'), denied)
  apply([grant(hub, 'None')], grant(target, 'Editor'))
  assert.throws(() => check('read'), denied)
})

test('a resource grant never opens a parent, project sibling, prefix, or a different opaque tuple', t => {
  const { access, save } = usePolicyFixture(t)
  const doc = { provider: 'a:b', kind: 'c', id: 'chapter/1:{"id":"a","id":"b"}' }
  save([subject(agent, [grant(doc, 'Editor')])])
  access.assertAccess(agent, [doc, project], 'write')
  for (const other of [
    project, hub, target, { ...doc, id: 'chapter/2' }, { ...doc, id: 'chapter' },
    { ...doc, provider: 'a', kind: 'b:c' }, { ...doc, provider: 'a' }, { ...doc, kind: 'b' },
  ]) assert.throws(() => access.assertAccess(agent, [other], 'read'), denied)
  assert.throws(() => access.assertAccess(agent, [target, project], 'read'), denied)
})

test('both entry points refresh without a watcher, including same-size edits and revoking the last group', t => {
  const { access, file, open, save } = usePolicyFixture(t)
  const check = () => access.assertAccess(agent, [target], 'write')
  const initial = access.revision
  check()
  save([subject(agent, [], ['group:a'])], [{ id: 'group:a', grants: [grant(target, 'Editor')] }])
  const first = access.revision
  assert.ok(first > initial)
  check()
  assert.equal(access.revision, first)
  // Keep the original inode occupied while replacing a policy twice between checks.
  renameSync(file, `${file}.old`)
  save([subject(agent)])
  save([subject(agent, [], ['group:a'])], [{ id: 'group:a', grants: [grant(target, 'Editor')] }])
  const replaced = access.revision
  assert.ok(replaced > first)
  const { mtime, atime } = statSync(file)
  writeFileSync(file, JSON.stringify({
    version: 1, subjects: [subject(agent, [], ['group:a'])], groups: [{ id: 'group:a', grants: [grant(target, 'Viewer')] }],
  }))
  utimesSync(file, atime, mtime)
  assert.throws(check, denied)
  assert.ok(access.revision > replaced)
  access.assertAccess(agent, [target], 'read')
  save([subject(agent)])
  for (const service of [access, open()]) assert.throws(() => service.assertAccess(agent, [target], 'read'), denied)
})

test('broken policy blocks cached and personal access, startup and revision reads until repaired', t => {
  const { access, dir, file, open, save } = usePolicyFixture(t)
  const guest = subject('user:guest', [grant(hub, 'Viewer')])
  const check = () => access.assertAccess(guest.id, [target], 'read')
  save([guest])
  check()
  const revision = access.revision
  const group = { id: 'group:a', grants: [] }
  const policy = { version: 1, subjects: [guest], groups: [group] }
  const invalid = [
    '{', Buffer.from([0xff]), Buffer.alloc(1024 * 1024 + 1),
    '{"version":1,"groups":[],"subjects":[{"id":"agent:42","groups":[],"grants":[]}],"subj\\u0065cts":[]}',
    ...[
      {}, { ...policy, version: 2 }, { ...policy, typo: true }, { ...policy, groups: [group, group] },
      { ...policy, subjects: [guest, guest] }, { ...policy, groups: [], subjects: [subject(agent, [], [group.id])] },
      ...[
        subject('group:a'), subject('agent:0'), subject('plugin:bad/id'), subject(agent, [], [group.id, group.id]),
        subject(agent, [grant(hub, 'None'), grant(hub, 'Admin')]), subject(agent, [grant({ ...target, id: ' x' }, 'Admin')]),
        { ...guest, grants: [{ scope: hub, role: 'Root' }] }, { ...guest, grants: [{ scope: { ...hub, extra: 1 }, role: 'None' }] },
      ].map(row => ({ ...policy, subjects: [row] })),
    ].map(input => JSON.stringify(input)),
  ]
  for (const value of invalid) {
    writeFileSync(file, value)
    assert.throws(check, corrupt)
    assert.throws(() => access.assertAccess(agent, [target], 'read'), corrupt)
    assert.throws(() => access.revision, corrupt)
    assert.throws(open, corrupt)
  }
  save([guest])
  check()
  assert.ok(access.revision > revision)
  rmSync(file)
  assert.throws(check, corrupt)
  assert.throws(open, corrupt)
  mkdirSync(file)
  assert.throws(check, corrupt)
  renameSync(dir, `${dir}.removed`)
  assert.throws(() => access.assertAccess(agent, [target], 'read'), corrupt)
})
