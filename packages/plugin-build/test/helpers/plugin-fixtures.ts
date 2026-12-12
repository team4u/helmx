import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

export function readJson<T = Record<string, unknown>>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

export function writeFiles(root: string, files: Record<string, string>): void {
  mkdirSync(root, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

export function writeFakePkg(
  nodeModulesDir: string,
  name: string,
  files: Record<string, string>,
  pkgJsonExtra: Record<string, unknown> = {},
): string {
  const pkgDir = join(nodeModulesDir, ...name.split('/'))
  writeJson(join(pkgDir, 'package.json'), {
    name,
    version: '1.0.0',
    type: 'module',
    main: './index.js',
    ...pkgJsonExtra,
  })
  writeFiles(pkgDir, files)
  return pkgDir
}

export async function evalBundle(code: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${Math.random()}`
  return (await import(url)) as Record<string, unknown>
}
