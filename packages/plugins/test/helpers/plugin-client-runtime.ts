/**
 * Shared lazy plugin-client compiler and `CLIENT_SHARED_GLOBALS` bridge for plugin UI tests.
 * Zero top-level DOM side effects so non-DOM unit tests can import sibling harness helpers safely.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as ReactTypes from 'react'
import type * as SDKTypes from '@helmx/plugin-client'
import type * as UITypes from '@helmx/ui'

export interface SharedPluginClientDeps {
  React: typeof ReactTypes
  ReactDOM: unknown
  ReactDOMClient: {
    createRoot: (container: Element) => { render(node: ReactTypes.ReactNode): void; unmount(): void }
  }
  ReactDOMServer: { renderToString: (element: ReactTypes.ReactElement) => string }
  ReactJsxRuntime: Record<string, unknown>
  LucideReact: Record<string, unknown>
  HelmxUi: typeof UITypes
  HelmxPluginClient: typeof SDKTypes
  CLIENT_SHARED_GLOBALS: Readonly<Record<string, string>>
  compilePluginClientModule: typeof import('@helmx/plugin-build').compilePluginClientModule
}

const requireClient = createRequire(new URL('../../../plugin-client/package.json', import.meta.url))
let cachedDeps: Promise<SharedPluginClientDeps> | undefined

export function loadSharedPluginClientDeps(): Promise<SharedPluginClientDeps> {
  cachedDeps ??= (async () => {
    const [{ CLIENT_SHARED_GLOBALS, compilePluginClientModule }, HelmxUi, HelmxPluginClient] = await Promise.all([
      import('@helmx/plugin-build'),
      import('@helmx/ui'),
      import('@helmx/plugin-client'),
    ])
    return {
      React: requireClient('react') as typeof ReactTypes,
      ReactDOM: requireClient('react-dom') as unknown,
      ReactDOMClient: requireClient('react-dom/client') as SharedPluginClientDeps['ReactDOMClient'],
      ReactDOMServer: requireClient('react-dom/server') as SharedPluginClientDeps['ReactDOMServer'],
      ReactJsxRuntime: requireClient('react/jsx-runtime') as Record<string, unknown>,
      LucideReact: requireClient('lucide-react') as Record<string, unknown>,
      HelmxUi,
      HelmxPluginClient,
      CLIENT_SHARED_GLOBALS,
      compilePluginClientModule,
    }
  })()
  return cachedDeps
}

export function syncSharedPluginClientGlobals(
  deps: SharedPluginClientDeps,
  overrides: { pluginClient?: unknown } = {},
): void {
  const g = globalThis as Record<string, unknown>
  const { CLIENT_SHARED_GLOBALS: globals } = deps
  g.React = deps.React
  g.IS_REACT_ACT_ENVIRONMENT = true
  g[globals['react']!] = deps.React
  g[globals['react-dom']!] = deps.ReactDOM
  g[globals['react-dom/client']!] = deps.ReactDOMClient
  g[globals['react/jsx-runtime']!] = deps.ReactJsxRuntime
  g[globals['lucide-react']!] = deps.LucideReact
  g[globals['@helmx/ui']!] = deps.HelmxUi
  g[globals['@helmx/plugin-client']!] = overrides.pluginClient ?? deps.HelmxPluginClient
}

export async function compileAndImportPluginClient<T = Record<string, unknown>>(
  deps: SharedPluginClientDeps,
  pluginId: string,
  clientRoot: string,
  entry: string,
  cacheDir: string,
  options: { npmRoots?: {specifiers:string[];packageRoot:string}[]; mode?: 'file' | 'data'; fileName?: string; fragment?: string } = {},
): Promise<T> {
  const { code } = await deps.compilePluginClientModule(pluginId, clientRoot, entry, cacheDir, {npmRoots: options.npmRoots})
  if (options.mode === 'data') {
    const hash = options.fragment ? `#${options.fragment}` : ''
    return (await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}${hash}`)) as T
  }
  await mkdir(cacheDir, { recursive: true })
  const outPath = join(cacheDir, options.fileName ?? entry.replace(/\.tsx?$/, '.mjs'))
  await writeFile(outPath, code, 'utf8')
  return (await import(pathToFileURL(outPath).href)) as T
}
