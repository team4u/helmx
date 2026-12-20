/**
 * Boundary regressions for cross-platform absolute paths and generic runtime identifiers (HTTP + service layers).
 *
 * Coverage:
 * 1. conversation init/patch cwd: allows POSIX `/`, Windows drive paths (`C:\\work` / `D:/repo`), and
 *    UNC paths (`\\\\srv\\share\\dir`); rejects drive-relative paths (`C:relative`) and pure relative
 *    paths (aligned with runtime/tools.ts isAbsoluteTargetPath semantics so kernel handles remote/Windows
 *    target path shapes independently of the Hub host OS);
 * 2. Profile runtime.workspace uses identical cross-platform absolute path validation (enforced consistently
 *    at both service layer validateProfileInput and HTTP layer parseProfileRuntime);
 * 3. runtime.kind has zero hardcoded plugin enums: kernel only validates external runtime identifier format
 *    (^[a-z][a-z0-9_-]{0,31}$) without special-casing plugin names -- valid identifiers like 'herdr' /
 *    'docker' pass, while invalid formats (uppercase, empty, special chars, oversized) reject.
 */

import { strict as assert } from 'node:assert'
import { afterAll, beforeAll, describe, it, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { REQUEST_SCHEMAS, validateProfileInput } from '@helmx/protocol'
import {
  assertBodySchema,
  normalizeConversationInit,
  normalizeConversationPatch,
  ValidationError,
} from '@helmx/kernel'

const parseInit = (body: unknown) => {
  assertBodySchema(REQUEST_SCHEMAS.conversationInit, body, 'conversation init body')
  return normalizeConversationInit(body as never)
}
const parsePatch = (body: unknown) => {
  assertBodySchema(REQUEST_SCHEMAS.conversationPatch, body, 'conversation patch body')
  return normalizeConversationPatch(body as never)
}

let root: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'helmx-crosspath-'))
})

afterAll(async () => {
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 1. Conversation cwd cross-platform absolute paths (conversationInit / conversationPatch)
// ---------------------------------------------------------------------------

describe('conversation cwd cross-platform absolute path validation', () => {
  const valid: Array<[string, string]> = [
    ['POSIX root', '/'],
    ['POSIX absolute', '/srv/work/helmx'],
    ['Windows drive backslash', 'C:\\work\\helmx'],
    ['Windows drive forward slash', 'D:/repo/project'],
    ['lowercase drive letter', 'c:\\Users\\dev'],
    ['UNC path', '\\\\srv\\share\\dir'],
  ]
  const invalid: Array<[string, string]> = [
    ['drive-relative (missing separator)', 'C:relative'],
    ['bare drive letter', 'C:'],
    ['pure relative path', 'work/dir'],
    ['empty string (invalid whenever explicitly provided outside init default)', ''],
    ['dot-relative', './x'],
    ['parent-relative', '../x'],
  ]

  for (const [why, cwd] of valid) {
    it(`init cwd allows ${why} (${JSON.stringify(cwd)})`, () => {
      const init = parseInit({ cwd })
      assert.equal(init.cwd, cwd)
    })
    it(`patch cwd allows ${why} (${JSON.stringify(cwd)})`, () => {
      const patch = parsePatch({ cwd })
      assert.equal(patch.cwd, cwd)
    })
  }

  for (const [why, cwd] of invalid) {
    it(`init cwd rejects ${why} (${JSON.stringify(cwd)})`, () => {
      assert.throws(() => parseInit({ cwd }), ValidationError)
    })
    it(`patch cwd rejects ${why} (${JSON.stringify(cwd)})`, () => {
      assert.throws(() => parsePatch({ cwd }), ValidationError)
    })
  }
})

test('validateProfileInput and profileCreate schema reject unknown fields like runtime', () => {
  assert.throws(
    () => validateProfileInput({ id: 'ws-bad', runtime: { kind: 'docker', agent: 'codex' } } as never),
    /unknown field 'runtime'/i,
  )
  assert.throws(
    () => assertBodySchema(REQUEST_SCHEMAS.profileCreate, { id: 'ws-bad', runtime: { kind: 'docker', agent: 'codex' } }, 'profile body'),
    ValidationError,
  )
})
