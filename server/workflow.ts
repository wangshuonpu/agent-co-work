import type { RoomRole, ReviewRole, AgentRun, AgentRunStatus, Person, Plan, PlanInput, Review, RoomAgent, RoomSnapshot, Step, StepInput } from '../shared/contracts.js';
import { pendingReviewers, reviewMembers, stepArtifactName } from '../shared/contracts.js';
import { planDepths } from '../shared/plan-graph.js';
import { AgentRuns, DEFAULT_AGENT_TIMEOUTS } from './agent-runs.js';
import { Project } from './project.js';
import { applyWorkflowRules, selectWorkflows } from './domain-workflow.js';
import { id, now, Problem } from './store.js';
import { stepInput, type ArtifactRevisionInput } from './validation.js';

const runnerLeaseMs = 90_000;
const runnerDeadline = () => new Date(Date.now() + runnerLeaseMs).toISOString();

type ReviewInput = { decision: Review['decision']; feedback: string; attempt: number; artifactVersion: number };

type InputVersion = { id: string; version: number; scope?: 'team' };
type TeamInputVersion = { id: string; version: number; name: string; description: string };
type StepConfig = StepInput & { workflowRoleIds?: Record<string, string[]>; reviewRoles?: ReviewRole[]; inputs?: InputVersion[]; teamInputs?: TeamInputVersion[]; engineering?: unknown; engineeringFeedback?: string };
type StepRow = Omit<Step, keyof StepInput | 'reviews'> & { planId: string; config: string };

const stepFields = `id, plan_id AS planId, config, status, attempt, artifact_id AS artifactId,
  artifact_version AS artifactVersion, error,
  (SELECT j.runner_id FROM jobs j WHERE j.step_id = steps.id AND j.attempt = steps.attempt ORDER BY j.seq DESC LIMIT 1) AS runnerId`;
const planFields = 'id, title, goal, status, created_at AS createdAt, version, workflow_refs AS workflowRefs, archived_at AS archivedAt';
type PlanRow = Omit<Plan, 'steps' | 'workflows' | 'archivedAt'> & { workflowRefs: string | null; archivedAt: string | null };
function unpackPlan({ workflowRefs, archivedAt, ...plan }: PlanRow): Omit<Plan, 'steps'> {
  return { ...plan, ...(workflowRefs && { workflows: JSON.parse(workflowRefs) }), ...(archivedAt && { archivedAt }) };
}

export type Job = {
  id: string;
  runId: string | null;
  roomId: string;
  kind: 'chat' | 'step';
  agentId: string;
  messageId: string | null;
  stepId: string | null;
  attempt: number | null;
  forwarded: number;
};
export type ClaimedJob = Job & { runId: string; idleTimeoutMs: number };

export class Workflow {
  readonly runs: AgentRuns;

  constructor(readonly project: Project) {
    this.runs = new AgentRuns(project.store);
  }

  private get store() { return this.project.store; }

  snapshot(roomId: string, memberId: string): RoomSnapshot {
    const room = this.project.room(roomId, memberId);
    const roles = this.project.roles.list(roomId);
    return {
      room, members: this.project.members(roomId),
      roles, canManageRoles: this.project.roles.canManage(roomId, memberId),
      agents: this.project.roomAgents(roomId), messages: this.project.messages(roomId),
      resources: this.project.resources(roomId), plans: this.plans(roomId, roles),
      chatJobs: this.project.chatJobs(roomId), cursor: this.project.cursor(roomId),
    };
  }

  plans(roomId: string, roles = this.project.roles.list(roomId)): Plan[] {
    return this.store.all<PlanRow>(`SELECT ${planFields} FROM plans WHERE room_id = ? AND deleted_at IS NULL
      ORDER BY created_at DESC, rowid DESC`, roomId).map((plan) => ({ ...unpackPlan(plan), steps: this.steps(plan.id, roles) }));
  }

  private plan(roomId: string, planId: string): Omit<Plan, 'steps'> {
    const plan = this.store.one<PlanRow>(`SELECT ${planFields} FROM plans WHERE id = ? AND room_id = ? AND deleted_at IS NULL`, planId, roomId);
    if (!plan) throw new Problem(404, '任务计划不存在');
    return unpackPlan(plan);
  }

  private stepRow(roomId: string, stepId: string) {
    const row = this.store.one<StepRow>(`SELECT ${stepFields} FROM steps WHERE id = ?
      AND plan_id IN (SELECT id FROM plans WHERE room_id = ? AND deleted_at IS NULL)`, stepId, roomId);
    if (!row) throw new Problem(404, '任务步骤不存在');
    return row;
  }

  private stepFromRow({ config, planId, ...row }: StepRow, roster?: RoomRole[]): Step {
    const { inputs: _inputs, teamInputs: _teamInputs, workflowRoleIds: _pinned, engineering: _legacyEngineering, engineeringFeedback: _feedback, ...step } = JSON.parse(config) as StepConfig;
    const reviews = this.store.all<Review>(`SELECT id, attempt, artifact_version AS artifactVersion, reviewer_id AS reviewerId,
      reviewer_name AS reviewerName, decision, feedback, created_at AS createdAt FROM reviews WHERE step_id = ? ORDER BY attempt, rowid`, row.id);
    let reviewRoles = step.reviewRoles;
    if (step.reviewerRoleIds?.length && !reviewRoles) {
      const roles = roster ?? this.planRoles(planId);
      reviewRoles = step.reviewerRoleIds.map((id) => {
        const role = roles.find((item) => item.id === id);
        return { id, name: role?.name ?? '未知角色', memberIds: role?.memberIds ?? [] };
      });
    }
    const reviewerIds = reviewRoles ? [...new Set(reviewRoles.flatMap((role) => role.memberIds))] : reviewMembers(step);
    return { ...step, ...row, reviewRoles, reviewerIds, reviewerId: reviewerIds.length === 1 ? reviewerIds[0] : null, reviews };
  }

  private planRoles(planId: string) {
    const plan = this.store.one<{ roomId: string }>('SELECT room_id AS roomId FROM plans WHERE id = ?', planId)!;
    return this.project.roles.list(plan.roomId);
  }

  private steps(planId: string, roles = this.planRoles(planId)): Step[] {
    return this.store.all<StepRow>(`SELECT ${stepFields} FROM steps WHERE plan_id = ? ORDER BY ordinal`, planId)
      .map((row) => this.stepFromRow(row, roles));
  }

  createDraft(roomId: string, input: PlanInput, requestText = input.title + ' ' + input.goal, authorId?: string | null): Plan {
    this.validateGraph(input);
    const refs = selectWorkflows(this.project, roomId, requestText, input.workflowIds);
    const steps = this.prepareSteps(roomId, input.steps, refs, authorId);
    const planId = id();
    const workflows = this.workflowLabels(refs);
    this.store.run("INSERT INTO plans (id, room_id, title, goal, status, created_at, workflow_refs) VALUES (?, ?, ?, ?, 'draft', ?, ?)",
      planId, roomId, input.title, input.goal, now(), workflows);
    return this.saveDraftSteps(roomId, planId, steps);
  }

  private workflowLabels(refs: Parameters<Project['skills']['resolve']>[0]) {
    return refs.length ? JSON.stringify(this.project.skills.resolve(refs).map(({ id, version, name }) => ({ id, version, name }))) : null;
  }

  private prepareSteps(roomId: string, steps: StepInput[], refs: ReturnType<typeof selectWorkflows>, authorId?: string | null, draftId?: string) {
    // A rejected chat action must not leave behind roles created by a partially applied workflow.
    this.store.db.exec('SAVEPOINT prepare_steps');
    try {
      const rules = applyWorkflowRules(this.project, roomId, steps.map((step) => stepInput.parse(step)), refs, draftId);
      return rules.map((step) => this.project.roles.normalize(roomId, step, authorId, Object.values(step.workflowRoleIds ?? {}).flat()));
    } catch (error) {
      this.store.db.exec('ROLLBACK TO prepare_steps');
      throw error;
    } finally {
      this.store.db.exec('RELEASE prepare_steps');
    }
  }

  private saveDraftSteps(roomId: string, planId: string, steps: StepInput[]): Plan {
    this.replaceSteps(planId, steps);
    return { ...this.plan(roomId, planId), steps: this.steps(planId) };
  }

  createManual(roomId: string, person: Person, input: PlanInput) {
    return this.store.transaction(() => {
      const draft = this.createDraft(roomId, input, undefined, person.id);
      this.project.appendMessage(roomId, {
        authorType: 'person', authorId: person.id, authorName: person.name,
        text: `创建了任务计划「${draft.title}」`, planId: draft.id,
      });
      this.project.event(roomId);
      return draft;
    });
  }

  deleteDraft(roomId: string, planId: string, person: Person, version: number) {
    return this.store.transaction(() => {
      const plan = this.plan(roomId, planId);
      if (plan.status !== 'draft' || plan.version !== version) throw new Problem(409, '仅可删除当前版本的未启动草稿');
      this.store.run('UPDATE plans SET deleted_at = ?, version = version + 1 WHERE id = ?', now(), planId);
      this.project.appendMessage(roomId, {
        authorType: 'system', authorName: '任务进度', planId, text: `${person.name} 删除了草稿「${plan.title}」。`,
      });
      this.project.event(roomId);
      return { ok: true };
    });
  }

  archive(roomId: string, planId: string, version: number, archived: boolean) {
    return this.store.transaction(() => {
      const plan = this.plan(roomId, planId);
      if (plan.status !== 'complete' || plan.version !== version) throw new Problem(409, '仅可归档当前版本的已完成任务');
      if (Boolean(plan.archivedAt) !== archived) {
        this.store.run('UPDATE plans SET archived_at = ?, version = version + 1 WHERE id = ?', archived ? now() : null, planId);
        this.project.event(roomId);
      }
      return { ...this.plan(roomId, planId), steps: this.steps(planId) };
    });
  }

  private replaceSteps(planId: string, steps: StepConfig[]) {
    this.store.run('DELETE FROM steps WHERE plan_id = ?', planId);
    steps.forEach((step, index) => {
      this.store.run(`INSERT INTO steps (id, plan_id, step_key, ordinal, config, status) VALUES (?, ?, ?, ?, ?, 'draft')`,
        id(), planId, step.key, index, JSON.stringify(step));
    });
  }

  private validateGraph(input: PlanInput) {
    try {
      planDepths(input.steps);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new Problem(400, error.message);
    }
  }

  private bindSteps(roomId: string, steps: Step[]): Array<{ id: string; config: StepConfig }> {
    const members = new Set(this.project.members(roomId).map((member) => member.id));
    const workers = new Map(this.project.roomAgents(roomId).filter((agent) => agent.role === 'worker').map((agent) => [agent.id, agent]));
    const team = this.project.roomTeam(roomId);
    const teamInputs = this.project.teamResources.list(team.id)
      .map(({ id, version, name, description }) => ({ id, version, name, description }));
    const byId = new Map(teamInputs.map((resource) => [resource.id, resource]));
    return steps.map(({ id, status: _status, attempt: _attempt, artifactId: _artifactId,
      artifactVersion: _artifactVersion, error: _error, reviews: _reviews, runnerId: _runnerId, ...step }) => {
      const worker = step.agentId && workers.get(step.agentId);
      if (!worker) throw new Problem(400, `「${step.title}」需要分配给子 Agent`);
      if (step.capability && !worker.capabilities.includes(step.capability)) {
        throw new Problem(400, `「${step.title}」的执行者缺少能力 ${step.capability}`);
      }
      const missing = step.reviewRoles?.filter((role) => !role.memberIds.length);
      if (missing?.length) throw new Problem(400, `请在群成员中为「${missing.map((role) => role.name).join('、')}」绑定成员`);
      const requiresReview = step.requiresReview;
      const reviewerIds = requiresReview ? step.reviewerIds : [];
      if (requiresReview && (!reviewerIds.length || reviewerIds.some((id) => !members.has(id)))) {
        throw new Problem(400, `请为「${step.title}」选择群内审核人`);
      }
      const inputs = [...new Set(step.resourceIds)].map((resourceId): InputVersion => {
        const teamResource = byId.get(resourceId);
        if (teamResource) return { id: teamResource.id, version: teamResource.version, scope: 'team' };
        const resource = this.project.resource(roomId, resourceId);
        return { id: resource.id, version: resource.version };
      });
      const { reviewRoles: _roles, reviewerId: _reviewer, reviewerIds: _members, ...config } = step;
      return { id, config: { ...config, inputs, teamInputs } };
    });
  }

  start(roomId: string, planId: string, person: Person, version: number) {
    return this.store.transaction(() => {
      const plan = this.plan(roomId, planId);
      if (plan.status !== 'draft') throw new Problem(409, '该计划已经启动');
      if (plan.version !== version) throw new Problem(409, '草案已更新，请确认最新计划后再启动');
      // Workflow requirements are pinned to role IDs when the draft is saved, even if a role is renamed.
      const steps = this.steps(planId);
      for (const { id, config } of this.bindSteps(roomId, steps)) {
        this.store.run("UPDATE steps SET config = ?, status = 'pending' WHERE id = ?", JSON.stringify(config), id);
      }
      this.store.run("UPDATE plans SET status = 'active' WHERE id = ?", planId);
      this.project.appendMessage(roomId, {
        authorType: 'person', authorId: person.id, authorName: person.name,
        text: `启动了「${plan.title}」`, planId,
      });
      this.advance(roomId, planId);
      this.project.event(roomId);
      return { ...this.plan(roomId, planId), steps: this.steps(planId) };
    });
  }

  private queueStep(roomId: string, step: Step) {
    const attempt = step.attempt + 1;
    const runnerId = this.project.agentRunner(roomId, step.agentId);
    this.store.run("UPDATE steps SET status = 'queued', attempt = ?, error = NULL WHERE id = ?", attempt, step.id);
    this.store.run(`INSERT INTO jobs (id, room_id, kind, agent_id, step_id, attempt, status, runner_id)
      VALUES (?, ?, 'step', ?, ?, ?, 'queued', ?)`, id(), roomId, step.agentId, step.id, attempt, runnerId);
  }

  private completeReview(step: Step) {
    // Freeze only the completed gate. The signed decisions remain attributed to people in reviews.
    this.store.run(`UPDATE steps SET status = 'complete', config = json_set(config, '$.reviewRoles', json(?)) WHERE id = ?`,
      JSON.stringify(step.reviewRoles ?? []), step.id);
  }

  private changeRoster<T>(roomId: string, mutate: () => T) {
    return this.store.transaction(() => {
      const waiting = this.store.all<StepRow>(`SELECT ${stepFields} FROM steps WHERE status = 'review'
        AND plan_id IN (SELECT id FROM plans WHERE room_id = ? AND status = 'active' AND deleted_at IS NULL)`, roomId);
      const previous = this.project.roles.list(roomId);
      const result = mutate();
      const current = this.project.roles.list(roomId);
      for (const row of waiting) {
        const before = this.stepFromRow(row, previous);
        const step = this.stepFromRow(row, current);
        const missing = step.reviewRoles?.some((role) => !role.memberIds.length);
        const pending = pendingReviewers(step);
        if (!missing && step.reviewerIds.length && !pending.length) {
          this.completeReview(step);
          this.project.appendMessage(roomId, {
            authorType: 'system', authorName: '任务进度', planId: row.planId,
            text: `审核成员调整后，「${step.title}」v${step.artifactVersion} 的当前审核人均已确认，流程继续。`,
          });
          this.advance(roomId, row.planId);
        } else {
          const added = pending.filter((personId) => !before.reviewerIds.includes(personId));
          const vacant = step.reviewRoles?.some((role) => !role.memberIds.length
            && before.reviewRoles?.find((old) => old.id === role.id)?.memberIds.length);
          if (added.length || vacant) this.requestReview(roomId, row.planId, step, added);
        }
      }
      this.project.event(roomId);
      return result;
    });
  }

  saveRole(roomId: string, actor: Person, input: Omit<RoomRole, 'id' | 'version'>, roleId?: string, version?: number) {
    return this.changeRoster(roomId, () => {
      if (!this.project.roles.canManage(roomId, actor.id)) throw new Problem(403, '仅群主和管理员可编辑群角色');
      return this.project.roles.save(roomId, input, roleId, version);
    });
  }

  deleteRole(roomId: string, actor: Person, roleId: string, version: number) {
    return this.store.transaction(() => {
      if (!this.project.roles.canManage(roomId, actor.id)) throw new Problem(403, '仅群主和管理员可删除群角色');
      this.project.roles.remove(roomId, roleId, version);
      this.project.event(roomId);
      return { ok: true };
    });
  }

  addMembers(roomId: string, people: string[]) {
    return this.changeRoster(roomId, () => {
      this.project.insertMembers(roomId, people);
      return this.project.members(roomId);
    });
  }

  removeMember(roomId: string, actor: Person, personId: string) {
    return this.changeRoster(roomId, () => {
      if (actor.id !== personId && !this.project.roles.canManage(roomId, actor.id)) throw new Problem(403, '仅群主和管理员可移除其他成员');
      const members = this.project.members(roomId);
      if (!members.some((member) => member.id === personId)) throw new Problem(404, '成员已离开');
      if (members.length === 1) throw new Problem(409, '请至少保留一位群成员');
      this.store.run(`UPDATE room_roles SET version = version + 1 WHERE room_id = ? AND id IN
        (SELECT role_id FROM room_role_members WHERE room_id = ? AND person_id = ?)`, roomId, roomId, personId);
      this.store.run('DELETE FROM room_people WHERE room_id = ? AND person_id = ?', roomId, personId);
      this.store.run(`UPDATE rooms SET owner_id = (SELECT person_id FROM room_people WHERE room_id = ? ORDER BY rowid LIMIT 1)
        WHERE id = ? AND owner_id = ?`, roomId, roomId, personId);
      this.store.run(`DELETE FROM runner_device_rooms WHERE room_id = ? AND device_id IN
        (SELECT id FROM runner_devices WHERE person_id = ?)`, roomId, personId);
      return { ok: true };
    });
  }

  private advance(roomId: string, planId: string) {
    const steps = this.steps(planId);
    const complete = new Set(steps.filter((step) => step.status === 'complete').map((step) => step.key));
    for (const step of steps) {
      if (step.status === 'pending' && step.dependsOn.every((key) => complete.has(key))) this.queueStep(roomId, step);
    }
    if (steps.length && complete.size === steps.length) {
      this.store.run("UPDATE plans SET status = 'complete' WHERE id = ?", planId);
      this.project.appendMessage(roomId, {
        authorType: 'system', authorName: '任务进度', text: `「${this.plan(roomId, planId).title}」的所有步骤已完成。`, planId,
      });
    }
  }

  review(roomId: string, stepId: string, person: Person, input: ReviewInput) {
    return this.store.transaction(() => {
      const step = this.applyReview(roomId, this.stepRow(roomId, stepId), person, input);
      this.project.event(roomId);
      return step;
    });
  }

  private applyReview(roomId: string, row: StepRow, person: Person, input: ReviewInput) {
    const step = this.stepFromRow(row);
    const stepId = step.id;
    if (!step.reviewerIds.includes(person.id)) throw new Problem(403, '请由该步骤指定的审核人处理');
    if (step.status !== 'review' || step.attempt !== input.attempt || step.artifactVersion !== input.artifactVersion) {
      throw new Problem(409, '该版本已处理或已更新，请刷新');
    }
    const currentReviews = step.reviews.filter(({ attempt, artifactVersion }) =>
      attempt === step.attempt && artifactVersion === step.artifactVersion);
    if (currentReviews.some(({ reviewerId }) => reviewerId === person.id)) throw new Problem(409, '你已确认过这个版本');
    if (input.decision === 'reject' && !input.feedback) throw new Problem(400, '请填写打回原因');
    this.store.run('INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id(), stepId, step.attempt,
      step.artifactVersion, person.id, person.name, input.decision, input.feedback, now());
    const approved = new Set(currentReviews.filter(({ decision }) => decision === 'approve').map(({ reviewerId }) => reviewerId));
    approved.add(person.id);
    const confirmed = input.decision === 'approve' && !step.reviewRoles?.some((role) => !role.memberIds.length)
      && step.reviewerIds.every((id) => approved.has(id));
    if (confirmed) this.completeReview(step);
    if (input.decision === 'reject') this.queueStep(roomId, step);
    this.project.appendMessage(roomId, {
      authorType: 'person', authorId: person.id, authorName: person.name, planId: row.planId,
      text: input.decision === 'approve'
        ? `通过了「${step.title}」的 v${step.artifactVersion}`
        : `打回了「${step.title}」的 v${step.artifactVersion}：${input.feedback}`,
    });
    if (confirmed) this.advance(roomId, row.planId);
    return this.stepFromRow(this.stepRow(roomId, stepId));
  }

  retryStep(roomId: string, stepId: string) {
    return this.store.transaction(() => {
      const step = this.stepFromRow(this.stepRow(roomId, stepId));
      if (step.status !== 'failed' && step.status !== 'cancelled') throw new Problem(409, '只有失败或已取消的步骤可以重试');
      this.queueStep(roomId, step);
      this.project.event(roomId);
      return this.stepFromRow(this.stepRow(roomId, stepId));
    });
  }

  retryChat(roomId: string, jobId: string) {
    return this.store.transaction(() => {
      const job = this.store.one<{ agentId: string }>(`SELECT agent_id AS agentId FROM jobs
        WHERE id = ? AND room_id = ? AND kind = 'chat' AND status = 'failed'`, jobId, roomId);
      if (!job) throw new Problem(409, '只有失败的 Agent 回复可以重试');
      const update = this.store.run("UPDATE jobs SET status = 'queued', error = NULL, runner_id = ? WHERE id = ?",
        this.project.agentRunner(roomId, job.agentId), jobId);
      if (!update.changes) throw new Problem(409, '只有失败的 Agent 回复可以重试');
      this.project.event(roomId);
    });
  }

  deleteRoom(roomId: string, actor: Person) {
    return this.store.transaction(() => {
      this.project.room(roomId, actor.id);
      if (actor.role !== 'admin') throw new Problem(403, '只有群内管理员可以删除群聊');
      const reason = '群聊已删除';
      for (const run of this.store.all<{ id: string }>("SELECT id FROM agent_runs WHERE room_id = ? AND status = 'running'", roomId)) {
        this.runs.finish(run.id, 'cancelled', reason);
      }
      this.store.run("UPDATE jobs SET status = 'cancelled', error = ? WHERE room_id = ? AND status IN ('queued', 'running')", reason, roomId);
      this.store.run(`UPDATE steps SET status = 'cancelled', error = ? WHERE status IN ('draft', 'pending', 'queued', 'running', 'review')
        AND plan_id IN (SELECT id FROM plans WHERE room_id = ?)`, reason, roomId);
      this.store.run('UPDATE rooms SET deleted_at = ? WHERE id = ?', now(), roomId);
      this.project.event(roomId);
      return { ok: true };
    });
  }

  claim(perRoom: number, timeouts = DEFAULT_AGENT_TIMEOUTS, runtime: AgentRun['runtime'] = null,
    runnerId: string | null = null, runnerOwnerId: string | null = null): ClaimedJob | undefined {
    return this.store.transaction(() => {
      const job = this.store.one<Omit<Job, 'runId'>>(`SELECT j.id, j.room_id AS roomId, j.kind, j.agent_id AS agentId,
        j.message_id AS messageId, j.step_id AS stepId, j.attempt, j.forwarded
        FROM jobs j WHERE j.status = 'queued' AND j.runner_id IS ?
        AND (? IS NULL OR EXISTS (SELECT 1 FROM runner_device_rooms d JOIN room_people p ON p.room_id = d.room_id
          WHERE d.device_id = j.runner_id AND d.room_id = j.room_id AND p.person_id = ?))
        AND EXISTS (SELECT 1 FROM rooms r WHERE r.id = j.room_id AND r.deleted_at IS NULL)
        AND (j.runner_id IS NULL OR NOT EXISTS (SELECT 1 FROM jobs running WHERE running.runner_id = j.runner_id AND running.status = 'running'))
        AND (SELECT COUNT(*) FROM jobs r WHERE r.room_id = j.room_id AND r.status = 'running'
          AND (j.runner_id IS NOT NULL OR r.runner_id IS NULL)) < ?
        AND (j.kind = 'step' OR NOT EXISTS (SELECT 1 FROM jobs r
          WHERE r.agent_id = j.agent_id AND r.kind = 'chat' AND r.status = 'running'))
        ORDER BY j.seq LIMIT 1`, runnerId, runnerOwnerId, runnerOwnerId, perRoom);
      if (!job) return;
      this.store.run("UPDATE jobs SET status = 'running', lease_until = ? WHERE id = ?", runnerId ? runnerDeadline() : null, job.id);
      if (job.stepId) this.store.run("UPDATE steps SET status = 'running' WHERE id = ? AND attempt = ?", job.stepId, job.attempt);
      const idleTimeoutMs = job.kind === 'chat' ? timeouts.chatIdle : timeouts.stepIdle;
      const runId = this.runs.start(job.id, job.roomId, now(), runnerId ? null : idleTimeoutMs, runtime, job.attempt);
      this.project.event(job.roomId);
      return { ...job, runId, idleTimeoutMs };
    });
  }

  recover() {
    this.project.syncQueuedRunners();
    const jobs = this.store.all<Job>(`SELECT j.id, r.id AS runId, j.room_id AS roomId, j.kind,
      j.agent_id AS agentId, j.message_id AS messageId, j.step_id AS stepId, j.attempt, j.forwarded
      FROM jobs j LEFT JOIN agent_runs r ON r.job_id = j.id AND r.status = 'running' WHERE j.status = 'running'`);
    for (const job of jobs) this.fail(job, '应用在 Agent 执行期间关闭，请重试。', 'interrupted');
    this.runs.recoverExports();
    this.store.transaction(() => {
      const pending = this.store.all<{ stepId: string; roomId: string }>(`SELECT s.id AS stepId, p.room_id AS roomId
        FROM steps s JOIN plans p ON p.id = s.plan_id WHERE s.status = 'review' AND p.status = 'active'`);
      for (const { stepId, roomId } of pending) {
        const row = this.stepRow(roomId, stepId);
        if (this.requestReview(roomId, row.planId, this.stepFromRow(row))) this.project.event(roomId);
      }
    });
  }

  runnerJob(runnerId: string, runId: string): Job {
    const job = this.store.one<Job>(`SELECT j.id, j.room_id AS roomId, j.kind, j.agent_id AS agentId, j.message_id AS messageId,
      j.step_id AS stepId, j.attempt, j.forwarded, r.id AS runId FROM jobs j JOIN agent_runs r ON r.job_id = j.id
      WHERE j.runner_id = ? AND r.id = ? AND j.status = 'running' AND r.status = 'running' AND j.lease_until >= ?`, runnerId, runId, now());
    if (!job) throw new Problem(409, '本地执行已结束或租约无效');
    return job;
  }

  runnerHeartbeat(runnerId: string, runId: string) {
    return this.store.transaction(() => {
      const job = this.runnerJob(runnerId, runId);
      this.store.run('UPDATE jobs SET lease_until = ? WHERE id = ?', runnerDeadline(), job.id);
      return { ok: true };
    });
  }

  expireRunnerLeases() {
    const expired = this.store.all<Job>(`SELECT j.id, j.room_id AS roomId, j.kind, j.agent_id AS agentId, j.message_id AS messageId,
      j.step_id AS stepId, j.attempt, j.forwarded, r.id AS runId FROM jobs j JOIN agent_runs r ON r.job_id = j.id
      WHERE j.runner_id IS NOT NULL AND j.status = 'running' AND r.status = 'running' AND j.lease_until < ?`, now());
    for (const job of expired) this.fail(job, '本地执行器失去连接，请检查设备后重试。', 'interrupted');
    return expired.flatMap(({ runId }) => runId ?? []);
  }

  private requestReview(roomId: string, planId: string, step: Step, added?: string[]) {
    const { id: stepId, attempt, artifactVersion } = step;
    const reviewerIds = added ?? pendingReviewers(step);
    const missing = step.reviewRoles?.filter((role) => !role.memberIds.length).map((role) => role.name);
    if ((!reviewerIds.length && !missing?.length) || artifactVersion === null) return false;
    const lead = this.project.roomAgents(roomId).find(({ role }) => role === 'lead');
    if (!lead) return false;
    const clientKey = `review:${stepId}:${attempt}:${artifactVersion}` + (added ? ':' + id() : '');
    if (this.store.one('SELECT 1 FROM messages WHERE room_id = ? AND author_id = ? AND client_key = ?', roomId, lead.id, clientKey)) {
      return false;
    }
    this.project.appendMessage(roomId, {
      authorType: 'agent', authorId: lead.id, authorName: lead.name, planId, clientKey,
      text: `请审核「${step.title}」v${artifactVersion}。` + (missing?.length
        ? `「${missing.join('、')}」暂无成员，请在群角色中分配。分配前该步骤将等待审核。` : ''),
      reviewRequest: { stepId, attempt, artifactVersion, reviewerIds },
    });
    return true;
  }

  private finishJob(job: Job, status: Exclude<AgentRunStatus, 'running'> = 'complete', error: string | null = null) {
    const changed = this.store.run(`UPDATE jobs SET status = ?, error = ? WHERE id = ? AND status = 'running'
      AND (? IS NULL OR EXISTS (SELECT 1 FROM agent_runs WHERE id = ? AND job_id = jobs.id AND status = 'running'))`,
    status === 'complete' || status === 'cancelled' ? status : 'failed', error, job.id, job.runId, job.runId).changes;
    if (changed && job.runId) this.runs.finish(job.runId, status, error);
    return changed > 0;
  }

  fail(job: Job, error: string, status: 'failed' | 'timeout' | 'interrupted' | 'cancelled' = 'failed', draft = '') {
    this.store.transaction(() => {
      if (!this.finishJob(job, status, error)) return;
      if (job.stepId) {
        this.store.run('UPDATE steps SET status = ?, error = ? WHERE id = ? AND attempt = ?',
          status === 'cancelled' ? 'cancelled' : 'failed', error, job.stepId, job.attempt);
        const row = this.stepRow(job.roomId, job.stepId);
        const title = this.stepFromRow(row).title;
        const outcome = status === 'cancelled' ? `已取消「${title}」的第 ${job.attempt} 次执行。`
          : `「${title}」的第 ${job.attempt} 次执行未完成。${error}`;
        const text = draft.trim();
        const preview = text.slice(0, 12_000);
        const truncated = text.length > preview.length ? '\n（草稿预览已截断）' : '';
        this.project.appendMessage(job.roomId, { authorType: 'system', authorName: '任务进度', planId: row.planId,
          text: preview ? `${outcome}\n\n已生成的草稿\n${preview}${truncated}` : outcome });
      }
      this.project.event(job.roomId);
    });
  }

  // The caller applies the draft and its chat event in one transaction.
  reviseDraft(roomId: string, revision: Pick<Plan, 'id' | 'version'>, input: PlanInput, requestText = '', authorId?: string | null): Plan | undefined {
    const current = this.plan(roomId, revision.id);
    if (current.version !== revision.version || current.status !== 'draft') return;
    this.validateGraph(input);
    const refs = selectWorkflows(this.project, roomId, requestText, input.workflowIds, current.workflows);
    const steps = this.prepareSteps(roomId, input.steps, refs, authorId, revision.id);
    const changed = this.store.run(`UPDATE plans SET title = ?, goal = ?, version = version + 1, workflow_refs = ?
      WHERE id = ? AND room_id = ? AND status = 'draft' AND version = ?`,
    input.title, input.goal, this.workflowLabels(refs), revision.id, roomId, revision.version);
    if (changed.changes) return this.saveDraftSteps(roomId, revision.id, steps);
  }

  finishChat(job: Job, agent: RoomAgent, reply: {
    text: string; forward?: boolean; plan?: PlanInput; revision?: Pick<Plan, 'id' | 'version'>;
    artifactRevision?: ArtifactRevisionInput;
  }) {
    this.store.transaction(() => {
      if (!this.finishJob(job)) return;
      let text = reply.text;
      let planId: string | undefined;
      if (agent.role === 'lead' && reply.plan) {
        const request = job.messageId ? this.project.message(job.roomId, job.messageId) : undefined;
        try {
          if (reply.revision) {
            planId = this.reviseDraft(job.roomId, reply.revision, reply.plan, request?.text, request?.authorId)?.id;
            if (!planId) text = '原草案已更新或启动。请查看最新计划后重新提出修改。';
          } else if (this.store.one("SELECT id FROM plans WHERE room_id = ? AND status <> 'complete' AND deleted_at IS NULL AND title = ? COLLATE NOCASE",
            job.roomId, reply.plan.title)) {
            text = '群内已有同名未完成的计划。要修改原草案，请回复对应的计划卡。';
          } else planId = this.createDraft(job.roomId, reply.plan, request?.text, request?.authorId).id;
        } catch (error) {
          if (!(error instanceof Problem)) throw error;
          text = '流程草案未保存。' + error.message;
        }
      }
      if (agent.role === 'worker' && reply.artifactRevision && job.messageId) {
        try {
          const message = this.project.message(job.roomId, job.messageId);
          const reviewer = message.authorType === 'person' && this.project.members(job.roomId).find(({ id }) => id === message.authorId);
          const row = this.stepRow(job.roomId, reply.artifactRevision.stepId);
          const step = this.stepFromRow(row);
          if (!reviewer || step.agentId !== agent.id || !step.artifactId) throw new Problem(403, '请由产物所在步骤的执行 Agent 和审核人处理');
          this.applyReview(job.roomId, row, reviewer, { ...reply.artifactRevision, decision: 'reject' });
          planId = row.planId;
          text = `已安排「${step.title}」返工。新版会保存在同一份产物里，并重新提交审核。`;
        } catch (error) {
          if (!(error instanceof Problem)) throw error;
          text = `未能发起产物返工。${error.message}`;
        }
      }
      this.project.appendMessage(job.roomId, {
        authorType: 'agent', authorName: agent.name, authorId: agent.id, text,
        replyId: job.messageId, planId,
      });
      if (agent.role === 'worker' && reply.forward && !job.forwarded && job.messageId) {
        const lead = this.project.roomAgents(job.roomId).find((candidate) => candidate.role === 'lead');
        if (lead) {
          this.project.appendMessage(job.roomId, {
            authorType: 'system', authorName: '转交', text: `${agent.name} 将此消息转交给 ${lead.name}。`, replyId: job.messageId,
          });
          this.project.enqueueChat(job.roomId, lead.id, job.messageId, true);
        }
      }
      this.project.event(job.roomId);
    });
  }

  taskContext(job: Job) {
    const row = this.stepRow(job.roomId, job.stepId!);
    const step = this.stepFromRow(row);
    const plan = this.plan(job.roomId, row.planId);
    const { inputs = [], teamInputs } = JSON.parse(row.config) as StepConfig;
    const dependencies = this.steps(row.planId).filter((candidate) => step.dependsOn.includes(candidate.key));
    const previousVersion = step.artifactId && step.artifactVersion
      ? { id: step.artifactId, version: step.artifactVersion }
      : null;
    return { step, plan, inputs, teamInputs, dependencies, previousVersion };
  }

  finishStep(job: Job, agent: RoomAgent, content: string) {
    this.store.transaction(() => {
      if (agent.role !== 'worker') throw new Problem(400, '只有子 Agent 可以执行步骤');
      if (!this.finishJob(job)) return;
      const row = this.stepRow(job.roomId, job.stepId!);
      if (row.attempt !== job.attempt || row.status !== 'running') throw new Problem(409, '执行尝试已过期');
      const step = this.stepFromRow(row);
      const existing = step.artifactId ? this.project.findResource(job.roomId, step.artifactId) : undefined;
      const artifact = this.project.writeResource(job.roomId, {
        name: stepArtifactName(step.title), kind: 'artifact', mime: 'text/markdown', content: Buffer.from(content), authorName: agent.name,
      }, existing);
      this.store.run('UPDATE steps SET status = ?, artifact_id = ?, artifact_version = ?, error = NULL WHERE id = ?',
        step.requiresReview ? 'review' : 'complete', artifact.id, artifact.version, step.id);
      this.project.appendMessage(job.roomId, {
        authorType: 'agent', authorId: agent.id, authorName: agent.name, planId: row.planId,
        text: step.requiresReview
          ? `提交了「${step.title}」v${artifact.version}，等待人工审核。`
          : `完成了「${step.title}」v${artifact.version}。`,
      });
      if (step.requiresReview) {
        this.requestReview(job.roomId, row.planId, { ...step, status: 'review', artifactVersion: artifact.version });
      } else this.advance(job.roomId, row.planId);
      this.project.event(job.roomId);
    });
  }
}
