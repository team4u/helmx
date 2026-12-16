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

/**
 * 后台结算机制的唯一表述（后台启动提示、工具描述与参数描述共用）。
 * 为什么必须点明「结束回合」：模型在其它编排框架里学到的是「必须留在回合里才能收到结果」，
 * 只说「等待自动汇报」会让它去找等待原语（sleep、fs.watch 盯分支、轮询状态动作），
 * 而阻塞等待还会把本该在工具边界插入的汇报一并推迟。
 */
export const BACKGROUND_SETTLEMENT_RULE =
  'when the run settles, the harness wakes this conversation with the result as a new turn, so nothing is lost by ending the turn'

/** 后台成功句柄的 model-facing 提示：返回的是「已启动」而非「已完成」，当前回合应直接结束而不是等待。 */
export const BACKGROUND_STARTED_INSTRUCTION =
  'Started, not completed: this run keeps executing in the background after your turn ends. ' +
  'End your turn now — briefly tell the user what was dispatched (finish only independent work that does not need this result first), then stop; ' +
  `${BACKGROUND_SETTLEMENT_RULE}. ` +
  'Never sleep, watch files or git refs, loop on status actions, or call resume to wait for it — a blocking wait only delays the report.'
