/**
 * `builtin:acp` 单元测试共享基座：真实子进程 Pipe 工厂、`assistantTextOf`、`readAcpTrace` 与 `FAKE_ACP_CLI_PATH`。
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { OpenPipeProcessInput, PipeProcessHandle } from '@helmx/protocol'
import { deferred } from './plugin-test-env.js'

export const FAKE_ACP_CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), '../acp-fake-cli.mjs')

export function createRealPipeProcessFactory() {
  const openChildren = new Set<ReturnType<typeof spawn>>()
  const openedInputs: Array<{ nodeId: string; input: OpenPipeProcessInput }> = []

  const openPipeProcess = async (nodeId: string, input: OpenPipeProcessInput): Promise<PipeProcessHandle> => {
    openedInputs.push({ nodeId, input })
    const child = spawn(input.command, [...(input.args ?? [])], {
      cwd: input.cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    openChildren.add(child)

    const exitDef = deferred<{ exitCode: number | null; signal: string | null }>()
    child.once('exit', (exitCode, signal) => {
      openChildren.delete(child)
      exitDef.resolve({ exitCode, signal })
    })
    child.once('error', (err) => {
      openChildren.delete(child)
      exitDef.reject(err)
    })

    return {
      pipeId: `test-pipe-${child.pid ?? Math.random()}`,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: exitDef.promise,
      kill: (sig) => {
        try {
          child.kill(sig ?? 'SIGTERM')
        } catch {
          // ignore
        }
      },
      close: () => {
        try {
          child.stdin.end()
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      },
    }
  }

  const cleanupAll = (): void => {
    for (const child of [...openChildren]) {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    openChildren.clear()
  }

  return { openPipeProcess, openedInputs, cleanupAll }
}

export function readAcpTrace(tracePath: string): Array<Record<string, unknown>> {
  try {
    return JSON.parse(readFileSync(tracePath, 'utf8')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

export function assistantTextOf(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
}
