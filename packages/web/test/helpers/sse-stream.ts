/**
 * 测试专用 SSE 流工厂（/api/events 与 sessionDoc events 桩共用）：
 * - `hangingEventStream`：「snapshot 后挂起」，模拟真实内核长连接；
 * - `controlledEventStream`：流交给用例命令式 send/end，驱动重连、断流等时序。
 *
 * 真实内核 SSE 长连接发出 snapshot 后长期保持打开；测试的 fetch mock 若原样
 * 挂起且不响应请求的 AbortSignal，HelmxStoreProvider 卸载时只 abort signal，
 * 仍在 `readSseChunkWithDeadline` 挂起的 reader.read() 要空等 idleTimeoutMs
 * （60s）看门狗才解开——每个用例卸载后进程都多挂 60 秒。两种工厂都把流与
 * fetch 的 AbortSignal 联动：abort（或消费端 cancel）立即关闭流并解绑监听，
 * 挂起的 read 以 done 解开，用例随即收尾；返回的 send 在流终结后自动变为
 * no-op（迟到事件安全丢弃），不改变各自的测试语义。
 */

export type SseFrameSender = (frame: Uint8Array) => void

export interface HangingEventStreamOptions {
  /** fetch init.signal：abort 时关闭流（容忍 null/undefined，视为无信号性挂起）。 */
  signal?: AbortSignal | null
  /** 流终结（abort / 消费端 cancel / emit 抛错）回调：清空外部持有的 send。 */
  onTeardown?: () => void
}

function openEventStream(options: HangingEventStreamOptions, emit?: (send: SseFrameSender) => void | Promise<void>) {
  const { signal, onTeardown } = options
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const send: SseFrameSender = (frame) => controller?.enqueue(frame)

  const detach = () => {
    const current = controller
    controller = undefined
    onTeardown?.()
    signal?.removeEventListener('abort', end)
    return current
  }
  const end = () => detach()?.close()
  const stream = new ReadableStream<Uint8Array>({
    start(current) {
      controller = current
      if (signal?.aborted) { end(); return }
      signal?.addEventListener('abort', end, { once: true })
      if (!emit) return
      return (async () => {
        try {
          await emit(send)
        } catch (error) {
          if (controller) detach()?.error(error instanceof Error ? error : new Error('测试 SSE 流 emit 失败'))
        }
      })()
    },
    cancel() { if (controller) detach() },
  })
  return { stream, send, end: () => { if (controller) end() } }
}

export function hangingEventStream(
  emit: (send: SseFrameSender) => void | Promise<void>,
  options: HangingEventStreamOptions = {},
): ReadableStream<Uint8Array> {
  return openEventStream(options, emit).stream
}

const encoder = new TextEncoder()

/** 受控 SSE 流句柄：用例持有 send/end，自行驱动帧时序（重连、断流、迟到帧）。 */
export interface ControlledEventStream {
  stream: ReadableStream<Uint8Array>
  send: (text: string) => void
  end: () => void
}

export function controlledEventStream(signal?: AbortSignal | null): ControlledEventStream {
  const { stream, send, end } = openEventStream({ signal })
  return { stream, send: (text) => send(encoder.encode(text)), end }
}

export function eventStreamResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}
