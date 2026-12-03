/**
 * Child-process body for the cross-process `JsonConfigFile` race in `../json-config-file.test.ts`: waits for the
 * parent's `go` marker so every racer starts together, then performs `updates` read-modify-writes of one distinct
 * key each against `configFile` through the given `JsonConfigFile` module, and prints one JSON line with the
 * number of keys it observed after its last write. Never exits through an unhandled rejection.
 *
 * Usage: node [--import tsx] json-config-child.ts <configFile> <barrierDir> <keyPrefix> <updates> <envIoModuleUrl>
 */
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [configFile, barrierDir, keyPrefix, rawUpdates, envIoModuleUrl] = process.argv.slice(2)
const updates = Number(rawUpdates)
if (
  configFile === undefined ||
  barrierDir === undefined ||
  keyPrefix === undefined ||
  !Number.isSafeInteger(updates) ||
  updates < 1 ||
  envIoModuleUrl === undefined
) {
  process.stdout.write(`${JSON.stringify({ ok: false, message: 'usage: json-config-child.ts <configFile> <barrierDir> <keyPrefix> <updates> <envIoModuleUrl>' })}\n`)
  process.exit(2)
}

await writeFile(join(barrierDir, `${process.pid}.ready`), '', 'utf8')
const goMarker = join(barrierDir, 'go')
const deadline = Date.now() + 20_000
while (!existsSync(goMarker)) {
  if (Date.now() > deadline) {
    process.stdout.write(`${JSON.stringify({ ok: false, message: 'barrier timeout: go marker never appeared' })}\n`)
    process.exit(3)
  }
  await delay(5)
}

try {
  const { JsonConfigFile } = (await import(envIoModuleUrl)) as typeof import('../../src/index.js')
  const file = new JsonConfigFile(configFile)
  let last: Record<string, unknown> = {}
  for (let i = 0; i < updates; i += 1) {
    last = await file.updateBy((current) => ({ ...current, [`${keyPrefix}-${i}`]: i }))
  }
  process.stdout.write(`${JSON.stringify({ ok: true, pid: process.pid, keys: Object.keys(last).length })}\n`)
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, pid: process.pid, message: error instanceof Error ? error.message : String(error) })}\n`)
}
