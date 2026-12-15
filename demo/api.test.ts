import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentRun, LibraryItem, Room, RoomSnapshot } from '../shared/contracts.js';
import { createDemo } from './api.js';

async function fixture() {
  const pending: (() => void)[] = [];
  const { request, readEvents } = createDemo(fn => pending.push(fn));
  const user = 'varsha';
  const [room] = await request<Room[]>('/rooms', user);
  const base = '/rooms/' + room.id;
  const get = () => request<RoomSnapshot>(base, user);
  const post = (path: string, value?: unknown, as = user) => request(base + path, as, { method: 'POST', value });
  const [plan] = (await get()).plans;
  const start = () => post('/plans/' + plan.id + '/start', { version: plan.version });
  const step = '/steps/' + plan.steps[0].id;
  function advance() {
    const fn = pending.shift();
    assert.ok(fn);
    fn();
  }
  return { request, readEvents, post, user, get, start, base, step, room, pending, advance };
}

test('review gates both branches, preserves earlier revisions and waits for the join', async () => {
  const { request, get, start, step, base, user, post, advance, pending } = await fixture();
  const initial = await get();
  await start();
  advance();
  const review = step + '/review';
  const v1 = { attempt: 1, artifactVersion: 1, decision: 'reject', feedback: '补充对比度要求' };
  assert.equal(initial.plans[0].status, 'draft');
  assert.equal(pending.length, 0);
  await assert.rejects(post(review, v1, 'siena'));
  await post(review, v1);
  advance();
  await assert.rejects(post(review, v1));
  const first = (await get()).plans[0].steps[0];
  assert.equal(first.artifactVersion, 2);
  const file = base + '/resources/' + first.artifactId;
  const text = async (version: number) => (await request<Blob>(file + '/content?version=' + version, user)).text();
  assert.doesNotMatch(await text(1), /补充对比度要求/);
  assert.match(await text(2), /补充对比度要求/);
  await post(review, { attempt: 2, artifactVersion: 2, decision: 'approve', feedback: '' });
  const states = async () => (await get()).plans[0].steps.map(s => s.status);
  assert.deepEqual(await states(), ['complete', 'running', 'running', 'pending']);
  advance();
  assert.equal((await states())[3], 'pending');
  advance();
  assert.equal((await states())[3], 'running');
  advance();
  const final = await get();
  assert.equal(final.plans[0].status, 'complete');
  assert.equal(final.resources.filter(r => r.kind === 'artifact').length, 4);
  assert.equal((await request<AgentRun[]>(base + '/agent-runs', user)).length, 5);
});

test('cancelled timers cannot complete a retry, unsubscribed views stop refreshing', async () => {
  const { readEvents, room, user, start, post, step, get, advance } = await fixture();
  const controller = new AbortController();
  const cursors: number[] = [];
  await readEvents(room.id, user, controller.signal, {
    refresh: n => cursors.push(n), connection: () => {}, cursor: () => 0, stream: () => {},
  });
  await start();
  controller.abort();
  await post(step + '/cancel', { attempt: 1 });
  await post(step + '/retry');
  advance();
  assert.equal((await get()).plans[0].steps[0].status, 'running');
  advance();
  assert.equal((await get()).plans[0].steps[0].status, 'review');
  assert.equal(cursors.length, 1);
});

test('mention creates a separate plan, replying amends it, and a new tab starts clean', async () => {
  const { post, get } = await fixture();
  const lead = (await get()).agents.find(a => a.role === 'lead')!;
  await post('/messages', { targetId: lead.id, text: '设计书架' });
  const snapshot = await get();
  assert.equal(snapshot.plans.length, 2);
  await post('/messages', { targetId: lead.id, text: '支持分类', replyId: snapshot.messages.at(-1)!.id });
  const [updated] = (await get()).plans;
  assert.match(updated.goal, /支持分类/);
  assert.equal(updated.version, 2);
  assert.equal((await (await fixture()).get()).plans.length, 1);
});

test('personal files stay private until copied to the room', async () => {
  const { request, user, post } = await fixture();
  const path = '/library/resources';
  const file = await request<LibraryItem>(path, user, {
    method: 'POST', value: { name: 'note.txt', mime: 'text/plain', base64: btoa('demo') },
  });
  const shared = () => request<LibraryItem[]>(path, 'siena');
  assert.ok(!(await shared()).some(f => f.name === file.name));
  await post('/resources/import', { roomId: null, id: file.id, version: 1 });
  assert.ok((await shared()).some(f => f.name === file.name && f.id !== file.id));
});
