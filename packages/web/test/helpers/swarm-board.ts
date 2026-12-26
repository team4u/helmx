export const T0 = 1_700_000_000_000

export const makeGroup = (o: Record<string, unknown> = {}) => ({
  id: 'grp-live', title: '协同审改组', objective: '零回归完成鉴权改造', coordinatorConversationId: 50,
  status: 'active' as const, activeWorkerCount: 2, headSeq: 3, createdAt: T0, updatedAt: T0 + 2000, ...o,
})
export const makeMember = <T extends Record<string, unknown>>(name: string, conversationId: number, o: T) => ({
  name, conversationId, profileId: 'coder', access: 'readwrite', isolation: 'inherit', nodeId: 'local',
  cwd: '/repo', lifecycle: 'active', readCursorSeq: 1, pendingWakeupSeq: 1, createdAt: 1000, liveState: 'working', ...o,
})
export const makePost = (seq: number, o: Record<string, unknown> = {}) => {
  const to = (o['to'] as string[] | undefined) ?? ['verifier']
  return { seq, groupId: 'grp-live', from: 'author', to, resolvedTargets: to, wake: true, kind: 'handoff', refs: [], body: `Post #${seq}`, createdAt: 1000 + seq * 100, ...o }
}
export const boardViewFixture = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  group: makeGroup(),
  headline: { text: 'author handoff #2 awaiting verifier', tone: 'info', kind: 'normal' },
  members: [
    makeMember('author', 51, { isolation: 'worktree', cwd: '/repo-wt/author', worktreeId: 'wt-author-1', lastPostSeq: 2, liveState: 'done', model: 'openai/gpt-5' }),
    makeMember('verifier', 52, { profileId: 'reviewer', access: 'readonly', pendingWakeupSeq: 2, model: 'anthropic/claude-sonnet-4-5' }),
  ],
  posts: [
    makePost(1, { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Implement token refresh in isolated worktree.' }),
    makePost(2, {
      refs: [1], body: 'Token refresh implemented, ready for review.', createdAt: 1500,
      worktreeSnapshot: { worktreeId: 'wt-author-1', branch: 'helmx/author', commitsAhead: 2, dirtyCount: 1, changedFilesPreview: ['src/auth.ts'] },
    }),
  ],
  activeWorkingMembers: ['verifier'],
  ...o,
})
