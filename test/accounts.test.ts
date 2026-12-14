import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Accounts, inviteOrigin } from '../server/accounts.js';
import { createApi } from '../server/api.js';
import { Project } from '../server/project.js';
import { createRunnerApi } from '../server/runner-api.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Workflow } from '../server/workflow.js';
import type { AgentInput } from '../shared/contracts.js';

test('invite mode accepts public HTTPS or loopback HTTP origins', () => {
  assert.equal(inviteOrigin('http://127.0.0.1:4317').origin, 'http://127.0.0.1:4317');
  assert.equal(inviteOrigin('https://203.0.113.10').origin, 'https://203.0.113.10');
  assert.throws(() => inviteOrigin('http://203.0.113.10'), /HTTPS/);
  assert.throws(() => inviteOrigin('https://203.0.113.10/runner'), /HTTPS/);
});

test('one-time invite, cookie login and personal Runner credentials enforce authorization', async (t) => {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const worker = new Worker(workflow, { name: 'demo', async run() { return ''; } });
  const server = createServer((req, res) => void (req.url?.startsWith('/runner/') ? runner : api)(req, res));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(async () => {
    await worker.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    store.db.close();
  });
  const port = (server.address() as AddressInfo).port;
  const origin = inviteOrigin(`https://127.0.0.1:${port}`);
  const accounts = new Accounts(project, origin);
  const api = createApi(worker, { accounts });
  const runner = createRunnerApi(worker, { 'legacy-device': 'a'.repeat(64) }, accounts);
  const admin = project.person('varsha');
  const member = project.person('siena');
  const password = 'test-only-password!';
  async function call(path: string, expected: number, options: {
    method?: string; cookie?: string; data?: unknown; token?: string; origin?: string; proto?: string;
  } = {}) {
    const method = options.method ?? 'GET';
    const headers = new Headers({ 'X-Forwarded-Proto': options.proto ?? 'https', 'X-Real-IP': '203.0.113.20' });
    if (method !== 'GET') headers.set('Origin', options.origin ?? origin.origin);
    if (options.cookie) headers.set('Cookie', options.cookie);
    if (options.token) headers.set('Authorization', 'Bearer ' + options.token);
    if (options.data !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers,
      signal: AbortSignal.timeout(4000), body: options.data === undefined ? undefined : JSON.stringify(options.data) });
    const result = await response.json();
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`);
    return { result, setCookie: response.headers.get('set-cookie') };
  }

  await call('/api/health', 403, { proto: 'http' });
  assert.equal((await call('/api/health', 200)).result.authMode, 'invite');
  await call('/api/people', 401);
  await call('/api/identity', 404, { method: 'POST', data: { personId: admin.id } });
  await call('/runner/claim', 401, { method: 'POST', token: 'a'.repeat(64) });
  const bootstrap = accounts.issueInvite(admin, admin.id);
  const activate = (token: string, username: string, status = 200, submittedPassword = password) =>
    call('/api/invitations/accept', status, { method: 'POST', data: { token, username, password: submittedPassword } });
  const { setCookie } = await activate(bootstrap.token, 'workspace-admin');
  assert.match(setCookie!, /^__Host-cowork-session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400; Secure$/);
  const adminCookie = setCookie!.split(';')[0];
  await activate(bootstrap.token, 'workspace-admin', 400);
  const invitePath = `/api/accounts/${member.id}/invitation`;
  await call(invitePath, 403, { method: 'POST', cookie: adminCookie, origin: 'https://different.example' });
  const invite = async () => (await call(invitePath, 200, { method: 'POST', cookie: adminCookie })).result.token;
  const previousInvite = await invite();
  const nextInvite = await invite();
  await activate(previousInvite, 'member-login', 400);
  const memberCookie = (await activate(nextInvite, 'member-login')).setCookie!.split(';')[0];
  assert.equal((await call('/api/identity', 200, { cookie: memberCookie })).result.id, member.id);
  await call('/api/accounts', 403, { cookie: memberCookie });
  await call('/api/accounts/invitations', 403, { method: 'POST', cookie: memberCookie });
  const generalInvite = (await call('/api/accounts/invitations', 200, { method: 'POST', cookie: adminCookie })).result.token;
  await activate(generalInvite, 'new-member', 400, 'too-short');
  await activate(generalInvite, 'WORKSPACE-ADMIN', 409);
  const registered = (await activate(generalInvite, 'new-member')).result;
  assert.equal(registered.role, 'member');
  assert.equal(registered.name, 'new-member');
  await activate(generalInvite, 'another-member', 400);
  const newSession = await call('/api/login', 200, { method: 'POST', data: { name: 'New-Member', password } });
  assert.equal(newSession.result.id, registered.id);

  const login = (status = 200, passwordInput = password) => call('/api/login', status, {
    method: 'POST', data: { name: 'member-login', password: passwordInput },
  });
  await login(401, 'wrong password');
  const secondSession = (await login()).setCookie!.split(';')[0];
  await call('/api/sign-out', 200, { method: 'POST', cookie: secondSession });
  await call('/api/identity', 401, { cookie: secondSession });

  const device = (await call('/api/devices', 200, { method: 'POST', cookie: memberCookie, data: { name: 'Test Mac' } })).result;
  const devicePath = `/api/devices/${device.id}`;
  assert.deepEqual((await call('/api/devices', 200, { cookie: adminCookie })).result, []);
  const listed = (await call('/api/devices', 200, { cookie: memberCookie })).result;
  assert.equal(listed[0].id, device.id);
  const status = async () => (await call('/api/devices', 200, { cookie: memberCookie })).result[0];
  assert.equal(listed[0].state, 'unseen');
  assert.equal(listed[0].lastSeenAt, null);
  assert(!('token' in listed[0]));
  assert(!JSON.stringify(store.all('SELECT * FROM runner_devices')).includes(device.token));
  await call(devicePath + '/rotate', 404, { method: 'POST', cookie: adminCookie });
  await call(devicePath, 404, { method: 'DELETE', cookie: adminCookie });

  const agentInput: AgentInput = { name: 'Writer', description: '', instructions: '', skill: '', capabilities: [], model: '',
    execution: { mode: 'runner', runnerId: device.id } };
  await call('/api/agents', 403, { method: 'POST', cookie: adminCookie, data: agentInput });
  const agent = (await call('/api/agents', 200, { method: 'POST', cookie: memberCookie, data: agentInput })).result;
  const lead = project.saveAgent({ ...agentInput, name: 'Lead', execution: { mode: 'server' } });
  const team = project.saveTeam({ name: 'Team', description: '', instructions: '', skill: '', knowledge: '', shareMaterials: true,
    leadId: lead.id, workerIds: [agent.id] });
  const queue = (people: string[]) => {
    const room = project.createRoom(admin, { name: 'Room', teamId: team.id, people });
    const targetId = project.roomAgents(room.id).find(({ definitionId }) => definitionId === agent.id)!.id;
    project.say(room.id, admin, { text: 'Draft a report', targetId, replyId: null, clientKey: 'test-message' });
    return room.id;
  };
  const claim = async (token: string, status = 200) => (await call('/runner/claim', status, { method: 'POST', token })).result;
  const outsideRoom = queue([]);
  assert.equal(await claim(device.token), null);
  const memberRoom = queue([member.id]);
  assert.equal(await claim(device.token), null);
  assert.equal((await status()).state, 'online');
  assert.ok((await status()).lastSeenAt);
  const roomStatus = async () => (await call(`/api/rooms/${memberRoom}/runner-status`, 200, { cookie: adminCookie })).result;
  assert.deepEqual(await roomStatus(), { [device.id]: { state: 'unauthorized' } });
  await call(`/api/rooms/${outsideRoom}/runner-status`, 404, { cookie: memberCookie });
  const grant = (roomIds: string[], status = 200, cookie = memberCookie) => call(devicePath + '/rooms', status, {
    method: 'PUT', cookie, data: { roomIds },
  });
  await grant([memberRoom], 404, adminCookie);
  await grant([outsideRoom], 404);
  await grant([memberRoom]);
  assert.deepEqual(await roomStatus(), { [device.id]: { state: 'online' } });
  const rotated = (await call(devicePath + '/rotate', 200, { method: 'POST', cookie: memberCookie })).result;
  await claim(device.token, 401);
  assert.equal((await status()).state, 'unseen');
  const assignment = await claim(rotated.token);
  assert.equal(assignment.agentId, agent.id);
  const heartbeat = `/runner/${assignment.runId}/heartbeat`;
  await call(heartbeat, 200, { method: 'POST', token: rotated.token });
  assert.equal((await status()).state, 'busy');
  assert.deepEqual(await roomStatus(), { [device.id]: { state: 'busy' } });
  await grant([]);
  assert.deepEqual(await roomStatus(), { [device.id]: { state: 'unauthorized' } });
  await call(heartbeat, 403, { method: 'POST', token: rotated.token });
  await call(devicePath, 200, { method: 'DELETE', cookie: memberCookie });
  assert.deepEqual(await roomStatus(), { [device.id]: { state: 'invalid' } });
  await call(heartbeat, 401, { method: 'POST', token: rotated.token });

  const reissued = (await call(devicePath + '/rotate', 200, { method: 'POST', cookie: memberCookie })).result;
  await call(`/api/accounts/${member.id}`, 200, { method: 'DELETE', cookie: adminCookie });
  await call('/api/identity', 401, { cookie: memberCookie });
  await claim(reissued.token, 401);
  await login(401);
});

test('existing password accounts keep their login names after the username migration', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'cowork-legacy-accounts-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  const password = 'test-only-password!';
  try {
    legacy.exec(`CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL UNIQUE, role TEXT NOT NULL);
      INSERT INTO people VALUES ('legacy-user', 'Grace Lee', 'member');
      CREATE TABLE accounts (person_id TEXT PRIMARY KEY REFERENCES people(id), password_hash TEXT NOT NULL,
        salt TEXT NOT NULL, disabled_at TEXT);`);
    const salt = 'test-salt';
    const hash = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString('hex');
    legacy.prepare('INSERT INTO accounts VALUES (?, ?, ?, NULL)').run('legacy-user', hash, salt);
  } finally {
    legacy.close();
  }
  const store = new Store(path);
  try {
    const accounts = new Accounts(new Project(store), inviteOrigin('http://127.0.0.1:4317'));
    const person = await accounts.login('grace lee', password);
    assert.deepEqual({ ...person }, { id: 'legacy-user', name: 'Grace Lee', role: 'member' });
  } finally {
    store.db.close();
  }
});
