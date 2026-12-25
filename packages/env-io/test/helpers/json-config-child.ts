import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [configFile, barrierDir, keyPrefix, rawUpdates, envIoModuleUrl] = process.argv.slice(2)
const updates = Number(rawUpdates)
const out = (payload: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(payload)}\n`)

if (!configFile || !barrierDir || !keyPrefix || !Number.isSafeInteger(updates) || updates < 1 || !envIoModuleUrl) {
  out({ ok: false, message: 'usage: json-config-child.ts <configFile> <barrierDir> <keyPrefix> <updates> <envIoModuleUrl>' })
  process.exit(2)
}

const { JsonConfigFile } = (await import(envIoModuleUrl)) as typeof import('../../src/json-config-file.js')
await writeFile(join(barrierDir, `${process.pid}.ready`), '', 'utf8')
const goMarker = join(barrierDir, 'go')
const deadline = Date.now() + 20_000
while (!existsSync(goMarker)) {
  if (Date.now() > deadline) {
    out({ ok: false, message: 'barrier timeout: go marker never appeared' })
    process.exit(3)
  }
  await delay(5)
}

try {
  const file = new JsonConfigFile(configFile)
  let last: Record<string, unknown> = {}
  for (let i = 0; i < updates; i += 1) {
    last = await file.updateBy((current) => ({ ...current, [`${keyPrefix}-${i}`]: i }))
  }
  out({ ok: true, pid: process.pid, keys: Object.keys(last).length })
} catch (error) {
  out({ ok: false, pid: process.pid, message: error instanceof Error ? error.message : String(error) })
}
