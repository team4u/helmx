import type { ConversationDetail, HelmxSnapshot } from '@helmx/protocol'
import { jsonOk, stubFetch } from './fetch-stub.js'
import { makeSnapshotFrame } from './fixtures.js'
import { eventStreamResponse, hangingEventStream } from './sse-stream.js'

const encoder = new TextEncoder()
export function conversationFeed(snapshot: () => Partial<HelmxSnapshot>) {
  let emit: ((seq: number, event: unknown) => void) | undefined
  const reset = () => { emit = undefined }
  function connect(signal?: AbortSignal | null) {
    return eventStreamResponse(hangingEventStream(send => {
      emit = (seq, event) => send(encoder.encode(`event: message\ndata: ${JSON.stringify({ seq, event })}\n\n`))
      send(encoder.encode(makeSnapshotFrame({ bootId: 'test-boot', ...snapshot() })))
    }, { signal, onTeardown: reset }))
  }
  return { connect, reset, get emit() { return emit } }
}

export function stubConversationReads(
  feed: ReturnType<typeof conversationFeed>, detail: (id: number) => ConversationDetail,
  handle?: (url: string, method: string, init?: RequestInit) => Promise<Response>,
) {
  return stubFetch(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (url === '/api/events') return feed.connect(init?.signal)
    if (method === 'GET') {
      if (/^\/api\/conversations\/\d+\/artifacts$/.test(url)) return jsonOk([])
      const match = /^\/api\/conversations\/(\d+)/.exec(url)
      if (match) return jsonOk(detail(Number(match[1])))
    }
    return handle ? handle(url, method, init) : jsonOk(method === 'GET' ? [] : {})
  })
}
