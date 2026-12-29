/**
 * 集成测试用全量 `createHelmx` 启动辅助（独立于 `plugin-test-env.ts`，避免纯单测加载 `@helmx/hub`）。
 */
import { createEnvFabric } from '@helmx/envfabric'
import { withLocalSkillHome } from '@helmx/envfabric/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { assembleHub, createHelmx, type HelmxOptions } from '../../../hub/src/app.js'
import {
  createTempDir,
  makeFauxProvider,
  type CleanupRegistrar,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from './plugin-test-env.js'

export interface OpenHelmxAppOptions {
  t?: CleanupRegistrar
  dataDir?: string
  cwd?: string
  prefix?: string
  model?: string
  autoStart?: boolean
  faux?: FauxProviderHandle
  fauxOptions?: RegisterFauxProviderOptions
  builtinFactories?: Parameters<typeof assembleHub>[1]
  extra?: Partial<Parameters<typeof createHelmx>[0]>
}

/** 启动带 `fauxProvider` 的 `createHelmx` 实例；传入 `t` 时自动注册 `onTestFinished` 关闭与临时目录清理。 */
export async function openHelmxApp(options: OpenHelmxAppOptions = {}) {
  const dataDir =
    options.dataDir ??
    (options.t !== undefined
      ? createTempDir(options.t, options.prefix ?? 'helmx-app-')
      : undefined)
  if (dataDir === undefined) {
    throw new Error('openHelmxApp requires either `t` or `dataDir`')
  }
  const faux = options.faux ?? makeFauxProvider(options.fauxOptions)
  const hubOptions: HelmxOptions = {
    buildProvider: createPluginBuildProvider(),
    externalSkillRoots: [],
    execution: (ports) => withLocalSkillHome(createEnvFabric(ports), dataDir),
    dataDir,
    cwd: options.cwd ?? dataDir,
    model: options.model ?? 'faux/faux-1',
    providers: [faux.provider],
    ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
    ...options.extra,
  }
  const app = options.builtinFactories ? await assembleHub(hubOptions, options.builtinFactories) : await createHelmx(hubOptions)
  await disableMemoryDreamSchedule(app.kernel)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await app.close().catch(() => {})
  }
  options.t?.onTestFinished(close)
  return { dataDir, faux, app, kernel: app.kernel, close }
}
