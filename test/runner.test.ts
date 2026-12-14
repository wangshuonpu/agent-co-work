import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import type { AgentInput } from '../shared/contracts.js';
import { Project } from '../server/project.js';
import { createRunnerApi } from '../server/runner-api.js';
import type { RunnerAssignment } from '../server/runner-protocol.js';
import { runAssignment } from '../server/runner.js';
import { runSdk } from '../server/runtime.js';
import { Store } from '../server/store.js';
import { planInput } from '../server/validation.js';
import { Worker } from '../server/worker.js';
import { Workflow } from '../server/workflow.js';

const coordinator = 'desk-lead';
const localId = 'desk-worker';
function fixture() {
  const store = new Store(':memory:');
  const project = new Project(store);
  const agent = (name: string, execution?: AgentInput['execution']) => project.saveAgent({
    name, description: '', instructions: '', skill: '', capabilities: [], model: '', execution,
  });
  const lead = agent('Coordinator');
  const worker = agent('Local Worker');
  const owner = project.person('varsha');
  const team = project.saveTeam({
    name: 'Local office', description: '', knowledge: '', instructions: '', skill: '', shareMaterials: true,
    leadId: lead.id, workerIds: [worker.id],
  });
  const room = project.createRoom(owner, { name: 'Project', teamId: team.id, people: ['siena'] });
  const roster = project.roomAgents(room.id);
  const member = roster.find(({ role }) => role === 'worker')!;
  return { store, project, owner, room, member, team, lead, worker, roomLead: roster[0], workflow: new Workflow(project) };
}

test('draft deletion and completed-task archiving preserve chat and artifact history', () => {
  const { store, owner, room, member, workflow, project } = fixture();
  try {
    const input = planInput.parse({ title: 'Release notes', goal: 'Draft a note',
      steps: [{ key: 'write', title: 'Write', instructions: 'Draft', agentId: member.id }] });
    const removed = workflow.createManual(room.id, owner, input);
    workflow.deleteDraft(room.id, removed.id, owner, removed.version);
    assert.deepEqual(workflow.plans(room.id), []);
    assert(project.messages(room.id).some(({ planId }) => planId === removed.id));
    assert.throws(() => workflow.start(room.id, removed.id, owner, removed.version), /不存在/);
    const draft = workflow.createManual(room.id, owner, input);
    workflow.start(room.id, draft.id, owner, draft.version);
    assert.throws(() => workflow.deleteDraft(room.id, draft.id, owner, draft.version), /未启动/);
    assert.throws(() => workflow.archive(room.id, draft.id, draft.version, true), /已完成/);
    workflow.finishStep(workflow.claim(2)!, member, 'Release note');
    const archived = workflow.archive(room.id, draft.id, draft.version, true);
    assert(archived.archivedAt);
    assert.equal(project.resourceContent(room.id, archived.steps[0].artifactId!).content.toString(), 'Release note');
    assert.equal(workflow.archive(room.id, draft.id, archived.version, false).archivedAt, undefined);
  } finally { store.db.close(); }
});

test('workspace SDK tools stay within the assigned directory and honor read-only mode', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'cowork-sdk-guard-'));
  try {
    const outside = temp + '-outside';
    await symlink(outside, join(temp, 'escape'));
    const hookRuns: boolean[] = [];
    for (const writable of [true, false]) {
      await runSdk({ async *query({ options }) {
        type Guard = (input: { tool_name: string; tool_input?: unknown }) => Promise<{ hookSpecificOutput?: unknown }>;
        const guard = (options.hooks as { PreToolUse: { hooks: Guard[] }[] }).PreToolUse[0].hooks[0];
        assert.equal(Boolean((await guard({ tool_name: 'Write', tool_input: { file_path: 'file.txt' } })).hookSpecificOutput), !writable);
        assert((await guard({ tool_name: 'Read', tool_input: { file_path: '.git' } })).hookSpecificOutput);
        assert((await guard({ tool_name: 'Read', tool_input: { file_path: 'escape/content' } })).hookSpecificOutput);
        assert((await guard({ tool_name: 'Write', tool_input: { file_path: '../escape' } })).hookSpecificOutput);
        assert((await guard({ tool_name: 'Bash' })).hookSpecificOutput);
        hookRuns.push(writable);
        yield { type: 'result', subtype: 'success', result: 'ok' };
      }, createSdkMcpServer: () => ({}), tool: () => ({}) }, { system: 'test', prompt: 'test', workspace: { cwd: temp, writable } });
    }
    assert.deepEqual(hookRuns, [true, false]);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('Runner works for ordinary chat and document workflows, with shared permissions and versioned review', async () => {
  const { store, project, owner, room, member, workflow, team, lead, worker, roomLead } = fixture();
  const temp = await mkdtemp(join(tmpdir(), 'cowork-runner-test-'));
  const platform = new Worker(workflow, { name: 'demo', async run(request) { return request.demo!(); } });
  const tokens = { [coordinator]: 'a'.repeat(40), [localId]: 'b'.repeat(40) };
  const handler = createRunnerApi(platform, tokens);
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const call = async (id: keyof typeof tokens, path: string, body?: unknown, expected = 200) => {
    const response = await fetch(url + '/runner/' + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + tokens[id], 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const config = { url, workspaces: {
    [worker.id]: { root: temp, writable: true, commands: {
      verify: { command: process.execPath, args: ['-e', "process.stdout.write(require('node:fs').readFileSync('notes.txt'))"] },
    } },
    [lead.id]: { root: temp, writable: true, commands: { verify: { command: process.execPath, args: ['--version'] } } },
  } };
  const signal = new AbortController().signal;
  try {
    const handbook = project.teamResources.save(team.id, owner.name, {
      name: 'handbook.md', description: '', mime: 'text/markdown',
      base64: Buffer.from('Team writing guidelines').toString('base64'),
    });
    const hidden = project.createRoom(owner, { name: 'Separate room', teamId: team.id, people: [] });
    const secret = project.writeResource(hidden.id, {
      name: 'secret.txt', kind: 'file', mime: 'text/plain', content: Buffer.from('other room only'), authorName: owner.name,
    });
    project.saveAgent({ ...lead, execution: { mode: 'runner', runnerId: coordinator } }, lead.id, lead.version);
    const newWorker = project.saveAgent({ ...worker, execution: { mode: 'runner', runnerId: localId } }, worker.id, worker.version);
    assert.equal(project.room(room.id, owner.id).teamVersion, 1);
    const plan = planInput.parse({ title: 'Draft newsletter', goal: 'Write a newsletter',
      steps: [{ key: 'newsletter', title: 'Newsletter', instructions: 'Follow the handbook', agentId: member.id,
        requiresReview: true, reviewerIds: ['siena'], resourceIds: [handbook.id] }] });

    const first = project.say(room.id, owner, { text: 'Make a writing plan', targetId: roomLead.id, replyId: null, clientKey: 'lead-first' });
    const second = project.say(room.id, owner, { text: 'Read our handbook', targetId: member.id, replyId: null, clientKey: 'worker-first' });
    assert.equal(workflow.claim(2), undefined);
    const [leader, reader]: RunnerAssignment[] = await Promise.all([call(coordinator, 'claim'), call(localId, 'claim')]);
    assert.equal(leader.agentId, lead.id);
    assert.equal(reader.agentId, worker.id);
    assert.equal(await call(localId, 'claim'), null);
    await call(coordinator, reader.runId + '/heartbeat', undefined, 409);
    await call(localId, reader.runId + '/tool', { name: 'readResource', resourceId: secret.id }, 403);

    await Promise.all([
      runAssignment(leader, config, { name: 'sdk', async run(options) {
        assert.equal(options.workspace?.writable, false);
        assert.equal(options.workspace?.commands, undefined);
        assert.match(options.prompt, /Make a writing plan/);
        return 'I planned the work.\n<COWORK_ACTION>' + JSON.stringify({ type: 'plan', plan }) + '</COWORK_ACTION>';
      } }, (path, body) => call(coordinator, path, body), signal),
      runAssignment(reader, { url, workspaces: {} }, { name: 'sdk', async run(options) {
        assert.equal(options.workspace, undefined);
        assert.match(await options.readResource!(handbook.id), /Team writing guidelines/);
        options.onText?.('Reading the handbook');
        options.onObservation?.({ kind: 'tool_complete', detail: { tool: 'read_material' },
          trace: { output: 'Team writing guidelines' } });
        return 'The handbook is ready.';
      } }, (path, body) => call(localId, path, body), signal),
    ]);
    assert(project.messages(room.id).some(({ replyId, planId }) => replyId === first.id && planId));
    assert(project.messages(room.id).some(({ replyId, text }) => replyId === second.id && text === 'The handbook is ready.'));
    assert(workflow.runs.detail(room.id, reader.runId).events.some(({ kind, trace }) =>
      kind === 'tool_complete' && trace?.output === 'Team writing guidelines'));

    const draft = workflow.plans(room.id)[0];
    workflow.start(room.id, draft.id, owner, draft.version);
    const assignment: RunnerAssignment = await call(localId, 'claim');
    assert.equal(await call(coordinator, 'claim'), null);
    await runAssignment(assignment, config, { name: 'sdk', async run(options) {
      assert.match(options.prompt, /Follow the handbook/);
      assert.match(await options.readResource!(handbook.id), /Team writing guidelines/);
      assert.equal(options.workspace?.writable, true);
      await writeFile(join(options.workspace!.cwd, 'notes.txt'), 'Local newsletter content');
      assert.match(await options.workspace?.commands?.run('verify') ?? '', /Local newsletter content/);
      await options.saveTaskMemory?.({ title: 'Audience', content: 'Engineering team' });
      return '# Newsletter\n\nLocal newsletter content';
    } }, (path, body) => call(localId, path, body), signal);
    assert.equal(await readFile(join(temp, 'notes.txt'), 'utf8'), 'Local newsletter content');
    const review = workflow.plans(room.id)[0].steps[0];
    assert.equal(review.status, 'review');
    assert.match(project.resourceContent(room.id, review.artifactId!).content.toString(), /Local newsletter content/);
    workflow.review(room.id, review.id, project.person('siena'), {
      attempt: review.attempt, artifactVersion: review.artifactVersion!, decision: 'approve', feedback: '',
    });
    assert.equal(workflow.plans(room.id)[0].status, 'complete');
    const failing = project.say(room.id, owner, { text: 'Retry after moving Runner', targetId: member.id, replyId: null, clientKey: 'transfer' });
    const old: RunnerAssignment = await call(localId, 'claim');
    await call(localId, old.runId + '/fail', { error: 'Unavailable' });
    const failed = project.chatJobs(room.id).find(({ messageId }) => messageId === failing.id)!;
    project.saveAgent({ ...newWorker, execution: { mode: 'runner', runnerId: coordinator } }, worker.id, newWorker.version);
    workflow.retryChat(room.id, failed.id);
    assert.equal(await call(localId, 'claim'), null);
    const moved: RunnerAssignment = await call(coordinator, 'claim');
    assert.notEqual(moved.runId, old.runId);
    assert.equal(moved.agentId, worker.id);
    await call(localId, old.runId + '/complete', { text: 'Late reply' }, 409);
    await call(coordinator, moved.runId + '/complete', { text: 'Reply from the new device' });
    const interrupted = workflow.createManual(room.id, owner, { ...plan, title: 'Interrupt a workbook' });
    workflow.start(room.id, interrupted.id, owner, interrupted.version);
    const lost: RunnerAssignment = await call(coordinator, 'claim');
    store.run("UPDATE jobs SET lease_until = '2000-01-01T00:00:00.000Z' WHERE id = (SELECT job_id FROM agent_runs WHERE id = ?)", lost.runId);
    assert.deepEqual(workflow.expireRunnerLeases(), [lost.runId]);
    await call(coordinator, lost.runId + '/heartbeat', undefined, 409);
    const retryable = workflow.plans(room.id).find(({ id }) => id === interrupted.id)!.steps[0];
    assert.equal(retryable.status, 'failed');
    workflow.retryStep(room.id, retryable.id);
    const cancelled: RunnerAssignment = await call(coordinator, 'claim');
    platform.cancelStep(room.id, retryable.id, retryable.attempt + 1);
    await call(coordinator, cancelled.runId + '/complete', { text: 'Late local result' }, 409);
    const cancelledStep = workflow.plans(room.id).find(({ id }) => id === interrupted.id)!.steps[0];
    assert.equal(cancelledStep.status, 'cancelled');

  } finally {
    await platform.close();
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('published Agent changes propagate across existing rooms and queued steps while active attempts keep their definition', async (t) => {
  const { store, project, owner, team, room, member, worker, workflow } = fixture();
  const platform = new Worker(workflow, { name: 'demo', async run() { return 'demo'; } });
  t.after(async () => { await platform.close(); store.db.close(); });
  const other = project.createRoom(owner, { name: 'Other', teamId: team.id, people: [] });
  const chat = (clientKey: string) => project.say(room.id, owner, {
    text: 'write', targetId: member.id, replyId: null, clientKey,
  });
  const first = project.saveAgent({ ...worker, execution: { mode: 'runner', runnerId: localId } }, worker.id, worker.version);
  chat('active');
  const running = await platform.claimRunner(localId);
  assert.ok(running);
  const queued = chat('waiting');
  const draft = workflow.createManual(room.id, owner, planInput.parse({ title: 'Build', goal: 'Build',
    steps: [{ key: 'step', title: 'Step', instructions: 'Build', agentId: member.id }] }));
  workflow.start(room.id, draft.id, owner, draft.version);
  const before = [project.cursor(room.id), project.cursor(other.id)];
  const skill = project.skills.save({ name: 'Test', content: 'new-skill-body' });
  const updated = project.saveAgent({ ...first, name: 'Updated', description: 'New role', instructions: 'new-instruction',
    model: 'new-model', capabilities: ['writing'], skillRefs: [{ id: skill.id, version: 1 }], toolRefs: [],
    execution: { mode: 'runner', runnerId: coordinator } }, worker.id, first.version);
  for (const [index, target] of [room, other].entries()) {
    const state = workflow.snapshot(target.id, owner.id);
    assert.ok(state.cursor > before[index]);
    const agent = state.agents.find((a) => a.definitionId === worker.id)!;
    assert.deepEqual(agent, { ...updated, id: agent.id, definitionId: worker.id, role: 'worker' });
    if (!index) assert.equal(agent.id, member.id);
    assert.equal(project.roomTeam(target.id).agents.find((a) => a.id === worker.id)?.version, updated.version);
    assert.equal(state.room.teamVersion, team.version);
  }
  assert.equal(project.teams()[0].agents.find((a) => a.id === worker.id)?.name, 'Updated');
  assert.equal(project.chatJobs(room.id).find((job) => job.messageId === queued.id)?.runnerId, coordinator);
  assert.equal(workflow.plans(room.id)[0].steps[0].runnerId, coordinator);
  assert.equal(workflow.runs.list(room.id, { limit: 1 })[0].agentName, first.name);
  await platform.runnerResult(localId, running.runId, { text: 'old run' });
  assert.equal(project.messages(room.id).at(-1)?.authorName, first.name);
  assert.equal(await platform.claimRunner(localId), null);
  const next = await platform.claimRunner(coordinator);
  assert.ok(next);
  assert.equal(next.model, 'new-model');
  assert.match(next.system, /new-instruction/);
  assert.match(next.prompt, /new-skill-body/);
  assert.equal(next.tools.readResource, true); // team permission is unchanged
  await platform.runnerResult(coordinator, next.runId, { text: 'new run' });
  assert.equal(workflow.runs.list(room.id, { limit: 1 })[0].agentName, 'Updated');
  store.run("UPDATE jobs SET runner_id = 'legacy-device' WHERE status = 'queued'");
  workflow.recover();
  assert.equal(workflow.plans(room.id)[0].steps[0].runnerId, coordinator);
  project.saveAgent({ ...updated, execution: { mode: 'server' } }, worker.id, updated.version);
  assert.equal(workflow.plans(room.id)[0].steps[0].runnerId, null);
});

test('Runner connection distinguishes unknown, not connected, active, timeout and reconnect', (t) => {
  const { project, room, worker, store } = fixture();
  t.after(() => store.db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  project.saveAgent({ ...worker, execution: { mode: 'runner', runnerId: localId } }, worker.id, worker.version);
  const state = () => project.runners.forRoom(room.id, false)[localId].state;
  assert.equal(state(), 'missing');
  project.runners.registerStatic([localId]);
  assert.equal(state(), 'unseen');
  project.runners.seen(localId);
  assert.equal(state(), 'online');
  t.mock.timers.tick(30_000);
  assert.equal(state(), 'offline');
  project.runners.seen(localId);
  assert.equal(state(), 'online');
});
