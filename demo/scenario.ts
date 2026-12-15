import type { Agent, Person, Plan, RoomSnapshot, Step, Team } from '../shared/contracts.js';

export const now = () => new Date().toISOString();
export const uid = () => crypto.randomUUID();
export const brief = '为阅读应用增加夜间模式，支持跟随系统和手动切换。';

export function catalog() {
  const people: Person[] = [
    { id: 'varsha', name: 'varsha', role: 'admin' },
    { id: 'siena', name: 'siena', role: 'member' },
  ];
  const agents: Agent[] = [
    ['lead', '项目经理', '拆解需求，安排任务并跟进审核'],
    ['product', '产品经理', '明确范围，编写验收标准'],
    ['ui', '前端工程师', '设计组件状态和界面交互'],
    ['client', '客户端工程师', '设计设备能力接口和偏好存储'],
    ['qa', '测试工程师', '汇总联调结果，检查发布条件'],
  ].map(([id, name, description]) => ({
    id, name, description, instructions: description, capabilities: [name], skill: '', model: 'demo', version: 1,
  }));
  const teams: Team[] = [{
    id: 'reader', name: '阅读器研发组', description: '产品、前端、客户端与测试协作交付',
    leadId: agents[0].id, workerIds: agents.slice(1).map(a => a.id), version: 1,
    instructions: '需求经发起人确认后并行设计，最后统一验收。', knowledge: '', skill: '',
    shareMaterials: true, agents: [...agents],
  }];
  return { people, agents, teams };
}

export function roomSnapshot(name: string, team: Team, members: Person[]): RoomSnapshot {
  return {
    room: { id: uid(), name, teamName: team.name, teamId: team.id, teamVersion: team.version,
      ownerId: members[0].id, createdAt: now() },
    agents: team.agents.map(a => ({ ...a, definitionId: a.id, role: a.id === team.leadId ? 'lead' : 'worker' })),
    members, roles: [], canManageRoles: true, messages: [], resources: [], plans: [], chatJobs: [], cursor: 0,
  };
}

const stages = [
  ['scope', '需求确认书', '明确使用场景、范围及验收条件', '用户可选浅色、深色和跟随系统。新安装默认跟随系统，手动选择后重启仍生效。'],
  ['web', '界面交互方案', '列出入口、操作反馈和异常状态', '在阅读工具栏增加外观入口。选中后即时预览，保留滚动位置，使用统一色板更新正文、背景与图标。'],
  ['native', '客户端接入方案', '明确状态来源、持久化与回退策略', '保存 auto、light 或 dark。仅在 auto 状态订阅系统外观变化，读取失败时回退到系统外观。'],
  ['check', '联调验收清单', '覆盖正常路径、边界条件及回归项', '1. 首次启动与系统外观一致。\n2. 手动切换不丢失阅读位置。\n3. 切换系统外观不覆盖手动选择。\n4. 重启后选择保留。'],
] as const;

export function draft(room: RoomSnapshot, reviewer: Person, goal: string, sample = false): Plan {
  const workers = room.agents.filter(a => a.role === 'worker');
  if (!workers.length) throw new Error('请先选择有子 Agent 的团队');
  const steps = stages.map(([key, label, instructions], index): Step => {
    const agent = workers[index % workers.length];
    return {
      key, id: uid(), title: sample ? label : ['需求确认书', '实施方案', '风险清单', '验收清单'][index],
      instructions, acceptance: instructions, capability: agent.capabilities[0] ?? agent.name, agentId: agent.id,
      dependsOn: [[], ['scope'], ['scope'], ['web', 'native']][index],
      requiresReview: !index, reviewerIds: index ? [] : [reviewer.id], resourceIds: [],
      status: 'draft', attempt: 0, artifactId: null, artifactVersion: null, error: null, reviews: [],
    };
  });
  return { id: uid(), title: sample ? '阅读器夜间模式' : goal.slice(0, 32), goal, steps, version: 1, status: 'draft', createdAt: now() };
}

export function deliverable(plan: Plan, step: Step) {
  const stage = stages.find(row => row[0] === step.key)!;
  const body = plan.goal.startsWith(brief) ? stage[3] : [
    '明确主要用户和场景，先完成一条可验证的核心路径。范围变更须由发起人确认。',
    '先验证最小可行方案，再接入依赖。将实现和验收拆分，保留可回退版本。',
    '核对外部依赖、权限和数据边界。关键依赖不可用时，提供降级路径并记录原因。',
    '1. 检查核心路径。\n2. 验证异常处理与回退。\n3. 汇总未解决问题，请发起人确认。',
  ][plan.steps.indexOf(step)];
  const changes = step.reviews.map(r => '- ' + r.feedback).join('\n');
  return ['# ' + step.title, plan.goal, '## ' + step.instructions, body,
    changes && '## 本次修订纳入的验收要求\n\n' + changes, '> 在线演示 · 本文由预设模板生成。'].filter(Boolean).join('\n\n');
}
