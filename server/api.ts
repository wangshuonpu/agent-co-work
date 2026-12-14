import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ZodError, z } from 'zod';
import type { AgentRunDetailResponse, LiveReply, Person } from '../shared/contracts.js';
import type { Accounts } from './accounts.js';
import { now, Problem } from './store.js';
import {
  agentInput, fileRefInput, personalFileInput, identityInput, memoryInput, messageInput, personInput, planInput, resourceInput,
  reviewInput, roomRoleInput, roomInput, skillInput, teamInput, teamResourceInput, toolInput, versionInput,
} from './validation.js';
import { type Worker } from './worker.js';

type Context = {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  params: Record<string, string>;
  actor: Person;
  body: () => Promise<unknown>;
};
type Route = { method: string; path: string[]; anonymous: boolean; handle: (context: Context) => unknown };
const handled = Symbol('handled');
const MAX_BODY = 7.5 * 1024 * 1024;
const positiveCursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function resourceVersion(url: URL) {
  return url.searchParams.has('version') ? versionInput.parse(url.searchParams.get('version')) : undefined;
}

function resourceDownload(response: ServerResponse, file: { name: string; content: Buffer }) {
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`,
    'Content-Length': file.content.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(file.content);
  return handled;
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new Problem(415, '请发送 JSON 请求');
  }
  const declared = Number(request.headers['content-length'] ?? '0');
  if (declared > MAX_BODY) {
    request.resume();
    throw new Problem(413, '请求内容过大');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  const iterator = request.iterator({ destroyOnReturn: false });
  for await (const chunk of iterator) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY) {
      request.resume();
      throw new Problem(413, '请求内容过大');
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Problem(400, 'JSON 请求格式错误');
  }
}

function match(route: Route, parts: string[]) {
  if (route.path.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (const [index, segment] of route.path.entries()) {
    if (segment.startsWith(':')) params[segment.slice(1)] = parts[index];
    else if (parts[index] !== segment) return null;
  }
  return params;
}

function apiAddress(request: IncomingMessage, allowIpAccess: boolean) {
  const host = request.headers.host ?? '127.0.0.1';
  const localAddress = allowIpAccess ? request.socket?.localAddress?.replace(/^::ffff:/, '') : undefined;
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host)) {
    const localHost = localAddress?.includes(':') ? `[${localAddress}]` : localAddress;
    if (!localHost || host.replace(/:\d{1,5}$/, '') !== localHost) {
      throw new Problem(403, '此服务仅接受本机或已监听的 IP 地址');
    }
  }
  try {
    return new URL(`http://${host}`);
  } catch {
    throw new Problem(403, '请求地址无效');
  }
}

export function createApi(worker: Worker, { allowIpAccess = false, accounts }: { allowIpAccess?: boolean; accounts?: Accounts } = {}) {
  const workflow = worker.workflow;
  const project = workflow.project;
  const store = project.store;
  const routes: Route[] = [];
  function add(method: string, path: string, handle: Route['handle'], anonymous = false) {
    routes.push({ method, path: path.split('/').slice(1), anonymous, handle });
  }
  function ensureActor(request: IncomingMessage): Person {
    if (accounts) return accounts.actor(request);
    const value = request.headers.authorization;
    if (!value?.startsWith('Bearer ')) throw new Problem(401, '请选择本机身份');
    const token = value.slice(7);
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Problem(401, '身份选择已失效');
    const record = store.one<{ personId: string }>('SELECT person_id AS personId FROM identities WHERE token = ?', token);
    return project.person(record?.personId);
  }

  add('GET', '/api/health', () => ({ ok: true, runtime: worker.runtime.name, authMode: accounts ? 'invite' : 'demo' }), true);
  add('GET', '/api/people', () => project.people(), !accounts);
  add('POST', '/api/people', async ({ actor, body }) => project.addPerson(actor, personInput.parse(await body())));
  if (!accounts) add('POST', '/api/identity', async ({ body }) => {
    const { personId } = identityInput.parse(await body());
    const person = project.person(personId);
    const token = randomBytes(32).toString('hex');
    store.run('INSERT INTO identities VALUES (?, ?, ?)', token, personId, now());
    return { token, person };
  }, true);
  add('GET', '/api/identity', ({ actor }) => actor);
  add('POST', '/api/sign-out', ({ request, response }) => {
    if (accounts) return accounts.signOut(request, response);
    store.run('DELETE FROM identities WHERE token = ?', request.headers.authorization!.slice(7));
    return { ok: true };
  });
  if (accounts) {
    add('POST', '/api/login', async ({ request, response, body }) => {
      accounts.limitAuthentication(request);
      const { name, password } = z.object({ name: z.string().trim().min(1).max(100), password: z.string().min(1).max(128) }).parse(await body());
      return accounts.signIn(response, await accounts.login(name, password));
    }, true);
    add('POST', '/api/invitations/accept', async ({ request, response, body }) => {
      accounts.limitAuthentication(request);
      const { token, username, password } = z.object({
        token: z.string().trim().regex(/^[a-f0-9]{64}$/, '请填写有效的邀请码'),
        username: z.string().trim().min(1, '请填写用户名').max(100).regex(/^[^\p{Cc}]+$/u, '用户名不能包含控制字符'),
        password: z.string().min(12, '密码至少 12 个字符').max(128),
      }).parse(await body());
      return accounts.signIn(response, await accounts.acceptInvite(token, username, password));
    }, true);
    add('GET', '/api/accounts', ({ actor }) => accounts.invitePeople(actor));
    add('POST', '/api/accounts/invitations', ({ actor }) => accounts.issueRegistrationInvite(actor));
    add('POST', '/api/accounts/:personId/invitation', ({ actor, params }) => accounts.issueInvite(actor, params.personId));
    add('DELETE', '/api/accounts/:personId', ({ actor, params }) => accounts.disable(actor, params.personId));
    add('GET', '/api/devices', ({ actor }) => accounts.devices(actor));
    add('POST', '/api/devices', async ({ actor, body }) => {
      const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(await body());
      return accounts.issueDevice(actor, name);
    });
    add('POST', '/api/devices/:deviceId/rotate', ({ actor, params }) => accounts.issueDevice(actor, '', params.deviceId));
    add('DELETE', '/api/devices/:deviceId', ({ actor, params }) => accounts.revokeDevice(actor, params.deviceId));
    add('PUT', '/api/devices/:deviceId/rooms', async ({ actor, params, body }) => {
      const { roomIds } = z.object({ roomIds: z.array(z.uuid()).max(1000) }).parse(await body());
      return accounts.setDeviceRooms(actor, params.deviceId, roomIds);
    });
  }

  add('GET', '/api/skills', () => project.skills.list());
  add('POST', '/api/skills', async ({ body }) => project.skills.save(skillInput.parse(await body())));
  add('PUT', '/api/skills/:skillId', async ({ params, body }) => {
    const { version, ...data } = skillInput.extend({ version: versionInput }).parse(await body());
    return project.skills.save(data, params.skillId, version);
  });

  add('GET', '/api/tools', () => project.tools.list());
  add('POST', '/api/tools', async ({ actor, body }) => {
    if (actor.role !== 'admin') throw new Problem(403, '只有管理员可以新增 MCP 工具');
    return project.tools.save(toolInput.parse(await body()));
  });
  add('PUT', '/api/tools/:toolId', async ({ actor, params, body }) => {
    if (actor.role !== 'admin') throw new Problem(403, '只有管理员可以发布工具版本');
    const { version, ...data } = toolInput.extend({ version: versionInput }).parse(await body());
    return project.tools.save(data, params.toolId, version);
  });

  add('GET', '/api/agents', () => project.agents());
  add('POST', '/api/agents', async ({ actor, body }) => {
    const input = agentInput.parse(await body());
    accounts?.checkAssignment(actor, input.execution);
    return project.saveAgent(input);
  });
  add('PUT', '/api/agents/:agentId', async ({ actor, params, body }) => {
    const input = agentInput.extend({ version: versionInput }).parse(await body());
    const { version, ...data } = input;
    if (accounts) accounts.checkAssignment(actor, data.execution, project.agents().find(({ id }) => id === params.agentId));
    return project.saveAgent(data, params.agentId, version);
  });

  add('GET', '/api/teams', () => project.teams());
  add('POST', '/api/teams', async ({ body }) => project.saveTeam(teamInput.parse(await body())));
  add('PUT', '/api/teams/:teamId', async ({ params, body }) => {
    const input = teamInput.extend({ version: versionInput }).parse(await body());
    const { version, ...data } = input;
    return project.saveTeam(data, params.teamId, version);
  });

  const memoryEditInput = memoryInput.extend({ version: versionInput });
  for (const root of ['/api/teams/:teamId/memories', '/api/agents/:agentId/memories']) {
    const target = ({ params, actor }: Context) => params.agentId
      ? project.agentMemoryTarget(params.agentId) : project.teamMemoryTarget(actor, params.teamId);
    add('GET', root, (context) => project.memories.list(target(context)));
    add('POST', root, async (context) => project.memories.save(target(context), memoryInput.parse(await context.body()), context.actor.name));
    add('PUT', root + '/:memoryId', async (context) => project.memories.save(target(context),
      memoryEditInput.parse(await context.body()), context.actor.name, context.params.memoryId));
    add('GET', root + '/:memoryId/versions', (context) => project.memories.versions(target(context), context.params.memoryId));
    add('GET', root + '/suggestions', (context) => project.memories.suggestions(target(context), context.actor.id));
    add('POST', root + '/:memoryId/accept-suggestion', async (context) => {
      const { version } = z.object({ version: versionInput }).parse(await context.body());
      return project.memories.acceptSuggestion(target(context), context.actor, context.params.memoryId, version);
    });
  }

  add('GET', '/api/agents/:agentId/memories/legacy', ({ params, actor }) =>
    project.memories.legacyAgentMemories(project.agentMemoryTarget(params.agentId), actor));
  add('POST', '/api/agents/:agentId/memories/:memoryId/import-legacy', async ({ params, actor, body }) => {
    const { version } = z.object({ version: versionInput }).parse(await body());
    return project.memories.importLegacyAgentMemory(project.agentMemoryTarget(params.agentId), actor, params.memoryId, version);
  });

  const roomMemoryPath = '/api/rooms/:roomId/memories/:scope/:targetId';
  const roomMemoryTarget = ({ params }: Context) => project.memoryTarget(params.roomId, params.scope, params.targetId);
  add('GET', roomMemoryPath, (context) => project.memories.list(roomMemoryTarget(context)));
  add('GET', roomMemoryPath + '/:memoryId/versions', (context) => project.memories.versions(roomMemoryTarget(context), context.params.memoryId));
  async function saveTaskMemory(context: Context) {
    const { roomId, scope, targetId, memoryId } = context.params;
    if (scope !== 'task') throw new Problem(403, '请到智能团队或 Agent 池编辑记忆');
    const schema = (memoryId ? memoryEditInput : memoryInput).extend({ suggestFor: z.string().max(100).optional() });
    const { suggestFor, ...input } = schema.parse(await context.body());
    const agent = suggestFor && suggestFor !== 'team' ? project.roomAgents(roomId).find(({ id }) => id === suggestFor) : undefined;
    if (suggestFor && suggestFor !== 'team' && !agent) throw new Problem(400, '请选择群内的 Agent');
    const metadata = suggestFor === undefined ? undefined : {
      sourcePlanId: targetId,
      suggestedScope: suggestFor === 'team' ? 'team' as const : agent ? 'agent' as const : undefined,
      suggestedAgentId: agent?.definitionId,
    };
    return project.memories.save(roomMemoryTarget(context), input, context.actor.name, memoryId, metadata);
  }
  add('POST', roomMemoryPath, saveTaskMemory);
  add('PUT', roomMemoryPath + '/:memoryId', saveTaskMemory);

  add('GET', '/api/rooms', ({ actor }) => project.rooms(actor.id));
  add('POST', '/api/rooms', async ({ actor, body }) => project.createRoom(actor, roomInput.parse(await body())));
  add('GET', '/api/rooms/:roomId', ({ actor, params }) => workflow.snapshot(params.roomId, actor.id));
  add('GET', '/api/rooms/:roomId/runner-status', ({ params }) => project.runners.forRoom(params.roomId, Boolean(accounts)));
  add('DELETE', '/api/rooms/:roomId', ({ actor, params }) => {
    const result = workflow.deleteRoom(params.roomId, actor);
    worker.cancelRoom(params.roomId);
    worker.kick();
    return result;
  });
  add('POST', '/api/rooms/:roomId/read', async ({ actor, params, body }) => {
    const raw = await body().catch(() => ({}));
    const { seq } = z.object({ seq: positiveCursor.optional() }).parse(raw ?? {});
    return project.markRoomRead(params.roomId, actor.id, seq);
  });
  add('GET', '/api/rooms/:roomId/agent-runs', ({ params, url }) => {
    const filters = z.object({
      agentId: z.string().max(100).optional(), stepId: z.string().max(100).optional(),
      before: z.string().regex(/^[a-f0-9]{32}$/).optional(), limit: z.coerce.number().int().min(1).max(100).default(40),
    }).parse(Object.fromEntries(url.searchParams));
    return workflow.runs.list(params.roomId, filters);
  });
  add('GET', '/api/rooms/:roomId/agent-runs/:runId', ({ params }) => ({
    ...workflow.runs.detail(params.roomId, params.runId), langfuseEnabled: worker.langfuseEnabled,
  }) satisfies AgentRunDetailResponse);
  add('POST', '/api/rooms/:roomId/members', async ({ params, body }) => {
    const { people } = z.object({ people: z.array(z.string().min(1).max(100)).max(100) }).parse(await body());
    return workflow.addMembers(params.roomId, people);
  });
  add('DELETE', '/api/rooms/:roomId/members/:personId', ({ actor, params }) => {
    const result = workflow.removeMember(params.roomId, actor, params.personId);
    worker.kick();
    return result;
  });
  add('POST', '/api/rooms/:roomId/roles', async ({ actor, params, body }) =>
    workflow.saveRole(params.roomId, actor, roomRoleInput.parse(await body())));
  add('PUT', '/api/rooms/:roomId/roles/:roleId', async ({ actor, params, body }) => {
    const { version, ...input } = roomRoleInput.extend({ version: versionInput }).parse(await body());
    const result = workflow.saveRole(params.roomId, actor, input, params.roleId, version);
    worker.kick();
    return result;
  });
  add('DELETE', '/api/rooms/:roomId/roles/:roleId', async ({ actor, params, body }) => {
    const { version } = z.object({ version: versionInput }).parse(await body());
    return workflow.deleteRole(params.roomId, actor, params.roleId, version);
  });

  add('GET', '/api/rooms/:roomId/messages', ({ params, url }) => {
    const before = positiveCursor.positive().parse(url.searchParams.get('before'));
    return project.messages(params.roomId, before);
  });
  add('POST', '/api/rooms/:roomId/messages', async ({ actor, params, body }) => {
    const message = project.say(params.roomId, actor, messageInput.parse(await body()));
    worker.kick();
    return message;
  });
  add('POST', '/api/rooms/:roomId/chat-jobs/:jobId/retry', ({ params }) => {
    workflow.retryChat(params.roomId, params.jobId);
    worker.kick();
    return { ok: true };
  });

  add('POST', '/api/rooms/:roomId/resources', async ({ params, actor, body }) => (
    project.saveResource(params.roomId, actor, resourceInput.parse(await body()))
  ));
  add('PUT', '/api/rooms/:roomId/resources/:resourceId', async ({ params, actor, body }) => (
    project.saveResource(params.roomId, actor, resourceInput.parse(await body()), params.resourceId)
  ));
  add('GET', '/api/rooms/:roomId/resources/:resourceId/versions', ({ params }) => (
    project.resourceVersions(params.roomId, params.resourceId)
  ));
  add('DELETE', '/api/rooms/:roomId/resources/:resourceId', async ({ params, actor, body }) => {
    const { version } = z.object({ version: versionInput }).parse(await body());
    return project.deleteResource(params.roomId, params.resourceId, actor, version);
  });
  add('GET', '/api/rooms/:roomId/resources/:resourceId/content', ({ params, url, response }) =>
    resourceDownload(response, project.resourceContent(params.roomId, params.resourceId, resourceVersion(url))));

  const library = project.library;
  const personalFiles = '/api/library/resources';
  add('GET', personalFiles, ({ actor }) => library.list(actor));
  add('POST', personalFiles, async ({ actor, body }) => library.save(actor, personalFileInput.parse(await body())));
  add('PUT', personalFiles + '/:resourceId', async ({ actor, params, body }) =>
    library.save(actor, personalFileInput.parse(await body()), params.resourceId));
  add('DELETE', personalFiles + '/:resourceId', async ({ actor, params, body }) => {
    const { version } = z.object({ version: versionInput }).parse(await body());
    return library.remove(actor, params.resourceId, version);
  });
  add('GET', personalFiles + '/:resourceId/versions', ({ actor, params }) => library.versions(actor, params.resourceId));
  add('GET', personalFiles + '/:resourceId/content', ({ actor, params, url, response }) =>
    resourceDownload(response, library.content(actor, params.resourceId, resourceVersion(url))));
  add('POST', '/api/rooms/:roomId/resources/import', async ({ actor, params, body }) =>
    library.import(actor, params.roomId, fileRefInput.parse(await body())));

  const teamFiles = '/api/teams/:teamId/resources';
  add('GET', teamFiles, ({ actor, params }) => {
    project.ensureTeamAccess(actor, params.teamId);
    return project.teamResources.list(params.teamId);
  });
  async function saveTeamFile({ actor, params, body }: Context) {
    project.ensureTeamAccess(actor, params.teamId);
    return project.teamResources.save(params.teamId, actor.name, teamResourceInput.parse(await body()), params.resourceId);
  }
  add('POST', teamFiles, saveTeamFile);
  add('PUT', teamFiles + '/:resourceId', saveTeamFile);
  add('GET', teamFiles + '/:resourceId/versions', ({ actor, params }) => {
    project.ensureTeamAccess(actor, params.teamId);
    return project.teamResources.versions(params.teamId, params.resourceId);
  });
  add('GET', teamFiles + '/:resourceId/content', ({ actor, params, url, response }) => {
    project.ensureTeamAccess(actor, params.teamId);
    return resourceDownload(response, project.teamResources.content(params.teamId, params.resourceId, resourceVersion(url)));
  });

  add('POST', '/api/rooms/:roomId/plans', async ({ params, actor, body }) => (
    workflow.createManual(params.roomId, actor, planInput.parse(await body()))
  ));
  add('DELETE', '/api/rooms/:roomId/plans/:planId', async ({ params, actor, body }) => {
    const { version } = z.object({ version: versionInput }).parse(await body());
    return workflow.deleteDraft(params.roomId, params.planId, actor, version);
  });
  add('POST', '/api/rooms/:roomId/plans/:planId/archive', async ({ params, body }) => {
    const { version, archived } = z.object({ version: versionInput, archived: z.boolean() }).parse(await body());
    return workflow.archive(params.roomId, params.planId, version, archived);
  });
  add('POST', '/api/rooms/:roomId/plans/:planId/start', async ({ params, actor, body }) => {
    const { version } = z.object({ version: versionInput }).strict().parse(await body());
    const plan = workflow.start(params.roomId, params.planId, actor, version);
    worker.kick();
    return plan;
  });
  add('POST', '/api/rooms/:roomId/steps/:stepId/review', async ({ params, actor, body }) => {
    const step = workflow.review(params.roomId, params.stepId, actor, reviewInput.parse(await body()));
    worker.kick();
    return step;
  });
  add('POST', '/api/rooms/:roomId/steps/:stepId/retry', ({ params }) => {
    const step = workflow.retryStep(params.roomId, params.stepId);
    worker.kick();
    return step;
  });

  add('POST', '/api/rooms/:roomId/steps/:stepId/cancel', async ({ params, body }) => {
    const { attempt } = z.object({ attempt: z.number().int().positive() }).parse(await body());
    worker.cancelStep(params.roomId, params.stepId, attempt);
    worker.kick();
    return { ok: true };
  });

  add('GET', '/api/rooms/:roomId/events', ({ params, url, response, request, actor }) => {
    const last = request.headers['last-event-id'];
    let cursor = positiveCursor.parse(url.searchParams.get('after') ?? last ?? '0');
    const { roomId } = params;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive',
    });
    response.write(': connected\n\n');
    const authorized = () => {
      try {
        accounts?.actor(request);
        project.room(roomId, actor.id);
        return true;
      } catch {
        response.end();
        return false;
      }
    };
    const tick = () => {
      if (response.writableEnded || response.writableNeedDrain) return;
      const next = project.cursor(roomId);
      if (next <= cursor) return;
      if (!project.roomAvailable(roomId)) { response.end(); return; }
      if (!authorized()) return;
      cursor = next;
      response.write(`id: ${cursor}\nevent: refresh\ndata: ${cursor}\n\n`);
    };
    const pending = new Map<string, LiveReply>();
    const flush = () => {
      if (response.writableEnded || !pending.size || !authorized()) return;
      for (const [jobId, payload] of pending) {
        if (response.writableEnded || response.writableNeedDrain) return;
        pending.delete(jobId);
        if (!response.write(`event: stream\ndata: ${JSON.stringify(payload)}\n\n`)) return;
      }
    };
    const push = ({ roomId: source, ...payload }: LiveReply & { roomId: string }) => {
      if (source !== roomId || response.writableEnded) return;
      pending.set(payload.jobId, payload);
      flush();
    };
    worker.on('stream', push);
    response.on('drain', flush);
    worker.liveReplies(roomId).forEach(push);
    const ticker = setInterval(tick, 160);
    const heartbeat = setInterval(() => {
      if (!response.writableEnded && authorized() && !response.writableNeedDrain) response.write(': heartbeat\n\n');
    }, 15_000);
    response.on('close', () => {
      worker.off('stream', push);
      response.off('drain', flush);
      clearInterval(ticker);
      clearInterval(heartbeat);
    });
    tick();
    return handled;
  });

  return async (request: IncomingMessage, response: ServerResponse) => {
    try {
      accounts?.checkWebRequest(request);
      const address = accounts?.origin ?? apiAddress(request, allowIpAccess);
      const url = new URL(request.url ?? '/', address);
      if (url.origin !== address.origin) throw new Problem(403, '请求地址无效');
      if (request.headers.origin && request.headers.origin !== url.origin) throw new Problem(403, '此服务仅接受同源请求');
      const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
      for (const route of routes) {
        if (route.method !== request.method) continue;
        const params = match(route, parts);
        if (!params) continue;
        const actor = route.anonymous ? { id: '', name: '', role: 'member' } as const : ensureActor(request);
        if (params.roomId) project.room(params.roomId, actor.id);
        const result = await route.handle({ request, response, url, params, actor, body: async () => {
          const value = await body(request);
          if (accounts && !route.anonymous) accounts.actor(request);
          if (params.roomId) project.room(params.roomId, actor.id);
          return value;
        } });
        if (result !== handled) json(response, 200, result);
        return;
      }
      throw new Problem(404, '接口不存在');
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof Problem) json(response, error.statusCode, { error: error.message });
      else if (error instanceof ZodError) json(response, 400, { error: error.issues.map((issue) => [issue.path.join('.'), issue.message].filter(Boolean).join(' · ')).join('。') });
      else if (error instanceof URIError) json(response, 400, { error: '请求参数格式错误' });
      else {
        console.error(error);
        json(response, 500, { error: '请求失败，请查看本地服务日志' });
      }
    }
  };
}
