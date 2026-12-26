/**
 * Child-process body for the cross-process account races in `../account-service.test.ts` (one OS process per
 * racer, so the in-process `withFileLock` cannot be what serializes them — only the cross-process
 * `config.json.lock` can). Each child publishes a `<pid>.ready` marker, waits for the parent's `go` marker so
 * every racer reaches the operation at the same time, runs one `setup` / `login` against the shared data
 * directory, and reports the outcome as a single JSON line on stdout; it never exits through an unhandled
 * rejection, the parent classifies the result.
 *
 * Usage: node --import ../../scripts/lib/vitest-native.mjs test/helpers/account-child.ts <setup|login> <dataDir> <password> <barrierDir>
 */
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { HelmxError } from '@helmx/protocol'
import { AccountService } from '../../src/index.js'

export interface ChildOutcome {
  ok: boolean
  pid: number
  token?: string
  code?: string
  message?: string
}

function report(outcome: ChildOutcome): void {
  process.stdout.write(`${JSON.stringify(outcome)}\n`)
}

const [mode, dataDir, password, barrierDir] = process.argv.slice(2)
if ((mode !== 'setup' && mode !== 'login') || dataDir === undefined || password === undefined || barrierDir === undefined) {
  report({ ok: false, pid: process.pid, message: 'usage: account-child.ts <setup|login> <dataDir> <password> <barrierDir>' })
  process.exit(2)
}

await writeFile(join(barrierDir, `${process.pid}.ready`), '', 'utf8')
const goMarker = join(barrierDir, 'go')
const deadline = Date.now() + 20_000
while (!existsSync(goMarker)) {
  if (Date.now() > deadline) {
    report({ ok: false, pid: process.pid, message: 'barrier timeout: go marker never appeared' })
    process.exit(3)
  }
  await delay(5)
}

try {
  const account = new AccountService(dataDir)
  const issued = mode === 'setup' ? await account.setup(password) : await account.login(password)
  report({ ok: true, pid: process.pid, token: issued.token })
} catch (error) {
  report({
    ok: false,
    pid: process.pid,
    code: error instanceof HelmxError ? error.code : undefined,
    message: error instanceof Error ? error.message : String(error),
  })
}
