import { mkdir, mkdtemp } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { cleanupDir } from '@helmx/test-kit/node'
import { afterAll } from 'vitest'
import {
  compileAndImportPluginClient,
  loadSharedPluginClientDeps,
  syncSharedPluginClientGlobals,
} from './plugin-client-runtime.js'

export const jsonRenderClientRoot = fileURLToPath(new URL('../../src/json-render/client/', import.meta.url))
const cacheRoot = fileURLToPath(new URL('../../../../node_modules/.cache/helmx-test-plugin-clients/', import.meta.url))

export async function setupJsonRenderClient() {
  ensureHappyDom()
  const deps = await loadSharedPluginClientDeps()
  syncSharedPluginClientGlobals(deps)

  await mkdir(cacheRoot, { recursive: true })
  const cacheDir = await mkdtemp(join(cacheRoot, 'json-render-'))
  afterAll(() => cleanupDir(cacheDir))

  const loadBundle = <T>(entry: string): Promise<T> =>
    compileAndImportPluginClient<T>(deps, 'builtin:json-render', jsonRenderClientRoot, entry, cacheDir, {
      fileName: `${basename(entry)}.mjs`,
    })

  return {
    React: deps.React,
    ReactDOMClient: deps.ReactDOMClient,
    ReactDOMServer: deps.ReactDOMServer,
    HelmxUi: deps.HelmxUi,
    HelmxPluginClient: deps.HelmxPluginClient,
    loadBundle,
  }
}
