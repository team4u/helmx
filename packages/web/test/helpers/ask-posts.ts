import { jsonOk, stubFetchJson, type RecordedFetchCall, type FetchJsonStubHandle } from './fetch-stub.js'

/** Each installation starts a new request log, even when the same card stays mounted for a retry. */
export function askPosts() {
  let stub: FetchJsonStubHandle | undefined
  function restore() {
    stub?.restore()
    stub = undefined
  }
  function installFetch(respond: (call: RecordedFetchCall) => Response | Promise<Response> = () => jsonOk({ ok: true }), path?: string) {
    restore()
    stub = stubFetchJson([{ method: 'POST', match: path ?? (() => true), respond }], { fallback: [] })
  }
  return { installFetch, restore, posts: () => (stub?.calls ?? []).filter(call => call.method === 'POST') }
}
