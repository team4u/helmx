import { useWebLocale } from '../i18n/use-web-locale.js'

const zh = {
  greeting: (hour: number): string => hour < 5 ? '你好' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好',
  changesSummary: (pending: number, count: number) => `${pending} 条待答，共 ${count} 条变化`,
  questions: (n: number) => `有 ${n} 件事等你拿主意。`,
  updates: (n: number) => `有 ${n} 条新动态。`,
  quiet: '暂时没有新变化。',
  home: '我的助手', changes: '只看变化', recent: '最近动态', all: '查看全部',
  decide: '等你决定', attention: '需要处理', completed: '已完成', progress: '上次查看后', ongoing: '已看过的进展', following: '跟进中',
  phases: { active: '进行中', waiting: '等待中', review: '待验收', blocked: '受阻', paused: '已暂停', uncertain: '待核实' } as Record<string, string>,
  labels: { question: '等你决定', blocked: '待处理', error: '执行出错', done: '已完成', running: '进行中', following: '跟进中' },
  answer: '去回答', review: '去确认', handle: '去处理', original: '回到原文', open: '进入会话',
  details: '查看详情', collapse: '收起详情', read: '标为已读', recommended: '建议', directoryError: '无法加载项目目录',
}
const en: typeof zh = {
  greeting: hour => hour < 5 ? 'Hello' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening',
  changesSummary: (pending, count) => `${pending} pending, ${count} ${count === 1 ? 'change' : 'changes'} in total`,
  questions: n => n === 1 ? 'One decision is waiting for you.' : `${n} decisions are waiting for you.`,
  updates: n => n === 1 ? 'You have one new update.' : `You have ${n} new updates.`,
  quiet: 'No new updates.',
  home: 'My assistant', changes: 'Changes only', recent: 'Recent activity', all: 'View all',
  decide: 'Waiting for you', attention: 'Needs attention', completed: 'Completed', progress: 'Since your last visit', ongoing: 'Already seen', following: 'Following',
  phases: { active: 'In progress', waiting: 'Waiting', review: 'Awaiting review', blocked: 'Blocked', paused: 'Paused', uncertain: 'Needs verification' },
  labels: { question: 'Decision', blocked: 'Needs attention', error: 'Failed', done: 'Completed', running: 'In progress', following: 'Following' },
  answer: 'Answer', review: 'Review', handle: 'Review', original: 'View original', open: 'Open conversation',
  details: 'View details', collapse: 'Hide details', read: 'Mark as read', recommended: 'Recommended', directoryError: 'Could not load the project directory',
}

export function useActivityCopy() {
  const { locale } = useWebLocale()
  return locale === 'zh-CN' ? zh : en
}
