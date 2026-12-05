/**
 * Server-side bidirectional pipe process handle contract (uses `node:stream` types; intentionally excluded
 * from `@helmx/protocol/browser` to keep the browser transitive closure free of `node:*` imports).
 */
import type { Readable, Writable } from 'node:stream'
import type { PipeProcessExit } from './env-rpc.js'

export interface PipeProcessHandle {
  readonly pipeId: string
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  /** Resolves on normal/signal process exit; rejects with `HelmxError('node_pipe_closed')` on abnormal transport disconnect. */
  readonly exited: Promise<PipeProcessExit>
  kill(signal?: NodeJS.Signals): void
  /** Gracefully disconnect the pipe (sends SIGTERM to the direct child process and destroys streams). */
  close(): void
}
