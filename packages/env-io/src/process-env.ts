/**
 * Cross-platform case-aware environment variable map primitives (case-insensitive on win32).
 */

export function findEnvKey(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return Object.hasOwn(env, key) ? key : undefined
  const targetUpper = key.toUpperCase()
  const keys = Object.keys(env)
  for (let i = keys.length - 1; i >= 0; i--) {
    if (keys[i]!.toUpperCase() === targetUpper) return keys[i]
  }
  return undefined
}

export function getEnvEntry(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return env[key]
  const found = findEnvKey(env, key, 'win32')
  return found !== undefined ? env[found] : env[key]
}

export function setEnvEntry(
  env: Record<string, string | undefined>,
  key: string,
  value: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    const targetUpper = key.toUpperCase()
    for (const existing of Object.keys(env)) {
      if (existing !== key && existing.toUpperCase() === targetUpper) delete env[existing]
    }
  }
  env[key] = value
}

export function deleteEnvEntry(
  env: Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    const targetUpper = key.toUpperCase()
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === targetUpper) delete env[existing]
    }
    return
  }
  delete env[key]
}

export function applyUnsetEnv<T extends Record<string, string | undefined>>(
  env: T,
  unsetEnv: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): T {
  if (!unsetEnv?.length) return env
  const flags = platform === 'win32' ? 'i' : ''
  for (const entry of unsetEnv) {
    if (!entry) continue
    if (!entry.includes('*')) {
      deleteEnvEntry(env, entry, platform)
      continue
    }
    const re = new RegExp(`^${entry.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*')}$`, flags)
    for (const existing of Object.keys(env)) if (re.test(existing)) delete env[existing]
  }
  return env
}

export function prependEnvPath(
  env: Record<string, string | undefined>,
  prefixDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const sep = platform === 'win32' ? ';' : ':'
  if (platform !== 'win32') {
    env['PATH'] = env['PATH'] ? `${prefixDir}${sep}${env['PATH']}` : prefixDir
    return
  }
  const matches = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')
  if (matches.length === 0) { env['PATH'] = prefixDir; return }
  const canonicalKey = matches.at(-1)!
  const current = env[canonicalKey] ?? ''
  for (const existing of matches) if (existing !== canonicalKey) delete env[existing]
  env[canonicalKey] = current ? `${prefixDir}${sep}${current}` : prefixDir
}
