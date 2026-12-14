import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Agent, AgentRun, AgentRunDetailResponse, AgentRunEvent, Memory, MemorySuggestion, Message, Person, Plan, PlanInput, Resource, Room, RoomRole, RoomSnapshot, Team, TeamResource } from '../shared/contracts.js';
import { planDepths } from '../shared/plan-graph.js';
import { createApi } from '../server/api.js';
import { Project } from '../server/project.js';
import { createLangfuseExporter, type RunTraceData } from '../server/langfuse.js';
import type { RunRequest, Runtime } from '../server/runtime.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Workflow } from '../server/workflow.js';

async function until<T>(read: () => Promise<T>, check: (value: T) => boolean) {
  const end = Date.now() + 4000;
  do {
    const value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (Date.now() < end);
  throw new Error('Timed out waiting for the expected state');
}

test('two browser identities share chat, enforce group scope and review the right attempt', async (t) => {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const calls: RunRequest[] = [];
  let releaseFirstDraft = () => {};
  const toolReads: string[] = [];
  const runtime: Runtime = {
    name: 'demo',
    async run(call) {
      calls.push(call);
      const input = JSON.parse(call.prompt);
      if (input.from?.text === '转交主 Agent') {
        return call.system.includes('"role":"worker"')
          ? '我会把问题交给负责人。\n<COWORK_ACTION>{"type":"forward"}</COWORK_ACTION>'
          : '负责人已收到。';
      }
      if (input.step) {
        const source = input.teamMaterials.find(({ name }: { name: string }) => name === '交付模板.md');
        if (source) toolReads.push(JSON.parse(await call.readResource!(source.id)).text);

        call.onObservation?.({ kind: 'tool_started', detail: { tool: 'read_material' } });
        call.onObservation?.({ kind: 'tool_complete', detail: { tool: 'read_material' } });
        call.onObservation?.({ kind: 'tool_failed', detail: { tool: 'read_material', toolError: '资料未授权。' } });
        call.onObservation?.({ kind: 'tool_result_received', detail: { tool: 'read_material', result: 'error' } });
        call.onProgress?.();
        call.onObservation?.({ kind: 'model_generation', detail: { result: 'complete', stopReason: 'max_tokens' } });
        call.onText?.(`正在生成「${input.step.title}」`);
        if (input.attempt === 1 && input.step.title === '草稿') {
          await new Promise<void>((resolve) => { releaseFirstDraft = resolve; });
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        return `# ${input.step.title}\n\n第 ${input.attempt} 次尝试`;
      }
      return '已收到消息。';
    },
  };
  const worker = new Worker(workflow, runtime);
  const handle = createApi(worker);
  t.after(() => {
    worker.close();
    store.db.close();
  });
  worker.start();

  class ResponseProbe extends EventEmitter {
    status = 0;
    headersSent = false;
    writableEnded = false;
    writableNeedDrain = false;
    chunks: string[] = [];
    writeHead(status: number) {
      this.status = status;
      this.headersSent = true;
    }
    write(chunk: string) {
      this.chunks.push(chunk);
      return true;
    }
    end(chunk?: string) {
      if (chunk) this.write(chunk);
      this.writableEnded = true;
      this.emit('close');
    }
  }

  async function dispatch(path: string, token: string, method: string, payload?: unknown, handler = handle,
    { host = '127.0.0.1', localAddress = '127.0.0.1', origin = '' } = {}) {
    const headers: Record<string, string> = { host };
    if (origin) headers.origin = origin;
    if (token) headers.authorization = `Bearer ${token}`;
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const input = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))];
    const request = Object.assign(Readable.from(input), { headers, method, url: '/api' + path, socket: { localAddress } });
    const response = new ResponseProbe();
    await handler(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    return response;
  }

  async function api<T>(path: string, token = '', method = 'GET', payload?: unknown, expected = 200): Promise<T> {
    const response = await dispatch(path, token, method, payload);
    const data = JSON.parse(response.chunks.join(''));
    assert.equal(response.status, expected, JSON.stringify(data));
    return data as T;
  }

  const people = await api<Person[]>('/people');
  assert.deepEqual(people.map(({ name, role }) => [name, role]), [['varsha', 'admin'], ['siena', 'member']]);
  const lan = createApi(worker, { allowIpAccess: true });
  const address = { host: '192.0.2.5:4317', localAddress: '::ffff:192.0.2.5', origin: 'http://192.0.2.5:4317' };
  assert.equal((await dispatch('/health', '', 'GET', undefined, handle, address)).status, 403);
  assert.equal((await dispatch('/health', '', 'GET', undefined, lan, address)).status, 200);
  assert.equal((await dispatch('/health', '', 'GET', undefined, lan, { ...address, host: 'rebind.example.test:4317' })).status, 403);
  assert.equal((await dispatch('/health', '', 'GET', undefined, lan, { ...address, origin: 'http://another.example.test' })).status, 403);
  const select = (personId: string) => api<{ token: string }>('/identity', '', 'POST', { personId });
  const [{ token: varsha }, { token: siena }] = await Promise.all([select('varsha'), select('siena')]);
  await api('/people', siena, 'POST', { name: 'new person', role: 'member' }, 403);
  const added = await api<Person>('/people', varsha, 'POST', { name: 'another member', role: 'member' });
  assert.equal((await api<Person[]>('/people')).at(-1)?.id, added.id);

  const lead = await api<Agent>('/agents', varsha, 'POST', { name: '负责人' });
  const writer = await api<Agent>('/agents', varsha, 'POST', { name: '执行者', capabilities: ['写作'] });
  const team = await api<Team>('/teams', varsha, 'POST', { name: '需求团队', leadId: lead.id, workerIds: [writer.id] });
  const first = await api<Room>('/rooms', varsha, 'POST', { name: '需求协作', teamId: team.id, people: ['siena'] });
  const second = await api<Room>('/rooms', varsha, 'POST', { name: '独立项目', teamId: team.id, people: [] });
  const load = () => api<RoomSnapshot>(`/rooms/${first.id}`, siena);
  await api(`/rooms/${second.id}`, siena, 'GET', undefined, 404);
  const other = await api<RoomSnapshot>(`/rooms/${second.id}`, varsha);
  const rolesPath = `/rooms/${first.id}/roles`;
  const binding = { name: '产品负责人', memberIds: ['siena'] };
  await api(rolesPath, siena, 'POST', binding, 403);
  await api(rolesPath, varsha, 'POST', { ...binding, memberIds: [added.id] }, 400);
  const role = await api<RoomRole>(rolesPath, varsha, 'POST', binding);
  assert.equal((await load()).canManageRoles, false);
  assert.deepEqual((await load()).roles.at(-1), role);
  const path = rolesPath + '/' + role.id;
  const edited = await api<RoomRole>(path, varsha, 'PUT', { ...binding, memberIds: ['siena', 'varsha'], version: role.version });
  assert.deepEqual(edited.memberIds, ['siena', 'varsha']);
  await api(path, varsha, 'DELETE', { version: role.version }, 409);
  await api(path, varsha, 'DELETE', { version: edited.version });
  await api(`/rooms/${second.id}/members`, varsha, 'POST', { people: [added.id] });
  await api(`/rooms/${second.id}/members/${added.id}`, varsha, 'DELETE');
  assert.equal((await api<RoomSnapshot>(`/rooms/${second.id}`, varsha)).members.length, 1);
  const initial = await load();
  assert.notEqual(other.agents[0].id, initial.agents[0].id);
  assert.equal(other.agents[0].definitionId, initial.agents[0].definitionId);
  const main = initial.agents.find((agent) => agent.role === 'lead')!;
  const sub = initial.agents.find((agent) => agent.role === 'worker')!;

  const events = await dispatch(`/rooms/${first.id}/events?after=${initial.cursor}`, siena, 'GET');
  t.after(() => events.end());
  assert.equal(events.status, 200);
  assert.match(events.chunks.join(''), /connected/);
  const human = await api<Message>(`/rooms/${first.id}/messages`, varsha, 'POST', { text: '讨论文档范围', clientKey: 'plain-1' });
  await until(async () => events.chunks.join(''), (data) => data.includes('event: refresh'));
  events.end();
  assert.equal((await load()).messages.at(-1)?.authorId, 'varsha');
  assert.equal(calls.length, 0);
  const repeated = await api<Message>(`/rooms/${first.id}/messages`, varsha, 'POST', { text: '讨论文档范围', clientKey: 'plain-1' });
  assert.equal(repeated.id, human.id);
  await api(`/rooms/${first.id}/messages`, siena, 'POST', { text: '范围', clientKey: 'invalid-at', targetId: other.agents[0].id }, 400);
  await api(`/rooms/${first.id}/messages`, siena, 'POST', { text: '转交主 Agent', clientKey: 'target-1', targetId: sub.id, replyId: human.id });
  await until(load, (snapshot) => snapshot.messages.some((message) => message.text === '负责人已收到。'));
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /"author":"siena"/);
  assert.match(calls[1].prompt, /"forwarded":true/);

  const runsPath = `/rooms/${first.id}/agent-runs`;
  const records = await api<AgentRun[]>(`${runsPath}?agentId=${sub.id}`, siena);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'complete');
  const traceUrl = 'https://langfuse.example.test/project/imported/traces/' + records[0].id;
  workflow.runs.exportResult(first.id, records[0].id, 'sent', traceUrl);
  const runPath = `${runsPath}/${records[0].id}`;
  const logged = await api<AgentRunDetailResponse>(runPath, siena);
  assert.equal(logged.langfuseEnabled, false);
  assert.equal(logged.run.traceUrl, traceUrl);
  const exporter = createLangfuseExporter({ LANGFUSE_PUBLIC_KEY: 'test-public', LANGFUSE_SECRET_KEY: 'test-secret' });
  const configured = createApi(new Worker(workflow, runtime, 3, undefined, exporter));
  const configuredLog = await dispatch(runPath, siena, 'GET', undefined, configured);
  assert.equal(configuredLog.status, 200);
  assert.equal(JSON.parse(configuredLog.chunks.join('')).langfuseEnabled, true);
  assert.deepEqual(logged.events.map((event) => event.kind), ['started', 'demo_response', 'complete']);
  assert.equal(logged.run.model, null);
  assert.match(JSON.stringify(logged), /转交主 Agent/);
  await api(`/rooms/${second.id}/agent-runs/${records[0].id}`, varsha, 'GET', undefined, 404);


  const material = await api<Resource>(`/rooms/${first.id}/resources`, siena, 'POST',
    { name: '背景.md', text: '最初的项目要求', kind: 'memory' });
  await api(`/rooms/${second.id}/resources/${material.id}/versions`, varsha, 'GET', undefined, 404);
  const teamFiles = `/teams/${team.id}/resources`;
  await api(teamFiles, siena, 'POST', { name: '手写.md', text: '不走上传' }, 400);
  const template = await api<TeamResource>(teamFiles, siena, 'POST', {
    name: '交付模板.md', description: '写作步骤使用', base64: Buffer.from('团队模板初版').toString('base64'),
  });
  assert.equal((await api<TeamResource[]>(teamFiles, varsha))[0].id, template.id);
  const ownFile = await dispatch(teamFiles + '/' + template.id + '/content', siena, 'GET');
  assert.equal(ownFile.status, 200);
  assert.equal(ownFile.chunks.join(''), '团队模板初版');
  const planInput: PlanInput = { title: '需求计划', goal: '整理需求', steps: [
    { key: 'draft', title: '草稿', instructions: '整理需求', acceptance: '明确范围', capability: '写作',
      agentId: sub.id, requiresReview: true, reviewerId: 'siena', dependsOn: [], resourceIds: [material.id, template.id] },
    { key: 'final', title: '定稿', instructions: '生成定稿', acceptance: '', capability: '写作',
      agentId: sub.id, requiresReview: false, reviewerId: null, dependsOn: ['draft'], resourceIds: [] },
  ] };
  const draft = await api<Plan>(`/rooms/${first.id}/plans`, varsha, 'POST', planInput);
  const { id: planId } = draft;
  const taskMemories = `/rooms/${first.id}/memories/task/${planId}`;
  const roomAgentMemories = `/rooms/${first.id}/memories/agent/${sub.id}`;
  const agentMemories = `/agents/${writer.id}/memories`;
  const teamMemories = `/teams/${team.id}/memories`;
  const note = { title: '写作偏好', content: '保留出处' };
  await api(roomAgentMemories, siena, 'POST', note, 403);
  await api(`/rooms/${first.id}/memories/team/${team.id}`, siena, 'POST', note, 403);
  const candidate = await api<Memory>(taskMemories, siena, 'POST', { ...note, suggestFor: sub.id });
  assert.equal(candidate.suggestedAgentId, writer.id);
  assert.deepEqual(await api<Memory[]>(roomAgentMemories, siena), []);
  await api(`${taskMemories}/${candidate.id}/promote`, siena, 'POST', { scope: 'agent', agentId: sub.id, version: 1 }, 404);
  assert.deepEqual(await api<MemorySuggestion[]>(teamMemories + '/suggestions', siena), []);
  assert.equal((await api<MemorySuggestion[]>(agentMemories + '/suggestions', siena))[0].id, candidate.id);
  const promoted = await api<Memory>(`${agentMemories}/${candidate.id}/accept-suggestion`, siena, 'POST', { version: 1 });
  assert.equal((await api<Memory[]>(roomAgentMemories, siena))[0].id, promoted.id);
  assert.deepEqual(await api<MemorySuggestion[]>(agentMemories + '/suggestions', siena), []);
  await api(`${roomAgentMemories}/${promoted.id}`, siena, 'PUT', { ...note, version: 1 }, 403);
  const changedNote = await api<Memory>(`${agentMemories}/${promoted.id}`, siena, 'PUT', { ...note, content: '标出原文', version: 1 });
  assert.equal(changedNote.version, 2);
  const siblingTeam = await api<Team>('/teams', varsha, 'POST', { name: '第二团队', leadId: lead.id, workerIds: [writer.id] });
  const siblingTeamFiles = `/teams/${siblingTeam.id}/resources`;
  await api(siblingTeamFiles, siena, 'GET', undefined, 403);
  await api(siblingTeamFiles + '/' + template.id + '/versions', varsha, 'GET', undefined, 404);
  const siblingRoom = await api<Room>('/rooms', varsha, 'POST', { name: '团队协作', teamId: siblingTeam.id, people: [] });
  const siblingSnapshot = await api<RoomSnapshot>(`/rooms/${siblingRoom.id}`, varsha);
  const siblingWriter = siblingSnapshot.agents.find((agent) => agent.definitionId === writer.id)!;
  assert.equal((await api<Memory[]>(`/rooms/${siblingRoom.id}/memories/agent/${siblingWriter.id}`, varsha))[0].id, changedNote.id);
  const forbidden = structuredClone(planInput);
  forbidden.steps[0].agentId = main.id;
  const invalidDraft = await api<Plan>(`/rooms/${first.id}/plans`, varsha, 'POST', forbidden);
  await api(`/rooms/${first.id}/plans/${invalidDraft.id}/start`, varsha, 'POST', { version: invalidDraft.version }, 400);
  await api(`/rooms/${first.id}/plans/${planId}/start`, varsha, 'POST', { ...planInput, version: draft.version }, 400);
  const firstStream = await dispatch(`/rooms/${first.id}/events`, siena, 'GET');
  const otherStream = await dispatch(`/rooms/${second.id}/events`, varsha, 'GET');
  t.after(() => { firstStream.end(); otherStream.end(); });
  const started = await api<Plan>(`/rooms/${first.id}/plans/${planId}/start`, varsha, 'POST', { version: draft.version });
  const step = started.steps[0];
  const expectedDraft = new RegExp(`"stepId":"${step.id}","attempt":1,"text":"正在生成「草稿」"`);
  assert.match(firstStream.chunks.join(''), expectedDraft);
  assert.match(firstStream.chunks.join(''), /"activity":"reading"/);
  assert.match(firstStream.chunks.join(''), /"activity":"read"/);
  assert.match(firstStream.chunks.join(''), /"activity":"processing"/);
  assert.doesNotMatch(otherStream.chunks.join(''), expectedDraft);
  await api(`/rooms/${second.id}/steps/${step.id}/cancel`, varsha, 'POST', { attempt: 1 }, 409);
  const reopened = await dispatch(`/rooms/${first.id}/events`, varsha, 'GET');
  t.after(() => reopened.end());
  assert.match(reopened.chunks.join(''), expectedDraft);
  assert.match(reopened.chunks.join(''), /"lastTool":\{"name":"read_material","status":"failed","error":"资料未授权。"\}/);
  assert.match(reopened.chunks.join(''), /"modelStopReason":"max_tokens"/);
  await api(`/rooms/${first.id}/resources/${material.id}`, varsha, 'PUT',
    { name: '背景.md', kind: 'memory', text: '更新后的项目要求', expectedVersion: 1 });
  const newTemplate = await api<TeamResource>(teamFiles + '/' + template.id, siena, 'PUT', {
    name: '交付模板新版.md', description: '新版说明', base64: Buffer.from('团队模板第二版').toString('base64'), expectedVersion: 1,
  });
  assert.equal(newTemplate.version, 2);
  await api(teamFiles + '/' + template.id, siena, 'PUT', { name: newTemplate.name, base64: Buffer.from('过期编辑').toString('base64'), expectedVersion: 1 }, 409);
  releaseFirstDraft();
  const readPlan = async () => (await load()).plans.find((plan) => plan.id === planId)!;
  const waiting = await until(readPlan, (plan) => plan.steps[0].status === 'review');
  assert.match(reopened.chunks.join(''), new RegExp(`"stepId":"${step.id}","attempt":1,"text":"","done":true`));
  assert.deepEqual(worker.liveReplies(first.id), []);
  assert.equal(waiting.steps[1].status, 'pending');
  const reviewRequests = async () => (await load()).messages.filter(({ reviewRequest }) => reviewRequest);
  const [firstRequest] = await reviewRequests();
  assert.equal(firstRequest.authorId, main.id);
  assert.equal(firstRequest.planId, planId);
  assert.deepEqual(firstRequest.reviewRequest, { stepId: step.id, attempt: 1, artifactVersion: 1, reviewerIds: ['siena'] });
  store.run('DELETE FROM message_mentions WHERE message_id = ?', firstRequest.id);
  store.run('DELETE FROM messages WHERE id = ?', firstRequest.id);
  workflow.recover();
  workflow.recover();
  assert.deepEqual((await reviewRequests()).map(({ reviewRequest }) => reviewRequest), [firstRequest.reviewRequest]);
  const reviewPath = `/rooms/${first.id}/steps/${step.id}/review`;
  const approveV1 = { decision: 'approve', attempt: 1, artifactVersion: 1 };
  await api(reviewPath, varsha, 'POST', approveV1, 403);
  await api(reviewPath, siena, 'POST', { ...approveV1, decision: 'reject', feedback: '请补上范围' });
  await until(readPlan, (plan) => plan.steps[0].status === 'review' && plan.steps[0].attempt === 2);
  assert.deepEqual((await reviewRequests()).map(({ reviewRequest }) => reviewRequest?.artifactVersion), [1, 2]);
  await api(reviewPath, siena, 'POST', approveV1, 409);
  await api(reviewPath, siena, 'POST', { ...approveV1, attempt: 2, artifactVersion: 2 });
  const completed = await until(readPlan, (plan) => plan.status === 'complete');
  assert.equal(completed.steps[0].reviews.length, 2);
  assert.equal(completed.steps[1].status, 'complete');
  const retryCall = calls.map((call) => JSON.parse(call.prompt)).find((input) => input.attempt === 2);
  assert.match(retryCall.inputs[0].excerpt, /最初的项目要求/);
  assert.match(retryCall.inputs[1].excerpt, /团队模板初版/);
  assert.deepEqual(toolReads, ['团队模板初版', '团队模板初版', '团队模板初版']);
  assert.equal(retryCall.revision.feedback, '请补上范围');
  assert.equal(calls.filter((call) => JSON.parse(call.prompt).step).length, 3);
});

test('interrupted executions are recoverable and only one retry enters the queue', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-test-db-'));
  const path = join(directory, 'test.sqlite');
  let store = new Store(path);
  try {
    let project = new Project(store);
    let workflow = new Workflow(project);
    const basics = { description: '', capabilities: [], instructions: '', skill: '', model: '' };
    const lead = project.saveAgent({ name: 'lead', ...basics });
    const team = project.saveTeam({ name: 'team', description: '', leadId: lead.id, workerIds: [], instructions: '',
      skill: '', knowledge: '', shareMaterials: true });
    const actor = project.person('varsha');
    const room = project.createRoom(actor, { name: 'room', teamId: team.id, people: [] });
    project.say(room.id, actor, { text: '提问', replyId: null, targetId: project.roomAgents(room.id)[0].id, clientKey: '1' });
    const first = workflow.claim(2);
    assert(first);
    store.db.close();
    store = new Store(path);
    project = new Project(store);
    workflow = new Workflow(project);
    workflow.recover();
    assert.equal(project.chatJobs(room.id)[0].status, 'failed');
    workflow.retryChat(room.id, first.id);
    assert.throws(() => workflow.retryChat(room.id, first.id));
    assert.equal(workflow.claim(2)?.id, first.id);
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('independent steps can run together and only explicitly marked steps require review', async (t) => {
  const store = new Store(':memory:');
  const project = new Project(store);
  const flow = new Workflow(project);
  const gate: Array<() => void> = [];
  const worker = new Worker(flow, {
    name: 'demo',
    async run() {
      await new Promise<void>((resolve) => gate.push(resolve));
      return '# 产物';
    },
  });
  t.after(() => {
    worker.close();
    store.db.close();
  });
  const basics = { description: '', capabilities: [], instructions: '', skill: '', model: '' };
  const lead = project.saveAgent({ name: 'Lead', ...basics });
  const firstWorker = project.saveAgent({ name: 'Worker 1', ...basics });
  const secondWorker = project.saveAgent({ name: 'Worker 2', ...basics });
  const team = project.saveTeam({ name: 'Team', description: '', leadId: lead.id, workerIds: [firstWorker.id, secondWorker.id],
    instructions: '', skill: '', knowledge: '', shareMaterials: true });
  const actor = project.person('varsha');
  store.run("UPDATE team_versions SET config = json_set(config, '$.requireReview', json('true')) WHERE team_id = ?", team.id);
  const room = project.createRoom(actor, { name: 'Room', teamId: team.id, people: [] });
  const plan: PlanInput = { title: 'Work', goal: 'Review in parallel', steps: project.roomAgents(room.id).flatMap((agent, index) =>
    agent.role === 'lead' ? [] : [{ key: String(index), title: agent.name, instructions: 'Draft', acceptance: '',
      capability: '', agentId: agent.id, dependsOn: [], requiresReview: agent.name === 'Worker 2', reviewerId: 'varsha', resourceIds: [] }]) };
  const draft = flow.createManual(room.id, actor, plan);
  assert.deepEqual(draft.steps.map(({ requiresReview }) => requiresReview), [false, true]);
  flow.start(room.id, draft.id, actor, draft.version);
  worker.start();
  assert.equal(gate.length, 2);
  assert(flow.plans(room.id)[0].steps.every((step) => step.status === 'running'));
  assert.deepEqual(flow.runs.list(room.id, { limit: 10 }).map((run) => run.timeoutMs), [null, null]);
  gate.forEach((finish) => finish());
  await until(async () => flow.plans(room.id)[0], (running) =>
    running.steps[0].status === 'complete' && running.steps[1].status === 'review');
});

test('chat updates the same draft and approval releases only the dependent branch', async (t) => {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const actor = project.person('varsha');
  const reviewer = project.person('siena');
  const config = { description: '', capabilities: [], instructions: '', skill: '', model: '' };
  const lead = project.saveAgent({ name: 'Lead', ...config });
  const worker = project.saveAgent({ name: 'Worker', ...config });
  const team = project.saveTeam({ name: 'Team', leadId: lead.id, workerIds: [worker.id], description: '',
    instructions: '', skill: '交付前由负责人审阅设计。', knowledge: '', shareMaterials: true });
  const room = project.createRoom(actor, { name: 'Room', teamId: team.id, people: [reviewer.id] });
  const members = project.roomAgents(room.id);
  const leadId = members.find(({ role }) => role === 'lead')!.id;
  const executor = members.find(({ role }) => role === 'worker')!;
  const designRole = workflow.saveRole(room.id, actor, { name: '设计负责人', description: '确认设计', memberIds: [reviewer.id] });
  const input: PlanInput = {
    title: '从范围到交付', goal: '按并行路径交付',
    steps: [
      { key: 'delivery', title: '实现', dependsOn: ['design'] },
      { key: 'research', title: '调研', dependsOn: ['scope'] },
      { key: 'scope', title: '范围确认', dependsOn: [] },
      { key: 'design', title: '设计', dependsOn: ['scope'] },
    ].map((step) => ({ ...step, instructions: '交付可审核产物', acceptance: '内容完整', capability: '',
      agentId: executor.id, requiresReview: step.key === 'design', reviewerRoleIds: step.key === 'design' ? [designRole.id] : [],
      resourceIds: [] })),
  };
  const runner = new Worker(workflow, {
    name: 'demo',
    async run(request) {
      assert.match(request.system, /name: task-planning/);
      assert.match(request.prompt, /交付前由负责人审阅设计/);
      const context = JSON.parse(request.prompt);
      const message = context.from.text as string;
      const plan = structuredClone(input);
      assert.match(request.system, /reviewerRoleIds/);
      assert.deepEqual(context.roomRoles.at(-1), designRole);
      if (context.draft) {
        const step = context.draft.steps.find((item: { key: string }) => item.key === 'design');
        assert.deepEqual(step.reviewerRoleIds, [designRole.id]);
        assert(!('reviewerIds' in step));
      }
      if (message === '设计改为全员确认') return `已更新设计的确认人。\n<COWORK_ACTION>${JSON.stringify({
        type: 'reviewers', planId: context.draft.id, stepKey: 'design', reviewerRoleIds: ['all-members'],
      })}</COWORK_ACTION>`;
      if (message === '测试无效计划') plan.steps.find(({ key }) => key === 'scope')!.dependsOn = ['delivery'];
      else if (message === '把实现改成交付') {
        assert.equal(context.referenced.planId, context.draft.id);
        assert.equal(context.draft.steps[0].instructions, input.steps[0].instructions);
        plan.steps[0].title = '交付';
      } else assert(message === '误建同名草案' || message.endsWith('保留最后的审核要求'));
      return `我已整理流程。\n<COWORK_ACTION>${JSON.stringify({ type: 'plan', plan })}</COWORK_ACTION>`;
    },
  });
  t.after(async () => { await runner.close(); store.db.close(); });
  const ask = (text: string, clientKey: string, replyId: string | null = null) => {
    project.say(room.id, actor, { targetId: leadId, text, clientKey, replyId });
    runner.kick();
  };
  ask('测试无效计划', 'invalid');
  await until(async () => project.messages(room.id), (messages) => messages.some(({ text }) => text.includes('步骤依赖存在循环')));
  assert.deepEqual(workflow.plans(room.id), []);
  ask('请按以下需求执行。'.repeat(180) + '保留最后的审核要求', 'valid');
  const [draft] = await until(async () => workflow.plans(room.id), (plans) => plans.length === 1);
  assert.equal(draft.status, 'draft');
  assert.deepEqual(Object.fromEntries(planDepths(draft.steps)), { scope: 0, design: 1, delivery: 2, research: 1 });
  ask('误建同名草案', 'duplicate');
  await until(async () => project.messages(room.id), (messages) => messages.some(({ text }) => text.includes('已有同名未完成的计划')));
  assert.deepEqual(workflow.plans(room.id).map(({ id }) => id), [draft.id]);
  const planMessage = project.messages(room.id).find(({ planId }) => planId === draft.id)!;
  ask('把实现改成交付', 'revise', planMessage.id);
  const [revision] = await until(async () => workflow.plans(room.id), (plans) => plans.some(({ version }) => version === 2));
  assert.deepEqual(workflow.plans(room.id).map(({ id }) => id), [draft.id]);
  assert.equal(revision.steps[0].title, '交付');
  ask('设计改为全员确认', 'reviewers', planMessage.id);
  const [confirmedDraft] = await until(async () => workflow.plans(room.id), (plans) => plans.some(({ version }) => version === 3));
  assert.deepEqual(confirmedDraft.steps.map(({ key, dependsOn }) => ({ key, dependsOn })),
    revision.steps.map(({ key, dependsOn }) => ({ key, dependsOn })));
  assert.deepEqual(confirmedDraft.steps.find(({ key }) => key === 'design')!.reviewerIds.sort(), ['siena', 'varsha']);
  assert(confirmedDraft.steps.filter(({ key }) => key !== 'design').every(({ reviewerIds }) => reviewerIds.length === 0));
  assert.equal(workflow.claim(2), undefined);
  assert.throws(() => workflow.start(room.id, draft.id, actor, draft.version), /草案已更新/);
  await runner.close();

  workflow.start(room.id, draft.id, actor, confirmedDraft.version);
  assert.throws(() => workflow.start(room.id, draft.id, actor, confirmedDraft.version), /已经启动/);
  const step = (key: string) => workflow.plans(room.id)[0].steps.find((item) => item.key === key)!;
  const claim = () => workflow.claim(2)!;
  const finish = (job: Parameters<typeof workflow.finishStep>[0]) => workflow.finishStep(job, executor, '# 阶段产物');
  const scope = claim();
  assert.equal(scope.stepId, step('scope').id);
  finish(scope);
  const research = claim();
  const design = claim();
  assert.equal(research.stepId, step('research').id);
  assert.equal(design.stepId, step('design').id);
  finish(design);
  assert.equal(step('design').status, 'review');
  const request = project.messages(room.id).findLast(({ reviewRequest }) => reviewRequest);
  assert.deepEqual(request?.reviewRequest?.reviewerIds.toSorted(), ['siena', 'varsha']);
  assert.equal(step('delivery').status, 'pending');
  assert.equal(workflow.claim(2), undefined);

  const decide = (person: Person, decision: 'approve' | 'reject', attempt: number, artifactVersion: number) =>
    workflow.review(room.id, design.stepId!, person, { decision, attempt, artifactVersion, feedback: decision === 'reject' ? '补充设计' : '' });
  decide(actor, 'approve', 1, 1);
  assert.equal(step('design').status, 'review');
  assert.equal(step('delivery').status, 'pending');
  assert.throws(() => decide(actor, 'approve', 1, 1), /已确认过/);
  decide(reviewer, 'reject', 1, 1);
  finish(claim());
  assert.throws(() => decide(reviewer, 'approve', 1, 1), /版本已处理或已更新/);
  decide(reviewer, 'approve', 2, 2);
  assert.equal(step('delivery').status, 'pending');
  decide(actor, 'approve', 2, 2);
  assert.equal(step('research').status, 'running');
  const delivery = claim();
  assert.equal(delivery.stepId, step('delivery').id);
  finish(delivery);
  assert.equal(workflow.plans(room.id)[0].status, 'active');
  finish(research);
  assert.equal(workflow.plans(room.id)[0].status, 'complete');
});

test('a reviewer can request a new artifact version from the assigned Agent in chat', async (t) => {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const actor = project.person('varsha');
  const colleague = project.person('siena');
  const config = { description: '', capabilities: [], instructions: '', skill: '', model: '' };
  const lead = project.saveAgent({ name: 'Lead', ...config });
  const definition = project.saveAgent({ name: 'PM', ...config });
  const team = project.saveTeam({ name: 'Team', description: '', leadId: lead.id, workerIds: [definition.id],
    instructions: '', skill: '', knowledge: '', shareMaterials: true });
  const room = project.createRoom(actor, { name: 'Room', teamId: team.id, people: [colleague.id] });
  const pm = project.roomAgents(room.id).find(({ role }) => role === 'worker')!;
  const base = { instructions: '交付运营产物', acceptance: '内容完整', agentId: pm.id, capability: '', resourceIds: [] };
  const draft = workflow.createManual(room.id, actor, { title: '运营计划', goal: '提交运营计划', steps: [
    { ...base, key: 'outline', title: '运营大纲', dependsOn: [], requiresReview: true, reviewerId: actor.id },
    { ...base, key: 'full', title: '完整计划', dependsOn: ['outline'], requiresReview: false, reviewerId: null },
  ] });
  workflow.start(room.id, draft.id, actor, draft.version);
  const current = () => workflow.plans(room.id)[0].steps;
  const runner = new Worker(workflow, {
    name: 'demo',
    async run(request) {
      const input = JSON.parse(request.prompt);
      if (input.step) {
        if (input.attempt === 1) return '# 大纲初稿';
        assert.match(input.revision.previous.excerpt, /大纲初稿/);
        assert.equal(input.revision.feedback, '更新大纲格式与标题层级');
        return '# 大纲新版';
      }
      assert.match(request.system, /name: artifact-revision/);
      const [artifact] = input.reviewableArtifacts;
      assert.equal(artifact.title, '运营大纲');
      assert.equal(artifact.canRequestChanges, input.from.author === actor.name);
      const action = { type: 'revise_artifact', stepId: artifact.stepId, attempt: 1, artifactVersion: 1, feedback: '更新大纲格式与标题层级' };
      return `收到。\n<COWORK_ACTION>${JSON.stringify(action)}</COWORK_ACTION>`;
    },
  });
  t.after(async () => { await runner.close(); store.db.close(); });
  runner.kick();
  const load = async () => current();
  const [first] = await until(load, ([step]) => step.status === 'review');
  const ask = (person: Person, clientKey: string) => {
    project.say(room.id, person, { text: '请生成新版大纲', clientKey, targetId: pm.id, replyId: null });
    runner.kick();
  };
  ask(colleague, 'unauthorized');
  await until(async () => project.messages(room.id), (messages) => messages.some(({ text }) => text.includes('当前无法返工')));
  assert.equal(current()[0].attempt, 1);
  ask(actor, 'revise');
  const [second, downstream] = await until(load, ([step]) => step.status === 'review' && step.artifactVersion === 2);
  assert.equal(second.artifactId, first.artifactId);
  assert.equal(second.reviews[0].reviewerId, actor.id);
  assert.equal(downstream.status, 'pending');
  assert.equal(project.resourceContent(room.id, second.artifactId!, 1).content.toString(), '# 大纲初稿');
  assert.equal(project.resourceContent(room.id, second.artifactId!, 2).content.toString(), '# 大纲新版');
  ask(actor, 'stale');
  await until(async () => project.messages(room.id), (messages) => messages.filter(({ text }) => text.includes('当前无法返工')).length === 2);
  assert.equal(current()[0].artifactVersion, 2);
  assert.equal(current()[0].attempt, 2);
});

test('chat progress refreshes the idle deadline and late output cannot affect a retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const calls: Array<{ request: RunRequest; finish: (response: string) => void }> = [];
  const exports: Array<{ id: string; status: AgentRun['status']; startSent: boolean | undefined }> = [];
  const worker = new Worker(workflow, {
    name: 'sdk',
    run(request) {
      return new Promise((resolve) => calls.push({ request, finish: resolve }));
    },
  }, 1, { chatIdle: 120_000, stepIdle: 200 }, async (_roomId, run, _events, startSent) => {
    exports.push({ id: run.id, status: run.status, startSent });
    return null;
  });
  t.after(async () => {
    await worker.close();
    store.db.close();
  });
  const actor = project.person('varsha');
  const lead = project.saveAgent({ name: 'Lead', description: '', capabilities: [], instructions: '', skill: '', model: 'test-model' });
  const team = project.saveTeam({ name: 'Team', leadId: lead.id, workerIds: [], description: '', instructions: '',
    skill: '', knowledge: '', shareMaterials: true });
  const room = project.createRoom(actor, { name: 'Room', teamId: team.id, people: [] });
  const targetId = project.roomAgents(room.id)[0].id;
  project.say(room.id, actor, { text: '曾经卡住的对话', clientKey: 'timeout', targetId, replyId: null });
  worker.kick();
  const load = () => workflow.runs.list(room.id, { limit: 10 });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(22_000);
  calls[0].request.onObservation?.({ kind: 'tool_result_received', detail: { tool: 'read_material', result: 'success' } });
  t.mock.timers.tick(100_000);
  assert(!calls[0].request.signal?.aborted);
  assert.equal(load()[0].status, 'running');
  calls[0].request.onProgress?.();
  t.mock.timers.tick(119_999);
  calls[0].request.onObservation?.({ kind: 'first_text' });
  calls[0].request.onText?.('首段回复');
  t.mock.timers.tick(119_999);
  assert(!calls[0].request.signal?.aborted);
  t.mock.timers.tick(1);
  await settle();
  const [timedOut] = load();
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.timeoutMs, null);
  assert.equal(timedOut.idleTimeoutMs, 120_000);
  assert(calls[0].request.signal?.aborted);
  assert.match(project.chatJobs(room.id)[0].error ?? '', /无进展超时/);
  assert.equal(project.chatJobs(room.id)[0].runStatus, 'timeout');
  workflow.retryChat(room.id, timedOut.jobId);
  worker.kick();
  assert.equal(calls.length, 2);
  calls[0].request.onObservation?.({ kind: 'model_turn', detail: { model: 'late-model' } });
  calls[0].finish('旧执行结果');
  calls[1].request.onObservation?.({ kind: 'result', detail: { usage: { inputTokens: 25, outputTokens: 9 } } });
  calls[1].finish('这次成功了');
  await settle();
  const attempts = load();
  assert.deepEqual(attempts.map(({ status, attempt }) => [status, attempt]), [['complete', 2], ['timeout', 1]]);
  assert(!project.messages(room.id).some((message) => message.text === '旧执行结果'));
  assert.deepEqual(workflow.runs.detail(room.id, timedOut.id).events.map((event) => event.kind),
    ['started', 'request', 'tool_result_received', 'first_text', 'timeout']);
  assert.equal(workflow.runs.detail(room.id, attempts[0].id).events.find((event) => event.kind === 'result')?.detail.usage?.inputTokens, 25);
  assert.equal(exports.length, 4);
  assert.deepEqual(exports.filter(({ id }) => id === timedOut.id).map(({ status, startSent }) => [status, startSent]),
    [['running', false], ['timeout', true]]);
  assert.deepEqual(exports.filter(({ id }) => id === attempts[0].id).map(({ status, startSent }) => [status, startSent]),
    [['running', false], ['complete', true]]);
});

test('step progress refreshes the idle deadline and members can cancel the current attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const calls: Array<{ request: RunRequest; finish: (text: string) => void }> = [];
  const worker = new Worker(workflow, { name: 'sdk', run: (request) => new Promise((finish) => calls.push({ request, finish })) });
  t.after(async () => {
    await worker.close();
    store.db.close();
  });
  const actor = project.person('varsha');
  const basics = { description: '', capabilities: [], instructions: '', skill: '', model: '' };
  const lead = project.saveAgent({ name: 'Lead', ...basics });
  const sub = project.saveAgent({ name: 'Worker', ...basics });
  const team = project.saveTeam({ name: 'Team', leadId: lead.id, workerIds: [sub.id], description: '', instructions: '',
    skill: '', knowledge: '', shareMaterials: true });
  const room = project.createRoom(actor, { name: 'Room', teamId: team.id, people: [] });
  const agentId = project.roomAgents(room.id).find(({ role }) => role === 'worker')!.id;
  const input: PlanInput = { title: 'Plan', goal: 'Deliver', steps: [{ key: 'draft', title: 'Draft', instructions: 'Write', acceptance: '',
    capability: '', agentId, dependsOn: [], requiresReview: false, reviewerId: null, resourceIds: [] }] };
  const plan = workflow.createManual(room.id, actor, input);
  const { id: stepId } = workflow.start(room.id, plan.id, actor, plan.version).steps[0];
  worker.kick();
  const run = () => workflow.runs.list(room.id, { stepId, limit: 1 })[0];
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  for (let part = 1; part <= 6; part++) {
    t.mock.timers.tick(110_000);
    calls[0].request.onText?.('输出'.repeat(part));
  }
  assert.equal(run().timeoutMs, null);
  assert.equal(run().idleTimeoutMs, 120_000);
  assert.equal(run().status, 'running');
  assert.equal(worker.liveReplies(room.id)[0].text, '输出'.repeat(6));
  t.mock.timers.tick(110_000);
  calls[0].request.onObservation?.({ kind: 'tool_complete', detail: { tool: 'read_material' } });
  t.mock.timers.tick(119_999);
  calls[0].request.onProgress?.();
  t.mock.timers.tick(119_999);
  assert(!calls[0].request.signal?.aborted);
  t.mock.timers.tick(1);
  assert(calls[0].request.signal?.aborted);
  await settle();
  assert.equal(run().status, 'timeout');
  assert.match(run().error ?? '', /无进展超时/);
  assert.match(project.messages(room.id).at(-1)?.text ?? '', /已生成的草稿\n输出输出/);

  workflow.retryStep(room.id, stepId);
  worker.kick();
  assert.throws(() => worker.cancelStep(room.id, stepId, 1), /已结束或已更换/);
  assert(!calls[1].request.signal?.aborted);
  calls[1].request.onText?.('新尝试草稿');
  worker.cancelStep(room.id, stepId, 2);
  assert(calls[1].request.signal?.aborted);
  calls[1].request.onText?.('迟到的输出');
  calls[1].finish('迟到的最终产物');
  await settle();
  assert.equal(run().status, 'cancelled');
  assert.equal(workflow.plans(room.id)[0].steps[0].status, 'cancelled');
  assert.equal(workflow.plans(room.id)[0].steps[0].artifactId, null);
  assert.deepEqual(worker.liveReplies(room.id), []);
  assert.match(project.messages(room.id).at(-1)?.text ?? '', /已取消.*\n\n已生成的草稿\n新尝试草稿/);
  assert.equal(workflow.retryStep(room.id, stepId).attempt, 3);
});

test('Langfuse exports full observations, preserves hierarchy, and retries transient requests', async () => {
  const requests: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:4328/api/public/otel/v1/traces');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Basic ' + Buffer.from('public:private').toString('base64'));
    assert.equal(new Headers(init?.headers).get('x-langfuse-ingestion-version'), '4');
    assert(init?.signal);
    requests.push(String(init?.body));
    return requests.length === 1 ? new Response(null, { status: 503 }) : Response.json({});
  };
  const env = { LANGFUSE_BASE_URL: 'http://127.0.0.1:4328', LANGFUSE_PUBLIC_KEY: 'public',
    LANGFUSE_SECRET_KEY: 'private', LANGFUSE_PROJECT_ID: 'local-demo' };
  const exporter = createLangfuseExporter(env, transport);
  assert(exporter?.observation);
  const run: AgentRun = {
    id: 'b2fb39b747004cb0ac9fdcb94617abb6', jobId: 'job-1', agentId: 'agent-1', agentName: 'Developer',
    kind: 'step', messageId: null, stepId: 'step-1', stepTitle: '开发实现', attempt: 1,
    runtime: 'sdk', model: 'test-model', status: 'timeout', startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:00:01.000Z', timeoutMs: null, idleTimeoutMs: 1000, error: '无进展超时',
    exportStatus: 'disabled', traceUrl: null,
  };
  const input = { system: '系统提示词', prompt: '用户业务输入' };
  const output = '已显示的模型回复';
  const toolFailure: AgentRunEvent = { id: 2, createdAt: run.finishedAt!, kind: 'tool_failed',
    detail: { tool: 'read_material', toolError: '资料未授权。' } };
  const turn: AgentRunEvent = { id: 3, createdAt: run.finishedAt!, kind: 'model_generation',
    detail: { model: 'test-model', result: 'complete', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 } } };
  const toolTrace = { startedAt: run.startedAt, input: { resourceId: 'resource-1' }, output: { isError: true } };
  const turnTrace = { startedAt: run.startedAt, input, output, metadata: { turn: 1 } };
  const trace: RunTraceData = { input, output, observations: new Map() };
  trace.observations.set(toolFailure.id, toolTrace);
  trace.observations.set(turn.id, turnTrace);
  const spans = () => JSON.parse(requests.at(-1)!).resourceSpans[0].scopeSpans[0].spans;
  const attr = (span: { attributes: Array<{ key: string; value: { stringValue: string } }> }, key: string) =>
    span.attributes.find((item) => item.key === key)?.value.stringValue;
  const url = await exporter('room-1', { ...run, status: 'running', finishedAt: null, error: null }, [], false, undefined, trace);
  assert.equal(url, `http://127.0.0.1:4328/project/local-demo/traces/${run.id}`);
  assert.equal(requests[0], requests[1]);
  const [start] = spans();
  assert.equal(start.name, 'Developer · 开发实现');
  assert.equal(attr(start, 'langfuse.observation.input'), JSON.stringify(input));

  await exporter.observation('room-1', run, toolFailure, toolTrace);
  const [tool] = spans();
  assert.equal(tool.parentSpanId, start.spanId);
  assert.equal(BigInt(tool.endTimeUnixNano) - BigInt(tool.startTimeUnixNano), 1_000_000_000n);
  assert.equal(attr(tool, 'langfuse.observation.input'), JSON.stringify(toolTrace.input));
  assert.equal(attr(tool, 'langfuse.observation.output'), JSON.stringify(toolTrace.output));
  assert.deepEqual(tool.status, { code: 2, message: '资料未授权。' });

  await exporter('room-1', run, [toolFailure, turn], true, new Set([toolFailure.id]), trace);
  const [summary, generation] = spans();
  assert.equal(spans().length, 2);
  assert.equal(summary.parentSpanId, start.spanId);
  assert.equal(summary.status.message, run.error);
  assert.equal(attr(summary, 'langfuse.observation.output'), JSON.stringify(output));
  assert.equal(generation.name, '模型调用 #1 · test-model');
  assert.deepEqual(JSON.parse(attr(generation, 'langfuse.observation.usage_details')!), {
    input: 10, output: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1,
  });

  const metadataOnly = createLangfuseExporter({ ...env, LANGFUSE_CAPTURE_CONTENT: 'false' }, transport);
  await metadataOnly!('room-1', run, [toolFailure, turn], false, undefined, trace);
  assert(spans().every((span: typeof summary) => !attr(span, 'langfuse.observation.input') && !attr(span, 'langfuse.observation.output')));
});

test('agents can read their team files with room reading disabled and cannot read other scopes', async (t) => {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const person = project.person('varsha');
  const agentDefaults = { description: '', model: '', instructions: '', capabilities: [], skill: '', toolRefs: [] };
  const lead = project.saveAgent({ ...agentDefaults, name: 'Lead' });
  const workerAgent = project.saveAgent({ ...agentDefaults, name: 'Writer' });
  const baseTeam = { description: '', leadId: lead.id, workerIds: [workerAgent.id],
    knowledge: '', instructions: '', skill: '', shareMaterials: false, toolRefs: [] };
  const team = project.saveTeam({ ...baseTeam, name: 'Team' });
  const other = project.saveTeam({ ...baseTeam, name: 'Other' });
  const room = project.createRoom(person, { name: 'Room', teamId: team.id, people: [] });
  const file = (text: string) => ({ name: '背景.md', description: '研发背景', mime: 'text/markdown', text });
  const own = project.teamResources.save(team.id, person.name, file('本团队资料'));
  const foreign = project.teamResources.save(other.id, person.name, file('其他团队资料'));
  const roomFile = project.saveResource(room.id, person, { ...file('当前群聊资料'), kind: 'file' });
  const [planner, assignee] = project.roomAgents(room.id);
  const checked: string[] = [];
  const runner = new Worker(workflow, {
    name: 'demo',
    async run(call) {
      const input = JSON.parse(call.prompt);
      assert.deepEqual(input.teamMaterials.map(({ id }: { id: string }) => id), [own.id]);
      assert.doesNotMatch(call.prompt, /当前群聊资料|其他团队资料/);
      assert.equal(JSON.parse(await call.readResource!(own.id)).text, '本团队资料');
      await assert.rejects(call.readResource!(foreign.id), /授权/);
      await assert.rejects(call.readResource!(roomFile.id), /授权/);
      checked.push(input.step ? '执行' : '规划');
      return '已核对团队资料';
    },
  });
  t.after(async () => { await runner.close(); store.db.close(); });
  project.say(room.id, person, { clientKey: 'team-file', text: '核对资料', targetId: planner.id, replyId: null });
  runner.start();
  await until(async () => project.messages(room.id), (messages) => messages.some(({ text }) => text === '已核对团队资料'));
  const draft = workflow.createManual(room.id, person, { title: '按模板交付', goal: '交付', steps: [{
    key: 'work', title: '执行', instructions: '参考团队资料', acceptance: '', capability: '', dependsOn: [],
    requiresReview: false, agentId: assignee.id, reviewerId: null, resourceIds: [own.id, roomFile.id],
  }] });
  workflow.start(room.id, draft.id, person, draft.version);
  runner.kick();
  const step = await until(async () => workflow.plans(room.id)[0].steps[0],
    (step) => step.status === 'complete' || step.status === 'failed');
  assert.equal(step.status, 'complete', step.error ?? undefined);
  assert.deepEqual(checked, ['规划', '执行']);
});
