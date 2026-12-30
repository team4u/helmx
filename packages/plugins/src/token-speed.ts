/** builtin:token-speed: real-time decoding speed (tok/s) read-only composer status plugin. */
import { s, COMPOSER_STATUS_SLOT, type PluginDefinition } from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { sessionTelemetry } from './context-receipt/session.js'
import {
  DEFAULT_SLIDING_WINDOW_MS,
  DOC_WRITE_INTERVAL_MS,
  MAX_SLIDING_WINDOW_MS,
  MIN_SLIDING_WINDOW_MS,
  TOKEN_SPEED_DOC,
  TOKEN_SPEED_PLUGIN_ID,
  asConversationStreamEvent,
  type TokenSpeedStatus,
} from './token-speed/contracts.js'
import { ConversationTokenSpeedTracker } from './token-speed/tracker.js'

export { TOKEN_SPEED_PLUGIN_ID }

interface ConvState {
  tracker: ConversationTokenSpeedTracker
  check: () => void
  lastWriteAt?: number
  lastPublished?: TokenSpeedStatus | null
  timer?: ReturnType<typeof setTimeout>
  pending?: TokenSpeedStatus
}

export function createTokenSpeedPlugin(options?: { now?: () => number }): PluginDefinition {
  return {
    id: TOKEN_SPEED_PLUGIN_ID,
    name: { en: 'Token Speed', 'zh-CN': '解码速率' },
    description: {
      en: 'Live decoding speed (tok/s) in the composer status line, with the settled rate shown after a successful turn.',
      'zh-CN': '输入区状态行显示实时解码速率（tok/s），回合成功结算后显示该回合的速率。',
    },
    icon: 'gauge',
    version: '0.1.0',
    ...resolvePluginClientAssets(TOKEN_SPEED_PLUGIN_ID, 'token-speed', 'token_speed_plugin_client_missing'),
    definePlugin(ctx) {
      const clock = options?.now ?? Date.now
      ctx.configSchema(s.object({
        slidingWindowMs: s.optional(s.integer({
          default: DEFAULT_SLIDING_WINDOW_MS,
          minimum: MIN_SLIDING_WINDOW_MS,
          maximum: MAX_SLIDING_WINDOW_MS,
          'x-helmx': {
            title: { en: 'Sliding window (ms)', 'zh-CN': '滑动窗口（毫秒）' },
            description: { en: 'Time window for real-time speed (3000-15000 recommended for slow servers)', 'zh-CN': '实时速率时间窗口（慢服务器建议 3000-15000）' },
          },
        })),
      }))

      const states = new Map<number, ConvState>()
      const forget = (id: number) => {
        clearTimeout(states.get(id)?.timer)
        states.delete(id)
      }
      const speed = sessionTelemetry<TokenSpeedStatus>(ctx, TOKEN_SPEED_DOC, {
        id: 'speed-lifecycle', forget,
        clear() { for (const id of states.keys()) forget(id) },
        boundary(id) { speed.remove(id) },
      })

      const nowOf = (v: number): number => (Number.isFinite(v) && v >= 0 ? v : clock())
      const windowMsOf = (): number => {
        const raw = (ctx.getConfig() as { slidingWindowMs?: unknown }).slidingWindowMs
        return typeof raw === 'number' && Number.isFinite(raw)
          ? Math.min(MAX_SLIDING_WINDOW_MS, Math.max(MIN_SLIDING_WINDOW_MS, Math.round(raw)))
          : DEFAULT_SLIDING_WINDOW_MS
      }
      const stateOf = (id: number, check: () => void): ConvState => {
        const w = windowMsOf()
        let s = states.get(id)
        if (!s) {
          const previous = speed.read(id)
          s = { check, tracker: new ConversationTokenSpeedTracker({
            windowMs: w, minSpanMs: MIN_SLIDING_WINDOW_MS, priorRate: previous?.rate ?? previous?.previousRate,
          }) }
          states.set(id, s)
        } else s.tracker.setWindowMs(w)
        return s
      }
      const publish = (id: number, state: ConvState, status: TokenSpeedStatus | null, now: number, force = false): void => {
        const prev = state.lastPublished
        const elapsed = now - (state.lastWriteAt ?? -Infinity)
        if (!force && status && prev && prev.phase === status.phase &&
          Boolean(prev.rate) === Boolean(status.rate) && Boolean(prev.outputTokens) === Boolean(status.outputTokens) &&
          elapsed >= 0 && elapsed < DOC_WRITE_INTERVAL_MS) {
          state.pending = status
          if (state.timer === undefined) {
            state.timer = setTimeout(() => {
              const pending = state.pending
              if (!pending || states.get(id) !== state) return
              try {
                speed.observe(id, () => publish(id, state, pending, nowOf(clock()), true), state.check)
              } catch (error) {
                forget(id)
                console.warn('Token speed publication failed', ctx.host.redact(String(error)))
              }
            }, Math.max(1, DOC_WRITE_INTERVAL_MS - elapsed))
            state.timer.unref?.()
          }
          return
        }
        clearTimeout(state.timer)
        state.timer = state.pending = undefined
        state.lastPublished = status
        state.lastWriteAt = now
        if (!speed.write(id, status) && states.get(id) === state) states.delete(id)
      }

      speed.on('plugin.changed', () => {
        const w = windowMsOf()
        for (const [id, s] of states) {
          speed.observe(id, () => {
            if (!s.tracker.setWindowMs(w)) return
            const ref = s.pending ?? s.lastPublished
            const status = ref ? s.tracker.liveStatus(ref.updatedAt) : undefined
            if (ref && status) publish(id, s, status, ref.updatedAt, true)
          }, s.check)
        }
      })

      speed.on('conversation.stream', (raw) => {
        const ev = asConversationStreamEvent(raw)
        if (!ev) return
        const id = ev.conversationId
        speed.observe(id, check => {
          const now = nowOf(ev.at)
          const s = stateOf(id, check)
          s.tracker.observeStream(ev)
          const status = s.tracker.liveStatus(now)
          if (status) publish(id, s, status, now)
          else if (ev.kind === 'response_end' && s.lastPublished != null) publish(id, s, null, now)
        }, states.get(id)?.check)
      })

      ctx.hook.onTurnSettled((payload) => {
        const id = payload.conversation.id
        const interrupted = payload.outcome === 'failed' || payload.outcome === 'aborted'
        if (!interrupted && payload.conversation.status === 'working') return
        const s = states.get(id)
        if (!s) return
        speed.observe(id, () => {
          s.tracker.setWindowMs(windowMsOf())
          forget(id)
          const status = s.tracker.settle(nowOf(payload.settledAt), interrupted)
          if (status) speed.write(id, status)
          else speed.remove(id)
        }, s.check)
      })

      ctx.ui.slot({ id: 'token-speed-status', target: COMPOSER_STATUS_SLOT, order: 10, client: { module: 'index.tsx', export: 'TokenSpeedStatusBadge' } })
    },
  }
}
