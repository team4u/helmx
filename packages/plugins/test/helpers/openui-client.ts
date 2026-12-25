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

export const openUiClientRoot = fileURLToPath(new URL('../../src/openui/client/', import.meta.url))
const cacheRoot = fileURLToPath(new URL('../../../../node_modules/.cache/helmx-test-plugin-clients/', import.meta.url))

export async function setupOpenUiClient() {
  ensureHappyDom()
  const deps = await loadSharedPluginClientDeps()
  syncSharedPluginClientGlobals(deps)

  await mkdir(cacheRoot, { recursive: true })
  const cacheDir = await mkdtemp(join(cacheRoot, 'openui-'))
  afterAll(() => cleanupDir(cacheDir))

  const loadBundle = <T>(entry: string): Promise<T> =>
    compileAndImportPluginClient<T>(deps, 'builtin:openui', openUiClientRoot, entry, cacheDir, {
      npmRoots: [{packageRoot: fileURLToPath(new URL('../../',import.meta.url)), specifiers:['@openuidev/lang-core','@openuidev/lang-core/runtime','zod/v4']}],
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
