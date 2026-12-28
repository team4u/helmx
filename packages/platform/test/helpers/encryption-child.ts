import { writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import { waitFor } from '@helmx/test-kit'
import { createPlatform } from '../../src/index.js'

const [operation, dataDir, value, barrierDir] = process.argv.slice(2)
if (!dataDir || value === undefined || (operation !== 'seal' && operation !== 'open')) throw new Error('Invalid encryption fixture arguments')

const { encryption } = createPlatform({
  dataDir, externalSkillRoots: [], publish: () => {}, assertWritable: () => {}, addRedaction: () => () => {},
})
if (barrierDir !== undefined) {
  await writeFile(join(barrierDir, `${process.pid}.ready`), '')
  await waitFor(() => existsSync(join(barrierDir, 'go')), { timeoutMs: 20_000 })
}
try {
  process.stdout.write(JSON.stringify({ value: encryption[operation](value, ['fixture']) }))
} catch (error) {
  if (!(error instanceof HelmxError)) throw error
  process.stdout.write(JSON.stringify({ code: error.code, message: error.message }))
}
