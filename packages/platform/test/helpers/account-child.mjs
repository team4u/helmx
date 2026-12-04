/**
 * Plain ESM child-process body for `../account-service.test.ts` when `packages/platform/dist/index.js`
 * is already built (eliminates tsx loader cold-start overhead across OS racer processes).
 *
 * Usage: node account-child.mjs <setup|login> <dataDir> <password> <barrierDir>
 */
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { HelmxError } from '@helmx/protocol'
import { AccountService } from '../../dist/index.js'

function report(outcome) {
  process.stdout.write(`${JSON.stringify(outcome)}\n`)
}

const [mode, dataDir, password, barrierDir] = process.argv.slice(2)
if ((mode !== 'setup' && mode !== 'login') || dataDir === undefined || password === undefined || barrierDir === undefined) {
  report({ ok: false, pid: process.pid, message: 'usage: account-child.mjs <setup|login> <dataDir> <password> <barrierDir>' })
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
