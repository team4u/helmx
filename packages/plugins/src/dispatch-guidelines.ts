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

/** 「不阻塞对话」只在人类会话成立；此处一并定义后台结束回合与宿主自动投递的行为契约（自动化会话同步执行）。 */
export const BACKGROUND_DELEGATION_GUIDELINE =
  'Background non-blocking is a delegation reason only in human conversations (ownedBy="human"), where a delegated run starts in the background by default: ' +
  'continue any independent work, and when further progress depends on a background result, briefly update the user and end your turn — ' +
  'the host automatically delivers the result and wakes an idle conversation. Never keep a turn open by polling or blocking on a background task. ' +
  'Automated sessions (ownedBy="helmx") run subagent calls synchronously, so do not delegate to keep the conversation responsive.'

/**
 * 后台 running 句柄的 model-facing 提示：返回的是「已启动」而非「已完成」。
 * 为什么不能只写「不要轮询」：只禁止轮询却不点明可结束回合与自动唤醒，模型会在回合内继续寻找其它阻塞等待原语。
 */
export const BACKGROUND_STARTED_INSTRUCTION =
  'Started, not completed: running in the background. ' +
  'Continue any independent work, or briefly update the user and end your turn when further progress depends on this result — ' +
  'the host will deliver the result automatically and wake an idle conversation. ' +
  'Do not poll or block this turn.'
