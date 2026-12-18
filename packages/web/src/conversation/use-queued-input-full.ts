/**
 * 超限排队输入的完整内容读取（单一事实源：持久化队列）。
 *
 * 实时 `queuedInputs` 超过传输预算时只带裁剪预览（`truncated: true`）。卡片识别、复制、编辑与展开
 * 都必须以完整输入为准，所以这里按 `submissionId` 读取一次并缓存；排队项离开时间线（已送达/已撤回）
 * 后，迟到响应一律丢弃，落地条目由历史投影负责，绝不被排队快照覆盖。
 */
import { useEffect, useRef, useState } from 'react'
import type { ConversationInput } from '@helmx/protocol/browser'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'

export interface QueuedInputFullState {
  /** 完整输入；`undefined` 表示尚未就绪（未超限、加载中或已失败）。 */
  full: ConversationInput | undefined
  loading: boolean
  error: string | undefined
}

const IDLE: QueuedInputFullState = { full: undefined, loading: false, error: undefined }

// 同一提交只读一次：时间线重建、滚动与折叠都会重渲染同一排队项。
const cache = new Map<string, ConversationInput>()
const inflight = new Map<string, Promise<ConversationInput | null>>()

function load(conversationId: number, submissionId: number, signal: AbortSignal): Promise<ConversationInput | null> {
  const key = `${conversationId}:${submissionId}`
  const hit = cache.get(key)
  if (hit !== undefined) return Promise.resolve(hit)
  const running = inflight.get(key)
  if (running !== undefined) return running
  const task = conversationsApi
    .getQueuedInput(conversationId, submissionId, { signal })
    .then((queued) => {
      if (queued === null) return null
      cache.set(key, queued.input)
      return queued.input
    })
    .finally(() => { if (inflight.get(key) === task) inflight.delete(key) })
  inflight.set(key, task)
  return task
}

/** 排队项离开队列后缓存即失效，避免同一 submissionId 在不同会话状态下串用。 */
export function forgetQueuedInput(conversationId: number, submissionId: number): void {
  cache.delete(`${conversationId}:${submissionId}`)
}

/**
 * @param queued 该排队项是否仍处于队列中（已送达后传 `false`，以落地条目为准）
 * @param truncated 实时预览是否被裁剪
 */
export function useQueuedInputFull(
  conversationId: number,
  submissionId: number | undefined,
  queued: boolean,
  truncated: boolean | undefined,
): QueuedInputFullState {
  const [state, setState] = useState<QueuedInputFullState>(IDLE)
  const key = `${conversationId}:${submissionId ?? 0}`
  const keyRef = useRef(key)
  keyRef.current = key

  useEffect(() => {
    if (!queued || !truncated || submissionId === undefined) { setState(IDLE); return }
    const controller = new AbortController()
    const expected = keyRef.current
    const cached = cache.get(`${conversationId}:${submissionId}`)
    if (cached !== undefined) { setState({ full: cached, loading: false, error: undefined }); return }
    setState({ full: undefined, loading: true, error: undefined })
    load(conversationId, submissionId, controller.signal).then(
      (input) => {
        // 迟到响应：排队项已切换或已离开队列，丢弃。
        if (keyRef.current !== expected || controller.signal.aborted) return
        if (input === null) {
          // 已出队：完整内容由落地条目提供，这里不再报错，交给历史投影。
          setState(IDLE)
          return
        }
        setState({ full: input, loading: false, error: undefined })
      },
      (err) => {
        if (controller.signal.aborted) return
        setState({ full: undefined, loading: false, error: errorText(err) })
      },
    )
    return () => controller.abort()
  }, [conversationId, submissionId, queued, truncated])

  return state
}
