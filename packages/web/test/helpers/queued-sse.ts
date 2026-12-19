import { waitForCondition } from './dom-harness.js'
import { controlledEventStream, eventStreamResponse, type ControlledEventStream } from './sse-stream.js'

interface Connection { url: string; stream: ControlledEventStream }

/** Pair incoming requests and test streams in request order, even when the request arrives first. */
export function createQueuedEventStreams() {
  const urls: string[] = []
  const requests: Array<{ url: string; signal?: AbortSignal | null; resolve: (response: Response) => void }> = []
  const streams: Array<(url: string, signal?: AbortSignal | null) => Response> = []

  return {
    urls,
    respond(url: string, signal?: AbortSignal | null): Promise<Response> {
      urls.push(url)
      const stream = streams.shift()
      return stream ? Promise.resolve(stream(url, signal)) : new Promise((resolve) => requests.push({ url, signal, resolve }))
    },
    queue(...frames: string[]) {
      let connection: Connection | undefined
      const connect = (url: string, signal?: AbortSignal | null) => {
        const stream = controlledEventStream(signal)
        for (const frame of frames) stream.send(frame)
        connection = { url, stream }
        return eventStreamResponse(stream.stream)
      }
      const request = requests.shift()
      if (request) request.resolve(connect(request.url, request.signal))
      else streams.push(connect)
      return {
        get stream() { return connection?.stream },
        async connected(): Promise<Connection> {
          await waitForCondition(() => connection !== undefined, 15_000, 4)
          return connection!
        },
      }
    },
  }
}
