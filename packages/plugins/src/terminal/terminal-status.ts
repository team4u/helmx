import type { TerminalAgentSignalKind, TerminalProcessState } from './contracts.js'

const L = (en: string, zh: string) => ({ en, 'zh-CN': zh })

export const TERMINAL_STATUS = {
  offline: { bucket: 'attention', tone: 'idle', badge: 'warn', label: L('Offline', '离线') },
  error: { bucket: 'attention', tone: 'failed', badge: 'err', label: L('Error', '错误') },
  exited: { bucket: 'exited', tone: null, badge: undefined, label: L('Exited', '已退出') },
  'exit-ok': { bucket: 'unread', tone: 'done', badge: 'ok', label: L('Exited', '已退出') },
  'exit-failed': { bucket: 'attention', tone: 'failed', badge: 'err', label: L('Exited', '已退出') },
  starting: { bucket: 'running', tone: 'working', badge: 'accent', label: L('Starting', '启动中') },
  blocked: { bucket: 'attention', tone: 'blocked', badge: 'warn', label: L('Needs Attention', '待确认') },
  working: { bucket: 'running', tone: 'working', badge: 'accent', label: L('Working', '工作中') },
  done: { bucket: 'unread', tone: 'done', badge: 'ok', label: L('Done', '已完成') },
  idle: { bucket: 'idle', tone: null, badge: undefined, label: L('Idle', '就绪') },
} as const
export const TERMINAL_OFFLINE_DETAIL = L('Node offline', '节点离线')

type TerminalStatusFacts = {
  processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind
  unreadAttention: boolean
  exitCode?: number | null
}

export function resolveTerminalStatus({ processState, signalKind, unreadAttention, exitCode }: TerminalStatusFacts): keyof typeof TERMINAL_STATUS {
  switch (processState) {
    case 'offline':
    case 'error':
    case 'starting':
      return processState
    case 'exited':
      if (!unreadAttention) return 'exited'
      return exitCode != null && exitCode !== 0 ? 'exit-failed' : 'exit-ok'
    case 'running':
      if (signalKind === 'needs_attention') return 'blocked'
      if (signalKind === 'working') return 'working'
      return unreadAttention ? 'done' : 'idle'
  }
}
