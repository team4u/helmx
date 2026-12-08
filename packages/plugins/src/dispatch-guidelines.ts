/**
 * 派工默认与门槛的单一来源（builtin:workflow 与 builtin:swarm 的每回合工具指引共用）。
 *
 * 为什么需要：技能手册按需加载，抵不过多个派工工具各自的无条件推荐；「默认自己做」与委派门槛
 * 必须留在每回合可见的 prompt.tools.guidelines 里，并在所有派工工具之间保持同一套规则，
 * 否则模型会在「subagent 说可以派、swarm 说直接做」之间摇摆。
 */

/** 默认当前回合直接处理；只有用户要求、并行收益或独立上下文成立时才委派；隔离工作树是工作区要求而非委派理由。 */
export const DIRECT_WORK_GUIDELINE =
  'Work directly in the current turn by default. Delegate only when the user explicitly asks for delegation or multi-agent collaboration, independent subtasks clearly benefit from parallel execution, or a fresh isolated context clearly improves the result (blind review, or unrelated code that would bloat this conversation); do not delegate just because a task is large, multi-step, or splittable. Needing an isolated worktree or branch is a workspace requirement, not a delegation reason: when a change must land in one, take a managed worktree for the current conversation itself (use its attach action if available and detach when done) instead of delegating merely to obtain a worktree.'

/** 「不阻塞对话」只在可后台自动回报的人类会话成立；自动化会话默认同步，不得误以为并发可用。 */
export const BACKGROUND_DELEGATION_GUIDELINE =
  'Background non-blocking is a delegation reason only in human conversations (ownedBy="human"), where a delegated run starts in the background and reports back automatically; automated sessions (ownedBy="helmx") run subagent calls synchronously, so do not delegate to keep the conversation responsive.'

/** 后台成功句柄的 model-facing 提示：返回的是「已启动」而非「已完成」，等待自动汇报，不要轮询。 */
export const BACKGROUND_STARTED_INSTRUCTION =
  'Started, not completed: this run is still executing. Do not poll or call resume; the result will be reported back to this conversation automatically when the run settles.'
