/** Shared launcher I/O hooks and UsageError. */
import process from 'node:process'

export class UsageError extends Error {
  constructor(message: string, readonly code = 'usage_error') {
    super(message)
  }
}

export interface LauncherIo {
  env: NodeJS.ProcessEnv
  out: (text: string) => void
  err: (text: string) => void
  isAlive?: (pid: number) => boolean
}

export function defaultIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

export const isAliveOf = (io: LauncherIo): ((pid: number) => boolean) => io.isAlive ?? defaultIsAlive
