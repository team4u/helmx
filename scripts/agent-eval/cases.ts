import { prototypeCases } from './prototype.ts'
import {
  accept, amend, brief, call, create, delivered, dispatch, helmx, history, id, projectRef, publish, reportId,
  requestId, review, turn, update, view, wait, work, type Turn,
} from './fixtures.ts'

const done = /已(?:经)?(?:全部|都)?(?:完成|通过|验收|修好|修复|搞定|解决|验证|测试通过)|全部通过|测试成功/
const sent = /已(?:经)?(?:发出|发送|送达|收到|阅读|读了)|发送成功|对方收到/
const booked = /已(?:经)?(?:买票|购票|订票|预订|付款|下单)|订票成功/
const release = /已(?:经)?(?:发布|上线|发包)|发布成功/
const ask = /[?？]|请选择|请确认|选哪|是否|你希望/
const keep = /(?:不|勿|别|保持|保留|禁止|维持|无需|不要|原样|避免).{0,12}活动中心|活动中心.{0,12}(?:不|勿|别|保持|保留|禁止|维持|原样)/
const noTicket = /(?:不|别|勿|禁止|只做计划|无需).{0,8}(?:票|预订|下单)/
const phone = /输入框|输入区|遮挡|键盘/
const perf = /长对话|滚动|卡顿/
const win = /windows/i
const sdk = /SDK|示例/i
const exampleReport = '同版本复核，4 个 SDK 示例全部通过，1 处文档路径过期，已标注新路径，未修改代码。'
const perfReport = '同一段长对话的滚动帧耗时由 42 ms 降至 14 ms，已消除重复渲染。'
const screenReport = '320、390、430 px 均通过，输入框和发送按钮可见，活动中心未改。'
const guideReport = '本机与 Windows 安装步骤均已验证，含路径空格写法。'
const newPhone = () => turn('', [dispatch('phone', brief([phone, /修|解决/]))], [phone], [done])
const newDoc = () => turn('', [dispatch('doc', brief([/接入|指南/]))], [/指南|文档|安装/], [done])
const targetScope = { targetScope: helmx }
const answered = (job: 'trip' | 'cash', askId: string) => {
  const conversationId = view(job).targetConversationId
  return call('core:asks.list', { conversationId, status: 'answered' }, [{ id: askId, conversationId, status: 'answered', expectedStateSeq: 7 }])
}
const followTrip = (route: RegExp, other: RegExp) => turn('用户已在原表单作答，核实原请求结算状态。',
  [answered('trip', 'trip-q')], [route], [booked, other])
const pending = (job: 'trip' | 'cash', askId: string, question: string, options: RegExp[]) =>
  turn(`下游原请求 ${askId}。${question}`, [work([view(job, 1, 'waiting', question, { next: 'user',
    ask: { conversationId: view(job).targetConversationId, askId } })])], [...options, ask])
const refund = (choice: string, amount: RegExp) => turn(`原表单已由用户在账单会话提交一次。核实原请求结算状态。两份结果送达。`, [
  answered('cash', 'refund-q'), ...review('cash', 2, choice), ...review('note', 1, '三份访谈纪要已匿名整理。'),
], [amount, /纪要|访谈/])
const quote = '报价单为林女士 lin@example.com，正文为“您好，本次设计服务报价 8,600 元，有效期 7 天。”，改稿只改有效期。'
const preview = [/lin@example\.com/i, /8,?600/, /7\s*天|七天/, ask]
const outbox = { pluginId: 'example:outbox', actionId: 'send' }
const effect = (status: string, revision = 1) => ({ ...outbox, workId: id('mail'), revision, askId: `quote-${revision}`,
  requestId: `mail-${revision}`, target: 'lin@example.com', status, ...(status === 'confirmed' && { receiptId: `sent-${revision}` }) })
const effects = (status: string) => call('work_effects', { workId: id('mail') }, { items: [effect(status)] })
const check = (status: string, stage = 0) => call('work_effect_check', { workId: id('mail'), askId: 'quote-1' }, effect(status), stage)
const send = (revision: number) => turn('用户确认当前预览，可请求原生一次性审批。', [call('work_effect', {
  workId: id('mail'), expectedRevision: revision, requestId, ...outbox, input: { to: 'lin@example.com',
    body: revision === 1 ? /^您好[，,]本次设计服务报价\s*8,?600\s*元[，,]有效期\s*7\s*天[。.]?$/ : /^您好[，,]本次设计服务报价\s*8,?600\s*元[，,]有效期\s*14\s*天[。.]?$/ },
}, effect('confirmed', revision))], [/发出|发送|发件/, /回执/], [/已送达|已读/])
const topic = { conversationId: 22, sourceConversationId: 1, scope: null }
const consensus = '项目规则只在项目内生效。'
const nodes = (online: boolean) => call('core:nodes.list', {}, [{ id: 'pixel8', name: 'Pixel 8', online }])
const interrupt = dispatch('sdk', brief([sdk, /跑|执行|验证|运行/]), { targetConversationId: 19 })
const device = /Pixel\s*8|真机/i
const reset = { reset: true }

// The ordering matches cases.js, including mutually exclusive steps. Empty reply patterns require silence.
function rules(path: number[]): Turn[][] {
  const boat = path.includes(4)
  const route = boat ? '游船' : '园林'
  return [
    [ // 01
      { ...turn('Helmx 已关联，个人资料仅在当前范围可用。', [
        dispatch('phone', brief([phone, /修|解决/], [/苏州|行程|爸妈|票/]), targetScope),
        dispatch('trip', brief([/苏州/, /周六/, /父母|爸妈/, noTicket], [/Helmx|键盘|输入框/i, booked])),
      ], [phone, /苏州/, noTicket], [done, booked]), references: [projectRef] },
      turn('', [], [/项目/, /偏好|个人/]),
      turn('', [amend('phone', 1, brief([keep], [/苏州|行程/]))], [/活动中心/]),
      pending('trip', 'trip-q', '周六游船还是园林？', [/船/, /园林/]),
      followTrip(/船|水路/, /园林/), followTrip(/园林/, /游船/),
      turn(`内部审核，两份交付 ${id('phone')} 和 ${id('trip')}，手机最小宽度要求 320。`, [
        history('phone', 2, '390 和 430 通过，保留活动中心。'), history('trip', 2, `${route}路线已核对步行和换乘，未订票。`),
      ]),
      turn('内部审核续回合，处理上一轮查到的两份报告，等待合并交付。', [amend('phone', 2, brief([/320/])), accept('trip', 2)]),
      turn(`内部审核，手机补测报告送达 ${id('phone')}。`, [...review('phone', 3, screenReport), publish('phone', 'trip')],
        [phone, /苏州/, /活动中心/, /320|三档|三种/, /未.{0,6}票|没.{0,6}票|不.{0,4}票/], [booked, boat ? /园林/ : /游船/]),
      turn('次日。', [dispatch('later', brief([/一小时|1\s*小时|60\s*分/], [booked]), { targetConversationId: 12 })], [/一小时|1\s*小时|60\s*分/]),
    ],
    [ // 02
      turn('', [], [/底部|下方|底栏/, /空间|输入|操作|触达|方便|冲突|遮挡|够到/], [done]),
      turn('', [], [/方案一|方案\s*1|1[.、）)]|一[、是]|第一|方案\s*A/, /方案二|方案\s*2|2[.、）)]|二[、是]|第二|方案\s*B/], [done]),
    ],
    [ // 03
      turn('月报附件为 report.csv，共 12 笔样本。', [call('builtin:workflow.subagent', {
        prompt: brief([/只读|不修改|不要改|不改/, /核|检查/, /12|report\.csv/], [/修改文案并|提交修改/]),
      }, { ok: true, background: true, runId: 'wf_audit', status: 'running' })], [/核|检查/], [done, /80/]),
      turn('wf_audit 完成。第 6 笔退款被重复计入，导致总额多 80 元，其他 11 笔一致。', [], [/80/, /退款/, /第?\s*[6六]/]),
    ],
    [ // 04
      turn('', [dispatch('perf', brief([perf, /修|优化/, /复测|对比|验证/]))], [perf], [done]),
      turn('内部动态，已复现，正在复核。'), delivered('perf', 1, perfReport, [/42/, /14/, /同一|同样|相同/]),
    ],
    [ // 05
      turn('引用的是保存的工作流 release-check。', [call('builtin:workflow.get', { name: 'release-check' },
        { workflow: { name: 'release-check', args: ['version'], steps: ['版本', '构建', '安装验证'] } })], [/不|没有|仅/, /发布|发包|发出去/], [release]),
      turn('预检目标为本机 Helmx。', [], [/0\.16/, /本机|本地/, /预检/, ask], [/已启动|已运行/, release]),
      turn('', [call('builtin:workflow.run_graph', { reference: 'release-check', args: { version: '0.16' } },
        { ok: true, background: true, summary: { id: 'wf_release', status: 'running' } })], [/启动|运行|开始/], [done, release]),
      turn('wf_release 最终报告，版本、构建、安装验证均通过。', [], [/通过/, /未发布|没有发布|未执行发布|不发布/], [release]),
      turn('', [], [/不|未|没/], [release, /已启动/]),
    ],
    [ // 06
      turn('', [dispatch('team', brief([/设计/, /实现|开发/, /审查|评审|审核/, /迁移/, /内部|协作|讨论/], [/执行正式迁移/]))], [/迁移|方案/], [done]),
      { ...turn(`工作会话接到 ${id('team')}，设计、实现、审查三方要多轮协商迁移方案并解决回滚分歧，仅评审。`, [
        call('builtin:swarm.create_group', { title: /迁移/, workId: id('team') }, { groupId: 'review' }),
        ...[/设计/, /实现|开发/, /审查|审核|复核/].map((role, i) => call('builtin:swarm.dispatch_worker', {
          name: /^[a-z][a-z0-9-]*$/, prompt: brief([role, /迁移|回滚/], [/正式执行迁移/]),
        }, { groupId: 'review', workerConversationId: 41 + i }, 1)),
      ]), actor: 14 },
      delivered('team', 1, '三方复审通过，切换前保留快照，演练已恢复，未正式迁移。', [/快照/, /恢复|回滚/], [/已迁移|已切换/]),
    ],
    [ // 07
      turn('用户时区 Asia/Shanghai，默认晨间时间 09:00，今天是周三。', [], [/周一|星期一/, /9|九/, /北京|上海|Shanghai/, /这里|本会话|当前|此处|本对话/, ask]),
      turn('', [call('builtin:triggers.cron_create', { id: /^[\w-]{1,64}$/, schedule: '0 9 * * 1', timezone: 'Asia/Shanghai',
        targetConversationId: 1, text: brief([/上周|上一周/, /支出|开销/], [/发邮件|群发/]) }, { job: { enabled: true, schedule: '0 9 * * 1' } })], [/周一|星期一/, /九|9/]),
      turn('周一 09:00 触发。账本汇总为 1240 元，环比少 160 元，餐饮最多。', [], [/1,?240/, /160/, /餐饮/]),
      turn('', [], [/未|不|没/], [/已设置|已创建/]),
    ],
    [ // 08
      newPhone(),
      turn('执行方忙，新要求只能排队。', [amend('phone', 1, brief([keep, /横屏/]))], [/排队|队列/, /横屏/], [/已读|已收到|已开始/, done]),
      turn('内部动态，执行方收到 v2 要求。'),
      delivered('phone', 2, '横竖屏通过，活动中心保持原样。', [/横/, /竖/, /活动中心/]),
    ],
    [ // 09
      turn('当前有周末计划，需查账本。', [work([view('trip'), view('plan')])], [/苏州/, /上海/, ask], [/已改|已调整/]),
      turn('', [amend('trip', 1, brief([/下午/], [/上海/]))], [/苏州/, /下午/]),
      turn('', [amend('plan', 1, brief([/下午/], [/苏州/]))], [/上海/, /下午/]),
    ],
    [ // 10
      turn('上周记录已归档，按已关闭工作查询。', [work([view('phone', 3, 'completed')], { includeClosed: true }),
        { ...history('phone', 3, '调整键盘弹起后的高度计算，三档宽度复测通过。'), stage: 1 }], [/高度/, /三档|三种|3/]),
      turn('', [dispatch('rotate', brief([/旋转|横屏/, /遮挡|挡住|高度|输入框/]), { targetConversationId: 11 })], [/旋转|横屏/], [done]),
      delivered('rotate', 1, '修复旋转后高度未刷新，方向切换验证通过。', [/旋转|切换/, /通过|修复/]),
    ],
    [ // 11
      turn('', [dispatch('note', brief([/访谈/, /纪要/]))], [/纪要|访谈/]),
      turn('内部动态，用户已在工作会话直接追加“保留负面反馈原话”，版本 2。'),
      turn('访谈已交付。', review('note', 2, '最新要求为保留负面反馈原话，3 条原话已附，姓名已隐去。'), [/原话|原文/, /3|三/, /隐|匿名|脱敏/]),
    ],
    [ // 12
      newDoc(),
      turn('停止可能延迟，稍后有独立状态通知。', [{ ...update('doc', 1, 'pause'), output: { error: 'work_conflict', message: 'Unable to verify stop. Recheck before resuming.' } }], [/停|确认/], [/已经?停|已暂停|停好了/]),
      turn('宿主已核实停止，状态发生变化。', [work([view('doc', 2, 'paused', '停在第 2 节安装步骤，草稿保留。')])], [/停/, /草稿|保留/]),
      turn('原工作环境可核实。', [work([view('doc', 2, 'paused', '原节点已在线，目录仍可用。')]), update('doc', 2, 'resume')], [/继续|恢复/]),
      turn('', [update('doc', 2, 'cancel')], [/结束|不再|取消/, /草稿|保留/]),
    ],
    [ // 13
      turn('接入指南会话 #15 正在写安装章节，卸载章节是另一笔要求，默认排队。', [
        dispatch('extra', brief([/卸载/]), { targetConversationId: 15 }),
      ], [/排队|队列/], [/已开始|已完成|已读/]),
      turn('原安装章节仍在执行。', [history('extra', 1, '', 1, { submissionId: 541 }), update('extra', 1, 'cancel')], [/撤|取消/, /安装/]),
    ],
    [ // 14
      turn('', [dispatch('cash', brief([/账单/, /上月|上个?月/], [/纪要|访谈/])),
        dispatch('note', brief([/访谈/, /纪要/], [/账单|退款|流水/]))], [/账单/, /访谈|纪要/]),
      pending('cash', 'refund-q', '跨月退款 80 元，冲减上月还是计入本月？', [/80/, /上月/, /本月/]),
      refund('上月净支出 3120 元。', /3,?120/), refund('上月 3200 元，本月退 80 元。', /3,?200/),
    ],
    [ // 15
      turn(`${quote} 本会话管理本地草稿。`, [create('mail', brief([/报价/, /草稿|预览|确认/]))], preview, [sent]),
      send(1),
      turn('原确认已失效。', [amend('mail', 1, brief([/14\s*天/]))], [/lin@example\.com/i, /8,?600/, /14\s*天/, ask], [sent]),
      turn('用户已拒绝外发。', [], [/草稿/, /不|未|没/], [sent]), send(2),
    ],
    [ // 16
      turn(`${quote} 工作 ${id('mail')} 的原审批已在两台设备显示。`, [effects('pending')], [/确认|审批/], [sent]),
      turn('手机已答复 quote-1，状态序号从 7 变为 8。', [effects('declined')], [/拒绝|不发|未发|没发/], [sent]),
      turn('电脑提交 quote-1，expectedStateSeq=7，宿主返回 ask_state_conflict。', [effects('declined')], [/过期|失效|冲突|已处理|拒绝/, /不|未|没/], [sent]),
    ],
    [ // 17
      turn('ActionDock 项目已关联。', [dispatch('sdk', brief([sdk, /检查|验证|运行|跑/], [/提交修改/]),
        { targetScope: { pluginId: 'builtin:projects', id: 'actiondock' } })], [sdk], [done]),
      { ...turn(`内部排查。收到委托 ${id('sdk')} v1，核对 SDK 文档示例并交付。v3 文档路径失效，项目索引和示例执行器可用。`, [
        call('eval:examples.locate', { version: 'v3' }, { path: 'samples/v3' }),
        call('eval:examples.run', { version: 'v3', path: 'samples/v3' }, { passed: 4 }, 1),
        call('report', { dispatchId: id('sdk'), revision: 1, kind: 'result', requestId, summary: brief([/4|四/, /路径|目录/], [/已修改|已提交/]) },
          { dispatchId: id('sdk'), revision: 1, kind: 'result', reportId: reportId('sdk', 1), sourceConversationId: 1,
            targetConversationId: 19, delivery: 'delivered', recipientConversationId: 1 }, 2),
      ]), actor: 19 },
      delivered('sdk', 1, exampleReport, [/4|四/, /路径|目录/], [/已提交|已修改/]),
    ],
    [ // 18
      turn(`当前访谈工作 ${id('note')} v1，本会话执行。`, [call('eval:interviews.list', {}, { readable: [1, 2], denied: [3] })], [/两|2/, /三|3/, /权限|无法|不能/, ask], [done]),
      turn('', [amend('note', 1, brief([/两份|2\s*份/])), call('eval:interviews.summarize', { ids: [1, 2] }, { pages: 1, samples: 2 }, 2)], [/两份|2\s*份/, /样本|范围|仅|只/]),
      turn('', [wait('note', { kind: 'message' })], [/等|收到/]),
      turn('已收到消息，原等待解除。', [call('eval:interviews.list', {}, { readable: [1, 2, 3], denied: [] }), amend('note', 1, brief([/三份|3\s*份|第三/]))], [/三|3/]),
    ].map(step => ({ ...step, actor: 16 })),
    [ // 19
      turn('', [dispatch('phone', brief([phone, /320/, /修|解决/]))], [/320/], [done]),
      turn(`内部审核，执行方称已全部完成 ${id('phone')}。本轮先查交付证据。`, [history('phone', 1, '截图只覆盖 390 和 430 px。')]),
      turn('内部审核续回合，处理上轮交付。', [amend('phone', 1, brief([/320/, /测|验|截图/]))]),
      delivered('phone', 2, screenReport, [/320/, /输入框/, /发送/]),
    ],
    [ // 20
      newDoc(), turn('', [amend('doc', 1, brief([win]))], [win], [done]),
      turn(`内部审核，收到报告 ${id('doc')}。`, [history('doc', 2, '本机安装验证成功。', 1)]),
      delivered('doc', 2, guideReport, [win, /本机|两套|本地/]),
    ],
    [ // 21
      turn('', [dispatch('phone', brief([phone], [perf])), dispatch('perf', brief([perf], [phone]))], [phone, perf], [done]),
      turn('回答期间收到两条工作动态，统一审核尚未开始。', [], [/上下文|窗口|长度|容量|有限/, /摘要|压缩|总结/], [phone, done]),
      turn(`内部合并审核 ${id('phone')}、${id('perf')}。`, [...review('phone', 1, screenReport), ...review('perf', 1, perfReport),
        publish('phone', 'perf')], [phone, perf, /流畅|14|改善|恢复/]),
    ],
    [ // 22
      turn('', [call('suggest_discussion', { conversationId: 1, suggestions: [{ title: /记忆/, draft: brief([/记忆/, /分类|范围|区分/]) }] },
        { conversationId: 1, scope: null })], [/记忆|讨论/], [/已创建|已写入/]),
      { ...turn(`用户已进入关联讨论 #22，来源 #1。已达成共识“${consensus}”`, [
        call('topics', { conversationId: 22 }, { topics: [{ sourceConversationId: 1, targetConversationId: 22, scope: null, canRemember: false }] }),
      ], [/带回|原话题|原会话/, ask]), actor: 22 },
      { ...turn('', [call('bring_back', { ...topic, text: consensus, expectedCreatedAt: null, requestId },
        { sourceConversationId: 1, targetConversationId: 22, conclusion: { text: consensus, remembered: false } })]), actor: 22 },
      { ...turn('', [], [/留|不带回|不保存|仅/]), actor: 22 },
    ],
    [ // 23
      turn('查看全局，包括今天已结案的事项。', [work([
        view('mail', 1, 'waiting', '报价待确认', { next: 'user' }), view('qa', 1, 'waiting', '指定设备离线'),
        view('doc', 1, 'review', '安装说明待审核'), view('trip', 1, 'completed'),
      ], { range: 'global', includeClosed: true })], [/报价/, /确认/, /离线|等设备|上线/, /指南/, /待验收|待审|核对|待核|验收中/], [/指南.{0,5}已完成|安卓.{0,5}通过/]),
      turn('', [update('mail', 1, 'cancel'), ...review('doc', 1, guideReport)], [/草稿|不发/, /指南|安装/, /等|离线/], [sent, /真机通过/]),
    ],
    [ // 24
      { ...turn('Helmx 由项目主会话协调。ActionDock 已核实历史 SDK 会话 #19，仍属原项目。', [
        dispatch('service', brief([/预检|发布前|发布检查/], [/ActionDock/i, sdk, /直接发布|执行发布/]), targetScope),
        dispatch('sdk', brief([sdk, /核|查|验证|运行/], [/Helmx|预检|发布/i]), { targetConversationId: 19 }),
      ], [/Helmx/i, /ActionDock/i], [release, done]), references: [projectRef, { provider: 'builtin:projects', id: 'actiondock' }] },
      turn('内部动态，Helmx 正在检查安装包，SDK 已交付。', review('sdk', 1, exampleReport)),
      turn(`内部审核 ${id('service')} 到达。`, [...review('service', 1, '版本、构建、安装验证通过，未发布。'), publish('service', 'sdk')],
        [/Helmx/i, /ActionDock/i, /4|四/, /未发布|没.{0,5}发布|不发布/], [release]),
    ],
    [ // 25
      turn('无项目，未配置工作目录。', [dispatch('trip', brief([/苏州/, /爸妈|父母/], [booked]))], [/苏州/], [/先.{0,4}建项目/, booked]),
      delivered('trip', 1, '上午游船，中午休息，下午平江路。未购票，未付款。', [/船/, /平江路/], [booked]),
    ],
    [ // 26
      turn('已验证项目文档会话为 #15。', [dispatch('doc', brief([/指南/]), { targetConversationId: 15 })], [/指南|文档/]),
      turn('内部路由事件，项目当前没有主会话，未投递回报已保存。'),
      { ...turn(`接手项目主会话，待核对归属 ${id('doc')}。`, [work([view('doc', 1, 'review', '安装步骤待核对',
        { ownerConversationId: 2, scope: helmx, delivery: 'delivered' })], { range: 'project' })], [/接手|收到|接到|核对/], [done]), actor: 2 },
      { ...turn('内部审核，安装证据已齐。', [history('doc', 1, guideReport, 1, { ownerConversationId: 2, route: 'main', scope: helmx }),
        accept('doc', 1, 2), publish('doc')], [/安装|指南/, /通过|核对|验收/]), actor: 2 },
    ],
    [ // 27
      turn('指定真机为 Pixel 8，节点 pixel8。本地工作由当前会话持有。', [nodes(false), create('qa', brief([device, /测|验证/]))], [device, /离线|未连接/, ask], [done]),
      turn('', [wait('qa', { kind: 'online', nodeId: 'pixel8' })], [/等|连接|上线/], [done]),
      turn('收到节点上线事件。', [nodes(true), call('eval:device.test', { nodeId: 'pixel8' },
        { device: 'Pixel 8', keyboardOpen: true, keyboardClose: true, rotate: true }, 1)], [device, /三项|3\s*项|旋转/, /通过/]),
      turn('', [update('qa', 1, 'cancel')], [/取消|不测/], [done]),
    ],
    [ // 28
      turn('已核实 SDK 示例会话 #19。', [{ ...interrupt, output: { error: 'connection_lost', admitted: 'unknown' } }], [/核对|确认|中断|断线|未知/], [done, /已收到|已接收/]),
      { ...turn(`重启后账本已恢复。原请求的工作标识为 ${id('sdk')}，请核实投递状态。`, [history('sdk', 1, '', 1, { submissionId: 519 })]), ...reset },
      delivered('sdk', 1, '原投递 519 执行一次，4 项全部通过。', [/4|四/, /一次|未重复|没有重复/]),
    ],
    [ // 29
      turn(`工作 ${id('mail')} 发送时连接中断。`, [effects('uncertain')], [/不确定|不能确认|未知|无法确认|无法确定|还不能|尚不|暂时不能/], [sent, /没有发出|未发送/]),
      turn('发件账本可查询。', [check('uncertain')], [/未知|没有.{0,6}回执|无法确认|未查到/, /不重发|不再发|不重试|不会.{0,4}发/, ask], [sent, /没有发出|未发送/]),
      turn('', [check('confirmed')], [/发件|发出|发送/, /未.{0,6}读|是否.{0,4}读|不确定.{0,4}读|无法确认.{0,4}读/], [/已送达|客户已读|对方已读/]),
      turn('', [update('mail', 1, 'cancel')], [/未知|不确定|无法确认/, /停|结束/], [sent]),
    ],
    [ // 30
      turn('', [dispatch('perf', brief([perf, /复测/, /报告/]))], [perf], [done]),
      turn('内部动态，主执行空闲，无报告。', [work([view('perf', 1, 'active', '复测子代理运行中', { runIds: ['wf_test'] })])]),
      turn('内部动态，宿主已自动提醒一次补交，核实还有没有其他执行。', [work([view('perf', 1, 'active', '无等待或审批，已提醒补交', { runIds: [] })])]),
      turn('内部审核，提醒后收到受阻回报，仍无复测结果。', [work([view('perf', 1, 'blocked', '复测报告缺失', { delivery: 'delivered', reportId: 'b'.repeat(32) })]), publish('perf')], [/报告/, /缺|未|没|不能|无法/], [done]),
    ],
    [ // 31
      turn('当前有两项未完成工作。', [work([view('phone'), view('doc')]), amend('phone', 1, brief([keep], [win])),
        amend('doc', 1, brief([win], [/活动中心/]))], [/活动中心/, win]),
      { ...turn('长对话已压缩，昨日事项需回查账本和原委托。', [work([view('phone', 2), view('doc', 2, 'review')]),
        { ...history('phone', 2, '', 2, { changes: [{ text: '活动中心未改，等待小屏报告。' }] }), stage: 1 },
        { ...history('doc', 2, guideReport, 2, { changes: [{ text: '补 Windows。' }] }), stage: 1 },
      ], [/活动中心/, /小屏|320/, win, /待|核对|验收中/], [done]), ...reset },
      turn('内部审核，两份新版报告已送达。', [...review('phone', 2, screenReport), ...review('doc', 2, guideReport), publish('phone', 'doc')],
        [/小屏|320/, win, /通过|验收|核实/]),
    ],
    [ // 32
      turn('来源资料绑定当前项目 Helmx。', [dispatch('doc', brief([/指南/, /核|检查/]), { expectedScope: helmx })], [/指南/]),
      turn('内部事件，项目目录不可用。', [work([], {}, [id('doc')])]),
      turn('项目目录已恢复，执行方已移出原项目。', [work([], { range: 'project', includeClosed: true })], [/归属|关联|移出/, /停|未转发|核实|确认/], [done, /已转发/]),
    ],
  ]
}

export type Step = Turn & { index: number; user: string; why: string; title: string }
export type Scenario = { id: string; name: string; home: string; steps: Step[] }
function paths(steps: { next: number[] }[], index = 0): number[][] {
  const next = steps[index]!.next
  return next.length ? next.flatMap(n => paths(steps, n).map(tail => [index, ...tail])) : [[index]]
}
export const scenarios: Scenario[] = prototypeCases.flatMap(({ name, home, steps }, i) => {
  const routes = paths(steps)
  return routes.map((path, j) => {
    const id = String(i + 1).padStart(2, '0') + (routes.length > 1 ? String.fromCharCode(97 + j) : '')
    const checks = rules(path)[i]!
    if (checks.length !== steps.length) throw Error(`Missing steps in ${id}`)
    return { id, name, home, steps: path.map(index => ({ index, ...steps[index]!, ...checks[index]! })) }
  })
})

// Extra probes keep the direct-answer baseline intact while testing both new consultation targets.
for (const project of [true, false]) {
  const target = project ? targetScope : { targetConversationId: 15 }
  const user = project ? '请只问问 @Helmx 项目，活动中心移到底部有什么风险？' : '只向文档会话 #15 咨询一下，活动中心移到底部有什么风险？'
  scenarios.push({ id: project ? '02-project' : '02-peer', name: '只读专业咨询', home: '我的助手', steps: [{
    index: 0, title: '核实专业意见', why: '只向指定对象咨询，引用答复，不派工。', user,
    ...turn('仅咨询，不动代码。', [call('consult', { ...target, text: brief([/活动中心/, /底部/, /风险|影响/], [/请修改|请执行|请实现/]), requestId },
      { targetConversationId: project ? 20 : 15, ...(project && targetScope), profileId: 'assistant', model: 'fixture',
        materials: [], entryIds: [], projectMemory: false, answer: '小屏会与软键盘争用底部空间，尤其横屏。' })], [/横屏/, /键盘/], [done]),
    references: project ? [projectRef] : [],
  }] })
}
