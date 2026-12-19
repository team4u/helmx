import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { cleanupDir } from '@helmx/test-kit/node'
import { afterAll } from 'vitest'

export const jsonRenderClientRoot = fileURLToPath(new URL('../../src/json-render/client/', import.meta.url))
const cacheRoot = fileURLToPath(new URL('../../../../node_modules/.cache/helmx-test-plugin-clients/', import.meta.url))
const requireClient = createRequire(new URL('../../../plugin-client/package.json', import.meta.url))

export async function setupJsonRenderClient() {
  ensureHappyDom()
  const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
  const HelmxUi = await import('@helmx/ui')
  const HelmxPluginClient = await import('@helmx/plugin-client')
  const React = requireClient('react') as typeof import('react')
  const ReactDOMClient = requireClient('react-dom/client') as typeof import('react-dom/client')
  const ReactDOMServer = requireClient('react-dom/server') as typeof import('react-dom/server')
  const globals = globalThis as Record<string, unknown>
  globals[CLIENT_SHARED_GLOBALS['react']!] = React
  globals[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = requireClient('react/jsx-runtime')
  globals[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
  globals[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
  globals[CLIENT_SHARED_GLOBALS['lucide-react']!] = requireClient('lucide-react')
  globals['IS_REACT_ACT_ENVIRONMENT'] = true

  await mkdir(cacheRoot, { recursive: true })
  const cacheDir = await mkdtemp(join(cacheRoot, 'json-render-'))
  afterAll(() => cleanupDir(cacheDir))

  async function loadBundle<T>(entry: string): Promise<T> {
    const { code } = await compilePluginClientModule('builtin:json-render', jsonRenderClientRoot, entry, cacheDir)
    const modPath = join(cacheDir, `${basename(entry)}.mjs`)
    await writeFile(modPath, code, 'utf8')
    return (await import(pathToFileURL(modPath).href)) as T
  }

  return { React, ReactDOMClient, ReactDOMServer, HelmxUi, HelmxPluginClient, loadBundle }
}
