import { type BoardPost, swarmError } from './contracts.js'

export const MAX_BOARD_POST_BYTES = 240 * 1024
export const MAX_BOARD_BODY_BYTES = 96 * 1024
const MAX_POST_ARRAY_ITEMS = 200

export function assertBoardBodySize(body: string): void {
  if (Buffer.byteLength(body) > MAX_BOARD_BODY_BYTES) {
    throw swarmError('swarm_post_too_large', '黑板正文超过 96 KiB UTF-8 字节上限', 413)
  }
}

/** Charge before the first await, using a bounded upper estimate for as-yet unsampled data. */
export function postAdmissionBytes(input: { source?: BoardPost['source']; body: string; to: readonly string[]; refs?: readonly number[]; idempotencyKey?: string }): number {
  assertBoardBodySize(input.body)
  if (input.to.length > MAX_POST_ARRAY_ITEMS || (input.refs?.length ?? 0) > MAX_POST_ARRAY_ITEMS ||
    input.to.some((name) => name.length > 64) || (input.idempotencyKey?.length ?? 0) > 1024) {
    throw swarmError('swarm_post_too_large', '黑板目标、引用或幂等键超过上限', 413)
  }
  return 1024 + (input.source ? Buffer.byteLength(JSON.stringify(input.source)) : 0) + 2 * (input.body.length + (input.idempotencyKey?.length ?? 0) + input.to.reduce((n, s) => n + s.length, 0)) + 16 * (input.refs?.length ?? 0)
}

export function createSwarmAdmission(options: { count: number; bytes: number; groupCount: number; groupBytes: number }) {
  let count = 0, bytes = 0
  const groups = new Map<string, { count: number; bytes: number }>()
  return async <T>(groupId: string, cost: number, fn: () => Promise<T>): Promise<T> => {
    const group = groups.get(groupId) ?? { count: 0, bytes: 0 }
    if (count >= options.count || bytes + cost > options.bytes || group.count >= options.groupCount || group.bytes + cost > options.groupBytes) {
      throw swarmError('swarm_overloaded', 'Swarm 待处理操作已达到条数或字节上限，请稍后重试', 429, { groupId })
    }
    count += 1; bytes += cost; group.count += 1; group.bytes += cost; groups.set(groupId, group)
    try { return await fn() }
    finally {
      count -= 1; bytes -= cost; group.count -= 1; group.bytes -= cost
      if (group.count === 0) groups.delete(groupId)
    }
  }
}
