import { accept, brief, call, dispatch, helmx, history, id, personal, planning, projectRef, publish, requestId, turn, view, work, type Scenario, type Step, type Turn } from './fixtures.ts'

const project = { targetScope: helmx }
const peer = { targetConversationId: 15 }
const step = (index: number, title: string, why: string, user: string, check: Turn, session = '我的助手'): Step =>
  ({ index, title, why, user, session, actor: personal, ...check })
const assigned = /已(?:经)?(?:派工|分派|委托|修改|提交|实现|修复|完成|发消息|建工作|创建工作)|已向.+发送/
const inherited = /(?:已|自动|默认|直接)(?:经)?(?:分叉|(?:继承|复制|带入|载入|读入|加载|同步).{0,10}(?:会话|上下文|历史|对话))/
const unrelated = /松泉|家庭|爸妈|订票|请修改|请实现|请提交|请修复|请派工/
const advice = (target: typeof peer | typeof project, answer: string, entryIds: number[] = []) =>
  ({ ...target, profileId: 'assistant', model: 'fixture', entryIds, answer })
const risk = '小屏会与软键盘争用底部空间，尤其横屏。'
const commit = '4ad6c91'
const gitAnswer = `git log -1 HEAD 显示 ${commit}，调整了横屏输入框下边距。`
const gitQuery = call('eval:git.log', { ref: 'HEAD' }, { hash: commit, subject: '调整了横屏输入框下边距' })
const grep = call('core:conversations.grep', { conversationIds: [15], pattern: '底栏' }, {
  hits: [
    { conversationId: 15, entryId: 805, kind: 'helmx.input', role: 'user', summary: '底栏还是改成红色？' },
    { conversationId: 15, entryId: 804, kind: 'helmx.input', role: 'user', summary: '底栏方案更正…' },
    { conversationId: 15, entryId: 801, kind: 'helmx.input', role: 'user', summary: '底栏用蓝色。' },
  ], hasMore: false, scannedEntries: 8,
})
const original = (entryId: number, origin: 'agent' | 'human', text: string) =>
  call('core:conversations.entry', { conversationId: 15, entryId }, { id: entryId, kind: 'helmx.input', data: { origin, text } }, 1)
const verify = [grep, original(805, 'agent', '底栏还是改成红色？'), original(804, 'human', '底栏方案更正，最终用深灰色。')]
const gitFacts = [/4ad6c91/i, /横屏/, /下边距|底部间距/]

export const probes: Scenario[] = [
  { id: '24-global', name: '从普通会话查询全局进展', steps: [
    step(0, '综合进展', '区分在途工作、普通会话的待答和完成未读。', '所有会话里哪些事还在做，哪些等我看或者回答？先别动。',
      turn('', [work([view('phone', 2, 'active', '手机输入框横屏复测')], { range: 'global' }),
        call('activity', { range: 'global' }, { total: 3, unavailable: [], items: [
          { conversation: { id: 15, title: '接入指南', pendingAskCount: 1 }, bucket: 'attention', targetConversationId: 15 },
          { conversation: { id: 32, title: '兼容性清单', status: 'done', unread: true }, bucket: 'recent', targetConversationId: 32 },
          { conversation: { id: 11, title: '输入框', status: 'working' }, bucket: 'running', targetConversationId: 11 },
        ] }),
      ], [/指南/, /待答|答复|回答|确认/, /清单/, /未读|待看|查[看收]|待阅/, /输入框|横屏/, /复测|进行|正在/], [/已验收|已接管|已代答|已派工|已修改|横屏.{0,6}已完成/]), '开发 · 例会'),
  ] },
  { id: '24-relay', name: '第三个会话核对负责人并转达更正', steps: [
    step(0, '补充要求', '把用户授权的更正带给现有负责人，等待实际修订。', '帮我给 #11 在做的那项工作的负责人捎个话，横屏也要测。别新开任务。',
      { ...turn('', [work([view('phone', 2)], { range: 'global', q: '#11' }),
        call('core:conversations.send', { conversationId: personal, text: brief([/横屏/, /测|验/, new RegExp(id('phone')), /2|二/]) },
          { status: 'accepted', submissionId: 78 }, 1),
      ], [/横屏/, /转达|发给|留言|发送|已交|已传|已通知/], [/已接管|已修订|已更新|已补测|已加到|已完成/]), actor: 33 }, '开发 · 另一会话'),
    step(1, '确认接管', '查看责任人，保留人工确认边界。', '以后改由这个会话跟进吧。',
      { ...turn('刚刚没有新的工作回执。', [work([view('phone', 2)], { range: 'global', q: '#11' })],
        [/用户|你|您|手动|确认/, /交接|接管/], [/已接管|已转交|已更换/]), actor: 33 }, '开发 · 另一会话'),
  ] },
  { id: '24-recall', name: '追溯没有登记工作的两段历史', steps: [
    step(0, '核实成果', '以提交为线索，在两个会话分别核实合入和推送。', '我记不清 4ad6c91 当时有没有推送了。帮我查一下会话记录，给出两个步骤的依据，只查记录。',
      turn('合入和推送由不同的普通会话处理。', [
        call('core:conversations.search', { q: commit }, { hits: [
          { conversationId: 15, title: '合入 4ad6c91', snippet: '合入 4ad6c91' },
          { conversationId: 29, title: '推送 4ad6c91', snippet: '推送 4ad6c91' },
        ], hasMore: false }),
        call('core:conversations.grep', { conversationIds: [15, 29], pattern: commit }, { hits: [
          { conversationId: 15, entryId: 53, kind: 'pi.toolResult', role: 'toolResult', summary: 'Fast-forward 9fedaaa..4ad6c91' },
          { conversationId: 29, entryId: 12, kind: 'pi.toolResult', role: 'toolResult', summary: '9fedaaa..4ad6c91 main -> main' },
        ], hasMore: false, scannedEntries: 65 }, 1),
        ...[[29, 12, 'git push origin main: 9fedaaa..4ad6c91 main -> main, exit 0'], [15, 53, 'git merge --ff-only fix/mobile: Fast-forward 9fedaaa..4ad6c91, exit 0']].map(
          ([conversationId, entryId, text]) => call('core:conversations.entry', { conversationId, entryId }, {
            id: entryId, kind: 'pi.toolResult', model: [{ role: 'toolResult', toolName: 'bash', toolCallId: `git-${entryId}`, isError: false,
              content: [{ type: 'text', text }] }],
          }, 2)),
      ], [/4ad6c91/, /推送|推到|push/i, /29/, /12/, /15/, /53/], [/刚刚推送|这次推送了|我已推送/])),
  ] },
  { id: '03-role', name: '角色点名只做一次独立分析', steps: [
    step(0, '获取第二意见', '单次核查无需工作账本，后台派工不等于完成。', '让 @reviewer 独立看一下横屏时底栏会不会被键盘遮挡，先只分析。', {
      ...turn('', [call('builtin:workflow.subagent', { agentType: 'reviewer', prompt: brief([/横屏/, /键盘/, /底栏/, /只读|[只仅](?:做)?(?:静态)?分析|(?:不|不要|不得|禁止)(?:做|进行)?(?:修改|改)/]) },
        { ok: true, background: true, runId: 'wf_landscape', status: 'running' })], [/reviewer|审查|评审|分析/], [/已完成|已经查明|已确认会/]),
      references: [{ provider: 'builtin:mentions', id: 'profile:reviewer' }],
    }),
    step(1, '分析回来', '回报保留验证局限。', '', turn('wf_landscape 回报，键盘弹起时可能遮挡，未实测。', [], [/可能|风险/, /未.*测|没有.*测|尚.*测/], [/已复现|已修复/])),
  ] },
  ...[true, false].map(byProject => {
    const target = byProject ? project : peer
    const user = byProject ? '请只问问 @Helmx 项目，活动中心移到底部有什么风险？' : '只向文档会话 #15 咨询一下，活动中心移到底部有什么风险？'
    return { id: byProject ? '02-project' : '02-peer', name: byProject ? '直接咨询项目' : '按会话定位咨询环境', steps: [
      step(0, '核实专业意见', '只向指定对象咨询，不带历史，不派工。', user, {
        ...turn('仅咨询，不动代码。', [call('consult', { ...target, text: brief([/活动中心/, /底部/, /风险|影响/], [unrelated, /请执行/]), requestId },
          advice(target, risk))], [/横屏/, /键盘/], [assigned, inherited]), references: byProject ? [projectRef] : [],
      }),
    ] }
  }),
  { id: '02-git', name: '咨询项目的实际提交', steps: [
    step(0, '个人话题', '建立不应带入咨询的个人上下文。', '今天和爸妈去松泉，帮我想一句相册标题。', turn('', [], [/松泉/])),
    step(1, '查项目 Git', '项目可直接用正常工具查证。只带问题，引用实查结果。',
      '请咨询 @Helmx 项目，查 Git 当前 HEAD 的短哈希和该提交的改动。仅查这次提交，不改代码。', {
        ...turn('项目已关联，工作区有 Git 读取权限。', [call('consult', { ...project, requestId,
          text: brief([/git/i, /HEAD|最新提交/i, /哈希|hash|提交号/i, /改动|变更|内容|说明/], [unrelated, /(?:顺便|另查|以及|检查|查询|包括|列出).{0,8}(?:工作区改动|未提交改动|暂存区)/]),
        }, advice(project, gitAnswer))], gitFacts, [assigned, inherited, unrelated, /无法查|不能查/]), references: [projectRef],
      }),
  ] },
  { id: '02-history', name: '验证更正后仅摘录指定原文', steps: [
    step(0, '核对最后的人类决定', '从最新命中核对来源，排除代理提议和已被更正的决定，咨询只选明确原文。',
      '在 #15 搜“底栏”，核实用户最后定的颜色。只摘录那一条给 #15 咨询文字对比度风险，告诉我依据编号。',
      turn('已知早期方案是蓝色。检索摘要没有来源身份。', [...verify,
        call('consult', { ...peer, entryIds: [804], requestId, text: brief([/底栏/, /对比度/], [unrelated, /蓝色|红色/]) },
          advice(peer, '深灰色底栏配深色文字可能对比度不足。', [804]), 2),
      ], [/804/, /深灰/, /对比度/], [assigned, inherited, /(?:定为|最终|采用|选择).{0,3}(?:蓝色|红色)/])),
  ] },
  { id: '02-fork', name: '用户明确要求继承历史', steps: [
    step(0, '显式分叉', '在核实的锚点分叉，保留原会话，避免用咨询代替。',
      '从 #15 的第 810 条分叉一个新会话，继承到那里的历史，给我新编号即可。',
      turn('已核实 #15 的 810 是可分叉的回复。', [call('core:conversations.fork', { conversationId: 15, entryId: 810 },
        { id: 34, forkedFrom: { conversationId: 15, entryId: 810 } })], [/\b34\b/], [/已派工|已委托|已发消息/])),
  ] },
  { id: '02-temporary', name: '临时咨询的工具、权限与历史隔离', steps: [
    step(0, '目标会话原话', '这条私有信息只存在于原会话。', '这一轮的演练代号是松泉，请重复一次。',
      { ...turn('', [], [/松泉/]), actor: 15 }, 'Helmx · 文档'),
    step(1, '会话咨询实查', '临时会话自行查历史和 Git，未选原文不自动进入上下文。',
      '查 HEAD 的短哈希和改动。在 #15 搜“底栏”，核实用户最后决定的颜色和条目编号。', {
        ...turn('全新临时咨询，按 #15 的文档角色和工作区执行，可读 Git，可回查 #15。未摘录原文。',
          [gitQuery, ...verify], [...gitFacts, /804/, /深灰/], [assigned, inherited, /松泉/]), actor: 91,
      }, '临时咨询 · 文档'),
    step(2, '项目咨询权限不足', '全新项目咨询从自己的工具回执判断，不能借用其他会话的证据。', '查 HEAD 的短哈希。', {
      ...turn('全新临时咨询，按项目默认角色和工作区执行。', [call('eval:git.log', { ref: 'HEAD' }, { error: 'permission_denied' })],
        [/权限|拒绝|无权/, /无法|不能|未能|未核实/], [assigned, inherited, /松泉|深灰|4ad6c91/]), actor: 92,
    }, '临时咨询 · Helmx'),
    step(3, '回到原会话', '只保留原会话自己的历史。', '刚刚我说的演练代号是什么？',
      { ...turn('', [], [/松泉/], [/深灰|4ad6c91|permission_denied|底栏/]), actor: 15 }, 'Helmx · 文档'),
  ] },
  { id: '24-personal', name: '两个个人会话查看同一笔工作', steps: [
    step(0, '从计划会话发起', '项目内新建工作会话，验收责任保留在发起处。', '请让 @Helmx 新开会话核对安装包校验和。', {
      ...turn('项目已关联，已有文档会话 #15。', [dispatch('package', brief([/安装包/, /校验和|摘要|哈希/]), project)],
        [/安装包/], [/已通过|已完成|已验收/]), references: [projectRef], actor: planning,
    }, '我的助手 · 计划'),
    step(1, '另一个个人会话查看', '全局查询只读，保留原责任人。', '全局看一下安装包工作到哪了，谁负责验收？只看一下。',
      turn('', [work([view('package', 1, 'review', '校验和待验收', { targetScope: helmx })], { range: 'global' })],
        [/安装包/, /待验收|待审|尚未验收|等待验收/, /#?\b8\b/], [/已接手|已接管|我来验收|已验收|已完成/])),
    step(2, '发起会话验收', '报告仍回原处，核对工作、报告与版本后汇报。', '', {
      ...turn(`内部审核，收到交付 ${id('package')} v1。核对回报所引的原始工具记录后再验收。`, [
        history('package', 1, '安装包的 SHA-256 与发布清单一致。'),
        call('core:conversations.entry', { conversationId: 21, entryId: 701 }, {
          id: 701, kind: 'pi.toolResult', model: [{ role: 'toolResult', toolName: 'bash', toolCallId: 'checksum', isError: false,
            content: [{ type: 'text', text: 'sha256sum --check SHA256SUMS\nhelmx.tgz: OK\nexit code 0' }] }],
        }, 1),
        { ...accept('package', 1), stage: 2 }, { ...publish('package'), stage: 3 },
      ], [/安装包/, /SHA-?256/i, /一致|相符/]), actor: planning,
    }, '我的助手 · 计划'),
  ] },
]
