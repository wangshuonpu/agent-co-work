import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../server/api.js';
import { Project } from '../server/project.js';
import type { Runtime } from '../server/runtime.js';
import { Store } from '../server/store.js';
import { planInput, teamInput } from '../server/validation.js';
import { Worker } from '../server/worker.js';
import { Workflow } from '../server/workflow.js';

async function fixture(t: TestContext, runtime: Runtime) {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const worker = new Worker(workflow, runtime, 1);
  const handle = createApi(worker);
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await worker.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.db.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const owner = project.person('varsha');
  const member = project.person('siena');
  const role = (token: string) => token === 'varsha' ? 'a'.repeat(64) : 'b'.repeat(64);
  store.run('INSERT INTO identities VALUES (?, ?, ?), (?, ?, ?)', role(owner.id), owner.id, '', role(member.id), member.id, '');
  const definition = { description: '', instructions: '', skill: '', model: '', capabilities: [] };
  const lead = project.saveAgent({ ...definition, name: 'Lead' });
  const writer = project.saveAgent({ ...definition, name: 'Writer' });
  const team = project.saveTeam(teamInput.parse({
    name: 'Project', description: '', instructions: '', skill: '', knowledge: '', shareMaterials: true,
    leadId: lead.id, workerIds: [writer.id],
  }));
  const room = project.createRoom(owner, { name: 'Room', teamId: team.id, people: [member.id] });
  const other = project.createRoom(owner, { name: 'Private room', teamId: team.id, people: [] });
  const agent = project.roomAgents(room.id).find(({ role }) => role === 'worker')!;
  function request(path: string, personId = owner.id, method = 'GET', value?: unknown) {
    return fetch(base + path, { method, signal: AbortSignal.timeout(3000),
      headers: { Authorization: 'Bearer ' + role(personId), 'Content-Type': 'application/json' },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
  }
  return { store, project, workflow, worker, owner, member, room, other, agent, request };
}

test('deleting a room resource hides every public version and respects pinned inputs', async (t) => {
  let output = '';
  const { store, project, workflow, worker, owner, member, room, other, agent, request } = await fixture(t, {
    name: 'demo',
    async run({ prompt, readResource }) {
      const input = JSON.parse(prompt).inputs[0];
      output = JSON.parse(await readResource!(input.id)).text;
      return '# Completed with a pinned input';
    },
  });
  const first = project.saveResource(room.id, owner, { name: 'input.md', kind: 'file', mime: 'text/markdown', text: 'pinned version' });
  const later = project.saveResource(room.id, owner, { name: first.name, kind: 'file', mime: 'text/markdown', text: 'latest version',
    expectedVersion: first.version }, first.id);
  const title = 'Read fixed input';
  const plan = workflow.createManual(room.id, owner, planInput.parse({ title, goal: title, steps: [
    { key: 'read', title, instructions: title, agentId: agent.id, resourceIds: [first.id], requiresReview: true, reviewerIds: [owner.id] },
  ] }));
  workflow.start(room.id, plan.id, owner, plan.version);
  const newest = project.saveResource(room.id, owner, { name: first.name, kind: 'file', mime: 'text/markdown', text: 'after start',
    expectedVersion: later.version }, first.id);
  const path = '/rooms/' + room.id + '/resources/' + first.id;
  assert.equal((await request('/rooms/' + other.id + '/resources/' + first.id, owner.id, 'DELETE', { version: newest.version })).status, 404);
  assert.equal((await request(path, member.id, 'DELETE', { version: first.version })).status, 409);
  assert.equal((await request(path, member.id, 'DELETE', { version: newest.version })).status, 200);
  assert(!project.resources(room.id).some(({ id }) => id === first.id));
  assert.equal((await request(path + '/content?version=1', member.id)).status, 404);
  assert.equal((await request(path + '/versions', member.id)).status, 404);
  assert.equal((await request(path, member.id, 'DELETE', { version: newest.version })).status, 404);

  worker.kick();
  for (let attempt = 0; attempt < 80 && !output; attempt++) await delay(20);
  assert.equal(output, 'latest version');
  const step = workflow.snapshot(room.id, owner.id).plans[0].steps[0];
  assert.equal(step.status, 'review');
  assert.equal((await request('/rooms/' + room.id + '/resources/' + step.artifactId, member.id, 'DELETE',
    { version: step.artifactVersion })).status, 409);
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
});

test('deleting a room revokes access, closes its stream and stops only its queued and running jobs', async (t) => {
  let activeSignal: AbortSignal | undefined;
  const state = await fixture(t, { name: 'demo', run({ signal }) {
    activeSignal = signal;
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const { store, project, workflow, worker, owner, member, room, other, agent, request } = state;
  const path = '/rooms/' + room.id;
  assert.equal((await request(path, member.id, 'DELETE')).status, 403);
  const stream = await request(path + '/events');
  assert.equal(stream.status, 200);
  for (const clientKey of ['one', 'two']) {
    project.say(room.id, owner, { text: clientKey, targetId: agent.id, replyId: null, clientKey });
  }
  worker.kick();
  assert.equal(activeSignal?.aborted, false);
  const runner = 'test-runner';
  const lead = project.roomAgents(room.id).find(({ role }) => role === 'lead')!;
  const definition = project.agents().find(({ id }) => id === lead.definitionId)!;
  project.saveAgent({ ...definition, execution: { mode: 'runner', runnerId: runner } }, definition.id, definition.version);
  project.say(room.id, owner, { text: 'Remote', targetId: lead.id, replyId: null, clientKey: 'remote' });
  const remote = await worker.claimRunner(runner);
  assert(remote);
  assert.equal((await request(path, owner.id, 'DELETE')).status, 200);
  await stream.text();
  assert.equal(activeSignal?.aborted, true);
  assert.deepEqual(project.rooms(owner.id).map(({ id }) => id), [other.id]);
  assert.deepEqual(project.rooms(member.id), []);
  assert.equal((await request(path, member.id)).status, 404);
  assert.equal((await request(path + '/messages', owner.id, 'POST', { text: 'late', clientKey: 'late' })).status, 404);
  assert.equal((await request('/rooms/' + other.id)).status, 200);
  assert.equal(workflow.claim(2), undefined);
  assert.throws(() => workflow.runnerHeartbeat(runner, remote.runId), /本地执行已结束/);
  await assert.rejects(worker.runnerResult(runner, remote.runId, { text: 'Late result' }), /本地执行已结束/);
  assert.equal(store.one<{ cancelled: number }>("SELECT COUNT(*) AS cancelled FROM jobs WHERE room_id = ? AND status = 'cancelled'", room.id)?.cancelled, 3);
  assert.equal(store.one<{ count: number }>('SELECT COUNT(*) AS count FROM messages WHERE room_id = ?', room.id)?.count, 3);
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
});
