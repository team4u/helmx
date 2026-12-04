/**
 * Dispatches node-side streaming output events by `execId` (WS + birpc callback from the node).
 *
 * Each `RemoteExecutionEnv.exec` registers a handler before starting the RPC; when the node calls
 * `onEnvExecOutput`, the event is routed by `execId` and unsubscribed once `exec` finishes.
 *
 * Handler exceptions are not swallowed here: exactly one handler exists per `execId`, and the sink
 * dispatcher that feeds this hub (the registry's per-node output fan-out) isolates sinks from each
 * other and reports failures through its `onError` sink, so a throwing `onOutput` callback is logged
 * instead of disappearing silently.
 */

import type { EnvExecOutputEvent } from '@helmx/protocol'

export class ExecOutputHub {
  #handlers = new Map<string, (event: EnvExecOutputEvent) => void>()

  /** Node streaming callback entry point (wired to birpc `onEnvExecOutput`). */
  readonly onEnvExecOutput = (event: EnvExecOutputEvent): void => {
    if (event === null || typeof event !== 'object') return
    const handler = this.#handlers.get(event.execId)
    handler?.(event)
  }

  subscribe(execId: string, handler: (event: EnvExecOutputEvent) => void): void {
    this.#handlers.set(execId, handler)
  }

  unsubscribe(execId: string): void {
    this.#handlers.delete(execId)
  }

  get size(): number {
    return this.#handlers.size
  }
}
