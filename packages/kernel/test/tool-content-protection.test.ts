import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { ExecutionError, type ExecutionEnv } from '@earendil-works/pi-durable/env'
import { fileRevision } from '@helmx/env-io'
import { createLocalExecutionEnv, type ScopedExecutionEnv } from '@helmx/envfabric'
import type { ContentProtection, ContentUse } from '@helmx/protocol'
import { createProxyMock, deferred } from '@helmx/test-kit'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { createBashTool, createEditTool, createReadArtifactTool, createReadTool, createRegisterArtifactTool, createWriteTool, runGate, runShell } from '../src/runtime/tools.js'
import { MAX_ARTIFACT_BYTES } from '../src/services/artifacts.js'
import { SecretStash } from '../src/services/secret-stash.js'
import { makeMockToolApi, makeTestToolDeps } from './helpers/tool-fixture.js'

const REFERENCE = '{{HX_FIELD_fixture-1}}'
const SECOND_REFERENCE = '{{HX_FIELD_fixture-2}}'
const ORPHAN = '{{HX_FIELD_prior-session}}'
const FIELD_HEAD = 'fixture-field-first-half'
const FIELD_TAIL = 'fixture-field-second-half'
const FIELD = `${FIELD_HEAD}\n${FIELD_TAIL}`
const MANAGED_HEAD = 'fixture-managed-first-half'
const MANAGED_TAIL = 'fixture-managed-second-half'
const MANAGED = `${MANAGED_HEAD}\n${MANAGED_TAIL}`
const textOf = (result: { output?: unknown }) => (result.output as [{ text: string }] | undefined)?.[0]?.text ?? ''

function assertPrivate(result: unknown, ...privateText: string[]) {
  const text = JSON.stringify(result) ?? ''
  for (const value of privateText) assert.ok(!text.includes(value), 'private fixture text escaped the tool boundary')
}

function makeProtection(values: ReadonlyMap<string, string> = new Map([[REFERENCE, FIELD]])) {
  const calls: Array<{ use: ContentUse; references: readonly string[] }> = []
  const captures: Array<{ conversationId: number | undefined; text: string }> = []
  const protection: ContentProtection = {
    capture(conversationId, text) {
      captures.push({ conversationId, text })
      for (const [reference, value] of values) text = text.replaceAll(value, reference)
      return text
    },
    request: () => ({ project: (text) => text, finish() {} }),
    async authorize(use, references) {
      calls.push({ use, references: [...references] })
      return { values: new Map(references.flatMap((reference) => values.has(reference) ? [[reference, values.get(reference)!]] : [])), assertCurrent() {} }
    },
  }
  return { protection, calls, captures }
}

let root: string
beforeAll(async () => { root = await realpath(await mkdtemp(resolve('.tool-protection-test-'))) })
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

async function setup(name: string, stash?: SecretStash) {
  const cwd = join(root, name)
  const deps = await makeTestToolDeps(cwd, { stash })
  const api = makeMockToolApi(cwd, 29)
  return { cwd, deps, api }
}

const withEnv = (cwd: string, env: Pick<ExecutionEnv, 'cwd' | 'exec'> & Partial<Pick<ExecutionEnv, 'canonicalPath'>>, output?: (text: string) => void) => ({
  ...(makeMockToolApi(cwd, 29) as Record<string, unknown>), env, ...(output ? { output } : {}),
}) as never

describe('protected file tool boundaries', () => {
  it('captures complete text before both read modes page, keeps raw revisions, and edits unrelated rows without authorizing', async () => {
    const stash = new SecretStash()
    stash.addRedaction(MANAGED)
    const { cwd, deps, api } = await setup('editable', stash)
    const literalField = `${FIELD_HEAD}\r\n${FIELD_TAIL}`
    const { protection, calls, captures } = makeProtection(new Map([[REFERENCE, literalField]]))
    deps.contentProtection = () => protection
    const path = join(cwd, 'mixed.txt')
    const text = `\uFEFFbefore\r\nfield=${FIELD_HEAD}\r\n${FIELD_TAIL}\nmanaged=${MANAGED_HEAD}\r\n${MANAGED_TAIL}\noption=old\r\nlast`
    await writeFile(path, text)
    const read = createReadTool(deps)
    const edit = createEditTool(deps)
    const standard = await read.execute({ path, offset: 2, limit: 1 }, api, BACKGROUND_CONTEXT)
    assert.equal(textOf(standard), `field=${REFERENCE}`)
    const numbered = await read.execute({ path, editable: true, offset: 2 }, api, BACKGROUND_CONTEXT)
    const revision = (numbered.structuredOutput as { revision: string }).revision
    assert.equal(revision, fileRevision('local', path, text))
    assert.match(textOf(numbered), /6 \| option=old/)
    assertPrivate([standard, numbered, captures], MANAGED_HEAD, MANAGED_TAIL)
    assertPrivate([standard, numbered], FIELD_HEAD, FIELD_TAIL)
    assert.ok(captures.some((call) => call.conversationId === 29 && call.text.includes(literalField) && call.text.includes('option=old')))

    const split = await edit.execute({ path, revision, after: 2, text: 'would split protected value' }, api, BACKGROUND_CONTEXT)
    assert.match(textOf(split), /protected_range/)
    const missing = await edit.execute({ path, oldText: 'field=misspelled', newText: 'x' }, api, BACKGROUND_CONTEXT)
    assert.equal(missing.isError, true)
    const embedded = await edit.execute({ path, oldText: 'ixtur', newText: 'changed', replaceAll: true }, api, BACKGROUND_CONTEXT)
    assert.match(textOf(embedded), /embedded_match:.*identifier "\[REDACTED\]"/)
    assertPrivate([split, missing, embedded], FIELD_HEAD, FIELD_TAIL, MANAGED_HEAD, MANAGED_TAIL)
    const result = await edit.execute({ path, revision, start: 6, end: 6, newText: 'option=new', artifact: true }, api, BACKGROUND_CONTEXT)
    assert.equal(result.isError, undefined)
    const expected = text.replace('option=old', 'option=new')
    assert.ok(await readFile(path, 'utf8') === expected)
    const { artifactId } = result.structuredOutput as { artifactId: string }
    assertPrivate([result, await deps.artifacts.readContent(artifactId)], FIELD_HEAD, FIELD_TAIL, MANAGED_HEAD, MANAGED_TAIL)
    assert.equal((result.structuredOutput as { revision: string }).revision, fileRevision('local', path, expected))
    const stale = await edit.execute({ path, revision, start: 4, end: 4, newText: 'unsafe' }, api, BACKGROUND_CONTEXT)
    assert.match(textOf(stale), /revision_conflict/)
    assertPrivate(stale, FIELD_HEAD, FIELD_TAIL, MANAGED_HEAD, MANAGED_TAIL)
    assert.deepEqual(calls, [])
  })

  it('authorizes inserted references for the canonical target and keeps arguments, diffs and artifacts private', async () => {
    const { cwd, deps, api } = await setup('authorized-file')
    const { protection, calls } = makeProtection(new Map([[REFERENCE, FIELD], [SECOND_REFERENCE, 'fixture-literal-$&']]))
    deps.contentProtection = () => protection
    const ctx = withAbortSignal(new AbortController().signal, BACKGROUND_CONTEXT)
    const write = createWriteTool(deps)
    const edit = createEditTool(deps)
    const path = join(cwd, 'new', 'settings.txt')
    const writeArgs = Object.freeze({ path: 'new/settings.txt', content: `field=${REFERENCE}\nslot=old\n`, artifact: true })
    const written = await write.execute(writeArgs, api, ctx)
    assert.equal(written.isError, undefined, textOf(written))
    assert.ok(await readFile(path, 'utf8') === `field=${FIELD}\nslot=old\n`)
    assert.deepEqual(calls.shift(), { use: { conversationId: 29, nodeId: 'local', signal: ctx.abortSignal, target: { kind: 'file', path } }, references: [REFERENCE] })
    const slotArgs = Object.freeze({ path, oldText: 'slot=old', newText: `slot=${SECOND_REFERENCE}`, artifact: true })
    const previous = `field=${FIELD}\nexisting=${ORPHAN}\nslot=old\n`
    await writeFile(path, previous)
    const updated = await edit.execute(slotArgs, api, ctx)
    assert.equal(updated.isError, undefined, textOf(updated))
    assert.ok(await readFile(path, 'utf8') === previous.replace('slot=old', () => 'slot=fixture-literal-$&'))
    assert.deepEqual(calls.shift(), { use: { conversationId: 29, nodeId: 'local', signal: ctx.abortSignal, target: { kind: 'file', path } }, references: [SECOND_REFERENCE] })
    for (const result of [written, updated]) {
      const { artifactId } = result.structuredOutput as { artifactId: string }
      assertPrivate([result, await deps.artifacts.readContent(artifactId)], FIELD_HEAD, FIELD_TAIL, 'fixture-literal-$&')
    }
    assertPrivate([writeArgs, slotArgs], FIELD_HEAD, FIELD_TAIL, 'fixture-literal-$&')
    const denied = await write.execute({ path, content: ORPHAN }, api, ctx)
    assert.match(textOf(denied), /content_reference_unavailable/)
    deps.contentProtection = () => undefined
    const inactive = await write.execute({ path, content: REFERENCE }, api, ctx)
    assert.match(textOf(inactive), /content_reference_unavailable/)
    assert.ok(await readFile(path, 'utf8') === previous.replace('slot=old', () => 'slot=fixture-literal-$&'))
  })

  it('rejects restored managed values, confinement violations and approvals completed after capability or target changes', async (t) => {
    const stash = new SecretStash()
    stash.addRedaction(MANAGED)
    const { cwd, deps, api } = await setup('permissions', stash)
    const { protection, calls } = makeProtection(new Map([[REFERENCE, FIELD], [SECOND_REFERENCE, MANAGED]]))
    let active: ContentProtection | undefined = protection
    deps.contentProtection = () => active
    deps.restrictToCwdOf = async () => true
    const write = createWriteTool(deps)
    const path = join(cwd, 'target.txt')
    await writeFile(path, 'before')
    const outside = await write.execute({ path: '../outside.txt', content: REFERENCE }, api, BACKGROUND_CONTEXT)
    assert.match(textOf(outside), /path_outside_workspace/)
    assert.deepEqual(calls, [])
    const managed = await write.execute({ path, content: SECOND_REFERENCE }, api, BACKGROUND_CONTEXT)
    assert.match(textOf(managed), /content_reference_unavailable/)
    assertPrivate(managed, MANAGED_HEAD, MANAGED_TAIL)
    const entered = deferred(), grant = deferred<ReadonlyMap<string, string>>()
    protection.authorize = async () => { entered.resolve(); return { values: await grant.promise, assertCurrent() {} } }
    const pending = write.execute({ path, content: REFERENCE }, api, BACKGROUND_CONTEXT)
    await entered.promise
    active = makeProtection().protection
    grant.resolve(new Map([[REFERENCE, FIELD]]))
    assert.match(textOf(await pending), /content_protection_changed/)
    assert.equal(await readFile(path, 'utf8'), 'before')
  })

  it('binds a protected write to the canonical target throughout approval', async (t) => {
    if (process.platform === 'win32') { t.skip('symlink target race requires local symlink privileges'); return }
    const { cwd, deps, api } = await setup('target-race')
    const { protection } = makeProtection()
    deps.contentProtection = () => protection
    const write = createWriteTool(deps)
    const path = join(cwd, 'target.txt')
    await writeFile(path, 'before')
    const other = join(cwd, 'other.txt'), alias = join(cwd, 'alias.txt')
    await writeFile(other, 'other')
    await symlink(path, alias)
    protection.authorize = async ({ target }) => {
      assert.deepEqual(target, { kind: 'file', path })
      await rm(alias)
      await symlink(other, alias)
      return { values: new Map([[REFERENCE, FIELD]]), assertCurrent() {} }
    }
    assert.match(textOf(await write.execute({ path: alias, content: REFERENCE }, api, BACKGROUND_CONTEXT)), /content_target_changed/)
    assert.equal(await readFile(path, 'utf8'), 'before')
    assert.equal(await readFile(other, 'utf8'), 'other')
  })

  it('rejects concurrent modifications made during authorization and sanitizes the new conflict snapshot', async () => {
    const { cwd, deps, api } = await setup('approval-cas')
    const { protection } = makeProtection()
    deps.contentProtection = () => protection
    const path = join(cwd, 'doc.txt')
    const before = 'safe=old\n'
    const latest = `safe=new\nfield=${FIELD}\n`
    await writeFile(path, before)
    protection.authorize = async () => {
      await writeFile(path, latest)
      return { values: new Map([[REFERENCE, FIELD]]), assertCurrent() {} }
    }
    const result = await createEditTool(deps).execute({ path, revision: fileRevision('local', path, before), start: 1, end: 1, newText: REFERENCE }, api, BACKGROUND_CONTEXT)
    assert.match(textOf(result), /revision_conflict/)
    assertPrivate(result, FIELD_HEAD, FIELD_TAIL)
    assert.ok(await readFile(path, 'utf8') === latest)
  })

  it('protects registered text and pre-existing text artifacts before offsets or searches', async () => {
    const { cwd, deps, api } = await setup('artifacts')
    const { protection } = makeProtection()
    deps.contentProtection = () => protection
    const text = `${FIELD}\npublic\n`
    const path = join(cwd, 'source.txt')
    await writeFile(path, text)
    const result = await createRegisterArtifactTool(deps).execute({ path }, api, BACKGROUND_CONTEXT)
    assert.equal(result.isError, undefined, textOf(result))
    const { artifactId } = result.structuredOutput as { artifactId: string }
    assert.equal(await deps.artifacts.readContent(artifactId), `${REFERENCE}\npublic\n`)
    const older = await deps.artifacts.writeUploaded(29, { name: 'before-protection.txt', bytes: Buffer.from(text) })
    const read = createReadArtifactTool(deps, (caller, owner) => caller === owner)
    const page = await read.execute({ id: older.id, offset: 4, limit: 9 }, api, BACKGROUND_CONTEXT)
    assertPrivate(page, 'field-first', 'second-half')
    assert.equal((page.structuredOutput as { chunk: string }).chunk, REFERENCE.slice(4, 13))
    const search = await read.execute({ id: older.id, query: 'public' }, api, BACKGROUND_CONTEXT)
    assertPrivate(search, FIELD_HEAD, FIELD_TAIL)
    assert.match(textOf(search), /public/)
    const binary = join(cwd, 'source.bin')
    await writeFile(binary, Buffer.from([0xff, 0xfe, 0x00]))
    assert.match(textOf(await createRegisterArtifactTool(deps).execute({ path: binary }, api, BACKGROUND_CONTEXT)), /requires valid UTF-8/)
  })
})

describe('protected shell boundaries', () => {
  it('passes only generated environment expansions to the shell and treats metacharacters as data', async () => {
    const { cwd, deps } = await setup('shell-values')
    const value = `fixture value; $(touch injected) \" ' *\nfixture second line`
    const { protection, calls } = makeProtection(new Map([[REFERENCE, value]]))
    deps.contentProtection = () => protection
    const real = createLocalExecutionEnv({ cwd })
    const spawned: Array<{ source: string | readonly string[]; env: Record<string, string> | undefined }> = []
    const live: string[] = []
    const env = new Proxy(real, {
      get(target, key) {
        if (key === 'exec') return (source: string | readonly string[], opts: Parameters<ExecutionEnv['exec']>[1], ctx: typeof BACKGROUND_CONTEXT) => {
          spawned.push({ source, env: opts?.env })
          return real.exec(source, opts, ctx)
        }
        const property = Reflect.get(target, key, target)
        return typeof property === 'function' ? property.bind(target) : property
      },
    })
    try {
      const bash = createBashTool(deps)
      const ctx = withAbortSignal(new AbortController().signal, BACKGROUND_CONTEXT)
      const command = `printf '<%s>\\n' ${REFERENCE} "double=${REFERENCE}" 'single=${REFERENCE}'`
      const args = Object.freeze({ command })
      const result = await bash.execute(args, withEnv(cwd, env, (text) => live.push(text)), ctx)
      assert.equal(result.isError, false, textOf(result))
      assert.equal(textOf(result), `<${REFERENCE}>\n<double=${REFERENCE}>\n<single=${REFERENCE}>\n`)
      assertPrivate([result, live, args, spawned[0]?.source], 'fixture value', 'fixture second line')
      assert.deepEqual(Object.values(spawned[0]!.env!), [value])
      assert.deepEqual(calls, [{ use: { conversationId: 29, nodeId: 'local', signal: ctx.abortSignal, target: { kind: 'shell', cwd, command } }, references: [REFERENCE] }])
      await assert.rejects(readFile(join(cwd, 'injected')), { code: 'ENOENT' })
      for (const invalid of [`${REFERENCE} x`, `eval '${REFERENCE}'`, `echo ${REFERENCE} | cat`, `echo \"$(echo ${REFERENCE})\"`, `x=${REFERENCE} echo text`, `echo hi > ${REFERENCE}`, `cat <<EOF\n${REFERENCE}\nEOF`]) {
        assert.match(textOf(await bash.execute({ command: invalid }, withEnv(cwd, env), ctx)), /invalid_content_reference/)
      }
      assert.equal(calls.length, 1)
      assert.equal(spawned.length, 1)
      const denied = await bash.execute({ command: `echo ${ORPHAN}` }, withEnv(cwd, env), ctx)
      assert.match(textOf(denied), /content_reference_unavailable/)
      deps.contentProtection = () => undefined
      assert.match((await runShell(deps, `echo ${REFERENCE}`)).output, /content_reference_unavailable/)
      assert.equal(spawned.length, 1)
    } finally {
      await real.cleanup(BACKGROUND_CONTEXT)
    }
  })

  it('rechecks the approved use at file and shell dispatch after resolving references', async () => {
    const { cwd, deps, api } = await setup('approval-revoked')
    const { protection } = makeProtection()
    deps.contentProtection = () => protection
    protection.authorize = async () => ({ values: new Map([[REFERENCE, FIELD]]), assertCurrent() { throw new Error(FIELD) } })
    const path = join(cwd, 'target.txt')
    await writeFile(path, 'before')
    let started = false
    const env = withEnv(cwd, {
      cwd, canonicalPath: async () => ({ ok: true as const, value: cwd }),
      async exec() { started = true; return { ok: true as const, value: { exitCode: 0 } } },
    })
    for (const result of [
      await createWriteTool(deps).execute({ path, content: REFERENCE }, api, BACKGROUND_CONTEXT),
      await createEditTool(deps).execute({ path, oldText: 'before', newText: REFERENCE }, api, BACKGROUND_CONTEXT),
      await createBashTool(deps).execute({ command: `echo ${REFERENCE}` }, env, BACKGROUND_CONTEXT),
    ]) {
      assert.match(textOf(result), /content_reference_denied/)
      assertPrivate(result, FIELD_HEAD, FIELD_TAIL)
    }
    assert.equal(started, false)
    assert.equal(await readFile(path, 'utf8'), 'before')
  })

  it('does not start a shell when the approval is cancelled or the provider is replaced', async () => {
    const { cwd, deps } = await setup('shell-approval')
    const { protection } = makeProtection()
    let active = protection
    deps.contentProtection = () => active
    let executions = 0
    const env = {
      cwd,
      canonicalPath: async () => ({ ok: true as const, value: cwd }),
      async exec() { executions++; return { ok: true as const, value: { exitCode: 0 } } },
    }
    const bash = createBashTool(deps)
    const command = `echo ${REFERENCE}`
    for (const interrupt of ['abort', 'replace'] as const) {
      const entered = deferred(), approved = deferred<ReadonlyMap<string, string>>()
      const controller = new AbortController()
      protection.authorize = ({ signal }) => {
        assert.equal(signal, controller.signal)
        entered.resolve()
        return approved.promise.then(values => ({ values, assertCurrent() {} }))
      }
      const pending = bash.execute({ command }, withEnv(cwd, env), withAbortSignal(controller.signal, BACKGROUND_CONTEXT))
      await entered.promise
      if (interrupt === 'abort') controller.abort(new Error('fixture cancelled'))
      else active = makeProtection().protection
      approved.resolve(new Map([[REFERENCE, FIELD]]))
      if (interrupt === 'abort') await assert.rejects(pending, /fixture cancelled/)
      else assert.match(textOf(await pending), /content_protection_changed/)
    }
    assert.equal(executions, 0)
  })

  it('captures output split across chunks before live emission, tail trimming and overflow artifact persistence', async () => {
    const { cwd, deps } = await setup('shell-spill')
    const { protection, captures } = makeProtection()
    deps.contentProtection = () => protection
    const live: string[] = []
    const env: Pick<ExecutionEnv, 'cwd' | 'exec'> = {
      cwd,
      async exec(_source: unknown, opts: Parameters<ExecutionEnv['exec']>[1], ctx: typeof BACKGROUND_CONTEXT) {
        assert.equal(opts?.spill, undefined)
        for (const text of [`first=${FIELD_HEAD}\n`, `${FIELD_TAIL}\n`, `${'x'.repeat(60 * 1024)}\n`, `last=${FIELD_HEAD}`, `\n${FIELD_TAIL}\n`]) {
          opts?.onOutput?.(text, ctx, { stream: 'stdout' })
          assert.deepEqual(live, [])
        }
        return { ok: true, value: { exitCode: 7 } }
      },
    }
    const result = await createBashTool(deps).execute({ command: 'fixture' }, withEnv(cwd, env, (text) => live.push(text)), BACKGROUND_CONTEXT)
    assert.equal(result.isError, true)
    assert.match(textOf(result), /last=\{\{HX_FIELD_fixture-1\}\}/)
    const artifactId = /\[Artifact\] id=(\S+)/.exec(textOf(result))?.[1]
    assert.ok(artifactId)
    const artifact = await deps.artifacts.readContent(artifactId)
    assert.match(artifact, /^first=\{\{HX_FIELD_fixture-1\}\}/)
    assertPrivate([result, live, artifact], FIELD_HEAD, FIELD_TAIL)
    assert.ok(captures.some((item) => item.conversationId === 29 && item.text.includes(FIELD)))
  })

  it('contains interleaved, failed, truncated and switched shell streams', async () => {
    const { cwd, deps } = await setup('shell-failures')
    const { protection, captures } = makeProtection()
    let active: ContentProtection | undefined = protection
    deps.contentProtection = () => active
    const live: string[] = []
    const emit = (opts: Parameters<ExecutionEnv['exec']>[1], text: string, stream: 'stdout' | 'stderr' = 'stdout') =>
      opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream })
    const env: Pick<ExecutionEnv, 'cwd' | 'exec'> = {
      cwd,
      async exec(source, opts) {
        emit(opts, FIELD_HEAD)
        switch (source) {
          case 'interleaved':
            emit(opts, 'separate stderr', 'stderr')
            emit(opts, `\n${FIELD_TAIL}`)
            break
          case 'timeout': return { ok: false, error: new ExecutionError('timeout', `\n${FIELD_TAIL}`) }
          case 'throws': throw new Error(`\n${FIELD_TAIL}`)
          case 'overflow': emit(opts, 'x'.repeat(MAX_ARTIFACT_BYTES)); break
          case 'switch': active = undefined; emit(opts, `\n${FIELD_TAIL}`); break
        }
        return { ok: true, value: { exitCode: 0 } }
      },
    }
    const bash = createBashTool(deps)
    for (const [command, expected] of [
      ['interleaved', /output omitted/], ['timeout', /timeout after/], ['throws', /shell unknown/],
      ['overflow', /exceeded the protection buffer/], ['switch', /content_protection_changed/],
    ] as const) {
      const result = await bash.execute({ command }, withEnv(cwd, env, (text) => live.push(text)), BACKGROUND_CONTEXT)
      assert.match(textOf(result), expected)
      assertPrivate([result, live], FIELD_HEAD, FIELD_TAIL)
    }
    assert.ok(captures.some(({ text }) => text.includes(FIELD_TAIL)))
  })

  it('applies capture to runShell observers and gate tails, including remote execution target metadata', async () => {
    const { deps } = await setup('remote-shell')
    const { protection, calls } = makeProtection()
    deps.contentProtection = () => protection
    const remoteCwd = '/remote/workspace'
    const observed: string[] = []
    const overrides: Pick<ScopedExecutionEnv, 'cwd' | 'target' | 'canonicalPath' | 'exec'> = {
      cwd: remoteCwd,
      target: { cwd: remoteCwd, nodeId: 'fixture-node', conversationId: 29 },
      canonicalPath: async () => ({ ok: true, value: remoteCwd }),
      async exec(source, opts) {
        assertPrivate(source, FIELD_HEAD, FIELD_TAIL)
        for (const text of [FIELD_HEAD, `\n${FIELD_TAIL}`]) opts?.onOutput?.(text, BACKGROUND_CONTEXT, { stream: 'stdout' })
        return { ok: true, value: { exitCode: 0 } }
      },
    }
    const env = createProxyMock<ScopedExecutionEnv>(overrides)
    deps.envFabric = { ...deps.envFabric, isOnline: () => true, nodePlatformOf: () => 'linux', envForTarget: () => env }
    const command = `echo ${REFERENCE}`
    const result = await runShell(deps, command, { conversationId: 29, nodeId: 'fixture-node', cwd: remoteCwd, onOutputChunk: ({ text }) => observed.push(text) })
    assert.equal(result.output, REFERENCE)
    assert.deepEqual(observed, [REFERENCE])
    assert.deepEqual(calls[0]?.use.target, { kind: 'shell', cwd: remoteCwd, command })
    assert.equal(calls[0]?.use.nodeId, 'fixture-node')
    const gate = await runGate(deps, 'echo public', { conversationId: 29, nodeId: 'fixture-node', cwd: remoteCwd })
    assert.equal(gate.output, REFERENCE)
  })
})
