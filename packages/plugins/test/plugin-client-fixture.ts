import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createMermaidPlugin } from '../src/mermaid.js'
import { MemoryDocStore } from './helpers/plugin-test-env.js'

/** Both suites compile real entry modules and lazy Mermaid chunks under their own backend and cache root. */
export async function registerClientFixture(dataDir: string, host: PluginHostBackend, id: string, name: string, files: Record<string, string>) {
  const clientRoot = join(dataDir, 'fixture-plugin-src')
  await mkdir(clientRoot, { recursive: true })
  for (const [file, body] of Object.entries(files)) await writeFile(join(clientRoot, file), body)
  const pluginHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host, docs: new MemoryDocStore() })
  try {
    await pluginHost.register({
      id, name, clientRoot,
      definePlugin(ctx) { ctx.ui.screen({ id: 'panel', label: '夹具面板', client: { module: 'client.tsx', export: 'Panel' } }) },
    })
    await pluginHost.register(createMermaidPlugin())
    await Promise.all(['mermaid-loader.ts', 'MermaidPreviewModal.tsx'].map(module => pluginHost.getClientModule('builtin:mermaid', module)))
    return { clientRoot, pluginHost }
  } catch (err) {
    await pluginHost.dispose()
    throw err
  }
}
