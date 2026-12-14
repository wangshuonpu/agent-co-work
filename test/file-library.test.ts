import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { LibraryItem, Message, Person, Resource, ResourceVersion } from '../shared/contracts.js';
import { createApi } from '../server/api.js';
import { Project } from '../server/project.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Workflow } from '../server/workflow.js';

const personal = '/library/resources';
const upload = (name: string, text: string) => ({ name, mime: 'text/plain', base64: Buffer.from(text).toString('base64') });
const ref = (file: Resource, roomId: string | null = null) => ({ roomId, id: file.id, version: file.version });

function fixture(t: TestContext, shareMaterials = true) {
  const store = new Store(':memory:');
  const project = new Project(store);
  const workflow = new Workflow(project);
  const admin = project.person('varsha');
  const member = project.person('siena');
  const lead = project.saveAgent({ name: 'Lead', description: '', instructions: '', skill: '', model: '', capabilities: [] });
  const team = project.saveTeam({ name: 'Team', description: '', leadId: lead.id, workerIds: [], instructions: '',
    skill: '', knowledge: '', shareMaterials });
  const source = project.createRoom(admin, { name: '原群', teamId: team.id, people: [member.id] });
  const target = project.createRoom(member, { name: '接收群', teamId: team.id, people: [] });
  const worker = new Worker(workflow, { name: 'demo', async run() { return 'ok'; } });
  const handle = createApi(worker);
  t.after(async () => { await worker.close(); store.db.close(); });
  const token = (actor: Person) => (actor.id === admin.id ? 'a' : 'b').repeat(64);
  for (const actor of [admin, member]) store.run('INSERT INTO identities VALUES (?, ?, ?)', token(actor), actor.id, '');
  async function api<T = unknown>(actor: Person, path: string, method = 'GET', payload?: unknown, expected = 200): Promise<T> {
    const request = Object.assign(Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []), {
      method, url: '/api' + path, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token(actor) },
    });
    let status = 0;
    let output: unknown;
    const response = {
      writeHead(code: number) { status = code; },
      end(data: string | Buffer) { output = Buffer.isBuffer(data) ? data : JSON.parse(data); },
    };
    await handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    assert.equal(status, expected, method + ' ' + path + ': ' + JSON.stringify(output));
    return output as T;
  }
  return { store, project, workflow, admin, member, source, target, api };
}

test('only the owner can list, read, change, delete or share a private file, including historical versions', async (t) => {
  const { api, admin, member, source, project } = fixture(t);
  const first = await api<LibraryItem>(member, personal, 'POST', upload('旧名.txt', '第一版'));
  const path = personal + '/' + first.id;
  assert.equal(first.visibility, 'private');
  assert.deepEqual(await api(admin, personal), []);
  assert.deepEqual(project.resources(source.id), []);
  const edit = { ...upload('新名.txt', '第二版'), expectedVersion: 1 };
  await api(admin, path + '/content?version=1', 'GET', undefined, 404);
  await api(admin, path + '/versions', 'GET', undefined, 404);
  await api(admin, path, 'PUT', edit, 404);
  await api(admin, path, 'DELETE', { version: 1 }, 404);
  const dest = '/rooms/' + source.id + '/resources/import';
  await api(admin, dest, 'POST', ref(first), 404);
  await api(member, path, 'PUT', edit);
  await api(member, path, 'PUT', edit, 409);
  await api(member, path, 'DELETE', { version: 1 }, 409);
  const versions = await api<ResourceVersion[]>(member, path + '/versions');
  assert.deepEqual(versions.map((v) => v.name), ['新名.txt', '旧名.txt']);
  assert.deepEqual(await api(member, path + '/content?version=1'), Buffer.from('第一版'));
  const copy = await api<Resource>(member, dest, 'POST', ref(first));
  assert.equal(copy.name, first.name);
  assert.notEqual(copy.id, first.id);
  await api(member, path, 'DELETE', { version: 2 });
  await api(member, path + '/content', 'GET', undefined, 404);
  assert.deepEqual(await api(admin, '/rooms/' + source.id + '/resources/' + copy.id + '/content'), Buffer.from('第一版'));
});

test('library follows live membership and excludes memory, deleted resources and deleted rooms', async (t) => {
  const { api, project, workflow, admin, member, source, target } = fixture(t);
  const file = { name: '共享.md', mime: 'text/markdown', text: '正文', kind: 'file' as const };
  const direct = project.saveResource(source.id, member, file);
  const removed = project.saveResource(source.id, admin, file);
  project.deleteResource(source.id, removed.id, admin, 1);
  project.saveResource(source.id, admin, { ...file, kind: 'memory' });
  const artifact = project.writeResource(source.id, { name: '产物.md', mime: file.mime, content: Buffer.from('成果'),
    authorName: '原作者', kind: 'artifact' });
  const list = await api<LibraryItem[]>(member, personal);
  assert.deepEqual(list.map((f) => f.id).sort(), [direct.id, artifact.id].sort());
  const dest = '/rooms/' + target.id + '/resources/import';
  await api(admin, dest, 'POST', ref(artifact, source.id), 404);
  const copy = await api<Resource>(member, dest, 'POST', ref(artifact, source.id));
  assert.equal(copy.kind, 'file');
  assert.equal(copy.authorName, member.name);
  assert.equal(copy.version, 1);
  assert.doesNotMatch(JSON.stringify(copy), /原群|原作者/);
  assert(!JSON.stringify(copy).includes(artifact.id));
  workflow.removeMember(source.id, member, member.id);
  assert.deepEqual((await api<LibraryItem[]>(member, personal)).map((f) => f.id), [copy.id]);
  for (const suffix of ['/versions', '/content?version=1']) {
    await api(member, '/rooms/' + source.id + '/resources/' + direct.id + suffix, 'GET', undefined, 404);
  }
  await api(member, dest, 'POST', ref(artifact, source.id), 404);
  workflow.deleteRoom(source.id, admin);
  assert.deepEqual(await api(admin, personal), []);
  assert.deepEqual(project.resourceContent(target.id, copy.id).content, Buffer.from('成果'));
});

test('chat sends pinned same-room references and independent copies atomically, without leaking source metadata', async (t) => {
  const { project, member, admin, source, target, api, store } = fixture(t);
  const original = project.saveResource(source.id, admin, { ...upload('文档.txt', 'old'), kind: 'file' });
  project.saveResource(source.id, admin, { ...upload('改名.txt', 'new'), kind: 'file', expectedVersion: 1 }, original.id);
  const privateFile = await api<Resource>(member, personal, 'POST', upload('个人.txt', 'private'));
  const existing = project.saveResource(target.id, member, { ...upload('同群.txt', 'same'), kind: 'file' });
  const path = '/rooms/' + target.id + '/messages';
  const files = [ref(original, source.id), ref(privateFile), ref(existing, target.id), upload('本地.txt', 'local')];
  await api(member, path, 'POST', { clientKey: 'empty', attachments: [] }, 400);
  await api(member, path, 'POST', { clientKey: 'bad', attachments: [...files, { ...ref(original, source.id), version: 9 }] }, 404);
  assert.equal(project.resources(target.id).length, 1);
  assert.equal(project.messages(target.id).length, 0);
  const input = { clientKey: 'retry', attachments: files };
  const sent = await api<Message>(member, path, 'POST', input);
  assert.deepEqual(await api(member, path, 'POST', input), sent);
  assert.equal(project.resources(target.id).length, 4);
  assert.equal(project.messages(target.id).length, 1);
  const pinned = sent.attachments!;
  assert.equal(pinned[2].id, existing.id);
  assert.deepEqual(pinned.map((item) => item.name), ['文档.txt', '个人.txt', '同群.txt', '本地.txt']);
  for (const hidden of [source.id, original.id, privateFile.id, admin.name, source.name]) {
    assert(!JSON.stringify(sent).includes(hidden));
  }
  project.deleteResource(source.id, original.id, admin, 2);
  assert.deepEqual(pinned.map((item) => project.resourceContent(target.id, item.id, item.version).content.toString()),
    ['old', 'private', 'same', 'local']);
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
});

for (const enabled of [true, false]) {
  test('Agent attachment reads respect the pinned version and room tool permission ' + enabled, async (t) => {
    const { project, member, source, workflow } = fixture(t, enabled);
    const file = project.saveResource(source.id, member, { ...upload('pinned.txt', 'old-body'), kind: 'file' });
    const privateFile = project.library.save(member, upload('secret.txt', 'private-body'));
    const agent = project.roomAgents(source.id)[0];
    project.say(source.id, member, { text: '读附件', clientKey: 'pin', targetId: agent.id, replyId: null,
      attachments: [ref(file, source.id)] });
    project.saveResource(source.id, member, { ...upload('later.txt', 'new-body'), kind: 'file', expectedVersion: 1 }, file.id);
    let complete!: () => void;
    let fail!: (error: unknown) => void;
    const checked = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
    const worker = new Worker(workflow, { name: 'demo', async run(call) {
      try {
        assert.doesNotMatch(call.prompt, /private-body|secret\.txt|new-body/);
        if (enabled) {
          assert.match(call.prompt, /old-body/);
          assert.equal(JSON.parse(await call.readResource!(file.id)).text, 'old-body');
          await assert.rejects(call.readResource!(privateFile.id), /未授权/);
        } else {
          assert.doesNotMatch(call.prompt, /old-body|pinned\.txt/);
          assert.equal(call.readResource, undefined);
        }
        complete();
      } catch (error) { fail(error); }
      return 'ok';
    } });
    worker.start();
    try { await checked; } finally { await worker.close(); }
  });
}

test('existing room versions and messages survive migration and restart without copying files into private storage', async (t) => {
  const { project, member, source, store } = fixture(t);
  const original = project.saveResource(source.id, member, { ...upload('原名.txt', 'before'), kind: 'file' });
  project.say(source.id, member, { text: '历史消息', targetId: null, replyId: null, clientKey: 'original' });
  const folder = await mkdtemp(join(tmpdir(), 'cowork-library-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'legacy.sqlite');
  store.db.exec('ALTER TABLE messages DROP COLUMN attachments; ALTER TABLE resource_versions DROP COLUMN name;'
    + 'DROP TABLE personal_file_versions; DROP TABLE personal_files;');
  await backup(store.db, path);
  for (const first of [true, false]) {
    const migrated = new Store(path);
    try {
      const current = new Project(migrated);
      assert.equal(current.messages(source.id)[0].text, '历史消息');
      assert.deepEqual(current.library.list(member).map((item) => item.visibility), ['room']);
      assert.equal(current.resourceContent(source.id, original.id, 1).name, '原名.txt');
      assert.equal(current.resourceContent(source.id, original.id, 1).content.toString(), 'before');
      if (first) current.saveResource(source.id, member, {
        ...upload('新名.txt', 'after'), kind: 'file', expectedVersion: 1,
      }, original.id);
      assert.equal(current.resourceContent(source.id, original.id).name, '新名.txt');
      assert.deepEqual(migrated.all('PRAGMA foreign_key_check'), []);
    } finally { migrated.db.close(); }
  }
});

test('a pending share loses access on departure, but an earlier binary copy stays independent', async (t) => {
  const { project, workflow, member, admin, source, target, api } = fixture(t);
  const bytes = Buffer.from([0, 255, 197, 4, 16, 0]);
  const file = project.saveResource(source.id, admin, {
    kind: 'file', name: 'sample.bin', mime: 'application/octet-stream', base64: bytes.toString('base64'),
  });
  const attachment = ref(file, source.id);
  const dest = '/rooms/' + target.id;
  const copy = await api<Resource>(member, dest + '/resources/import', 'POST', attachment);
  workflow.removeMember(source.id, admin, member.id);
  await api(member, dest + '/messages', 'POST', { clientKey: 'late', attachments: [attachment] }, 404);
  assert.equal(project.messages(target.id).length, 0);
  assert.deepEqual(await api(member, dest + '/resources/' + copy.id + '/content'), bytes);
  await api(member, dest + '/resources/' + copy.id, 'PUT', {
    ...upload('修改.txt', 'changed'), expectedVersion: 1, kind: 'file',
  });
  assert.deepEqual(project.resourceContent(source.id, file.id).content, bytes);
  assert.equal(project.resourceVersions(source.id, file.id).length, 1);
});
