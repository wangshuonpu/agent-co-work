import type { AgentRunDetailResponse, Message, Person, Plan, Review, RoomAgent, RoomSnapshot, Step } from '../shared/contracts.js';
import { stepArtifactName } from '../shared/contracts.js';
import { Files, attachment } from './files.js';
import { brief, deliverable, draft, now, uid } from './scenario.js';

type Schedule = (work: () => void, delay: number) => void;
type ReviewInput = Pick<Review, 'attempt' | 'artifactVersion' | 'decision' | 'feedback'>;

export class Simulation {
  files = new Files();
  runs: AgentRunDetailResponse[] = [];
  listeners = new Set<(cursor: number) => void>();
  constructor(readonly state: RoomSnapshot, private schedule: Schedule = (work, delay) => setTimeout(work, delay)) {}

  notify() {
    this.state.resources = this.files.list();
    this.state.cursor++;
    this.listeners.forEach(refresh => refresh(this.state.cursor));
  }

  message(author: Person | RoomAgent | null, text: string, fields: Partial<Message> = {}) {
    const msg: Message = {
      id: uid(), seq: this.state.messages.length + 1, authorName: author?.name ?? '任务进度',
      authorType: !author ? 'system' : 'definitionId' in author ? 'agent' : 'person',
      authorId: author?.id ?? null, text, targetId: null, replyId: null, planId: null, createdAt: now(), ...fields,
    };
    this.state.messages.push(msg);
    return msg;
  }

  seed() {
    const [owner, colleague] = this.state.members;
    const lead = this.state.agents[0];
    const file = this.files.save({ name: '用户反馈.md', mime: 'text/markdown',
      text: '# 睡前阅读反馈\n\n- 熄灯后打开应用，白色背景太亮。\n- 手动切换后，希望下次打开仍然生效。' }, colleague.name);
    this.message(colleague, '整理了这周的读者反馈，睡前阅读的亮度问题最集中。', { attachments: [attachment(file)] });
    const msg = this.message(owner, brief + '请安排研发计划。', { targetId: lead.id });
    const plan = draft(this.state, owner, brief, true);
    this.state.plans.push(plan);
    this.message(lead, '先由你审核需求，再让前端和客户端并行设计，最后由测试汇总验收清单。点击下方「查看详情」，选择「开始执行」。',
      { replyId: msg.id, planId: plan.id });
    this.notify();
  }

  respond(actor: Person, agent: RoomAgent, msg: Message) {
    const original = this.state.messages.find(m => m.id === msg.replyId);
    const existing = this.state.plans.find(p => p.id === original?.planId && p.status === 'draft');
    const goal = msg.text || msg.attachments?.[0]?.name || '协作任务';
    if (agent.role === 'worker' || this.state.agents.length < 2) {
      this.message(agent, '我的分工是' + (agent.description || agent.name) + '。在演示中，请 @ 主 Agent 创建任务，并为团队配置至少一名子 Agent。', { replyId: msg.id });
    } else if (existing) {
      existing.goal += '\n\n补充要求：' + goal;
      existing.version++;
      this.message(agent, '已将补充要求写入草稿，执行时会附在各阶段产物里。', { replyId: msg.id, planId: existing.id });
    } else {
      const plan = draft(this.state, actor, goal);
      this.state.plans.unshift(plan);
      this.message(agent, '已按演示模板拆成四步。请打开任务详情开始执行，第一步由你审核。', { replyId: msg.id, planId: plan.id });
    }
  }

  start(plan: Plan) {
    if (plan.status !== 'draft') throw new Error('任务已启动');
    plan.status = 'active';
    plan.steps.forEach(step => { step.status = 'pending'; });
    this.advance(plan);
  }

  changeStep(plan: Plan, step: Step, action: string, actor: Person, data: ReviewInput) {
    if (action === 'cancel' && step.status === 'running' && step.attempt === data.attempt) {
      step.status = 'cancelled';
      const log = this.runs.find(item => item.run.stepId === step.id && item.run.attempt === step.attempt)!;
      log.run.status = 'cancelled';
      log.run.finishedAt = now();
      log.events.push({ id: 2, kind: 'cancelled', createdAt: now(), detail: {} });
      this.message(null, step.title + '已取消，可从任务详情重试。', { planId: plan.id });
    } else if (action === 'retry' && step.status === 'cancelled') {
      step.status = 'pending';
    } else if (action === 'review' && step.status === 'review' && step.reviewerIds.includes(actor.id)
        && data.attempt === step.attempt && data.artifactVersion === step.artifactVersion) {
      step.reviews.push({ ...data, id: uid(), reviewerId: actor.id, reviewerName: actor.name, createdAt: now() });
      const approved = data.decision === 'approve';
      step.status = approved ? 'complete' : 'pending';
      this.message(actor, (approved ? '审核通过' : '打回重做') + ' · ' + step.title + (data.feedback ? '\n' + data.feedback : ''));
    } else throw new Error('当前身份或步骤状态不允许此操作');
    this.advance(plan);
  }

  private advance(plan: Plan) {
    const done = new Set(plan.steps.filter(s => s.status === 'complete').map(s => s.key));
    if (done.size === plan.steps.length) {
      plan.status = 'complete';
      this.message(null, plan.title + ' · 所有步骤已完成，可在「资料」查看产物。', { planId: plan.id });
      return;
    }
    for (const step of plan.steps) {
      if (step.status === 'pending' && step.dependsOn.every(key => done.has(key))) this.execute(plan, step);
    }
  }

  private execute(plan: Plan, step: Step) {
    step.status = 'running';
    const attempt = ++step.attempt;
    const agent = this.state.agents.find(a => a.id === step.agentId)!;
    const startedAt = now();
    const log: AgentRunDetailResponse = {
      run: { id: uid(), jobId: uid(), agentId: agent.id, agentName: agent.name, kind: 'step', messageId: null,
        stepId: step.id, stepTitle: step.title, attempt, runtime: 'demo', model: null, status: 'running',
        startedAt, finishedAt: null, timeoutMs: null, idleTimeoutMs: null, error: null, exportStatus: 'disabled', traceUrl: null },
      events: [{ id: 1, kind: 'started', createdAt: startedAt, detail: {} }],
      trace: { input: { system: agent.instructions, prompt: plan.goal + '\n' + step.instructions } }, langfuseEnabled: false,
    };
    this.runs.unshift(log);
    this.schedule(() => {
      if (step.status !== 'running' || step.attempt !== attempt) return;
      const text = deliverable(plan, step);
      const file = this.files.save({ name: stepArtifactName(step.title), mime: 'text/markdown', kind: 'artifact', text },
        agent.name, step.artifactId ?? undefined);
      step.artifactId = file.id;
      step.artifactVersion = file.version;
      step.status = step.requiresReview ? 'review' : 'complete';
      log.run.status = 'complete';
      log.run.finishedAt = now();
      log.trace!.output = text;
      log.events.push({ id: 2, kind: 'demo_response', createdAt: now(), detail: { result: text } },
        { id: 3, kind: 'complete', createdAt: now(), detail: {} });
      this.message(agent, '已提交「' + step.title + '」' + (step.requiresReview ? '，请审核。' : '。'), {
        attachments: [attachment(file)],
        ...(step.requiresReview && { planId: plan.id, reviewRequest: {
          stepId: step.id, attempt, artifactVersion: file.version, reviewerIds: step.reviewerIds,
        } }),
      });
      this.advance(plan);
      this.notify();
    }, step.key === 'native' ? 3300 : 2200);
  }
}
