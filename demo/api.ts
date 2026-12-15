import { READ_MATERIAL_TOOL, type Agent, type AttachmentInput, type FileRef, type Memory, type MemoryInput,
  type Message, type Person, type Skill, type Team, type Tool } from '../shared/contracts.js';
import { ApiError } from '../web/client.js';
import { Files, attachment } from './files.js';
import { catalog, now, roomSnapshot, uid } from './scenario.js';
import { Simulation } from './workflow.js';

function find<T extends { id: string }>(items: T[], id: string) {
  const item = items.find(entry => entry.id === id);
  if (!item) throw new Error('找不到该演示数据，请刷新重试');
  return item;
}

function publish<T extends { id: string; version: number }>(items: T[], id: string, data: unknown) {
  const previous = id ? find(items, id) : undefined;
  const saved = { ...data as T, id: id || uid(), version: (previous?.version ?? 0) + 1 };
  if (previous) items[items.indexOf(previous)] = saved;
  else items.push(saved);
  return saved;
}

export function createDemo(schedule?: ConstructorParameters<typeof Simulation>[1]) {
  const { people, agents, teams } = catalog();
  const skills: Skill[] = [{ id: 'review', name: '需求评审', content: '按场景、范围和验收标准整理需求。', version: 1 }];
  const tools: Tool[] = [READ_MATERIAL_TOOL];
  const rooms = [new Simulation(roomSnapshot('夜间模式迭代', teams[0], [...people]), schedule)];
  rooms[0].seed();
  const files = new Map<string, Files>();
  const memories = new Map<string, Memory[]>();
  const visible = (user: string) => rooms.filter(r => r.state.members.some(m => m.id === user));
  function room(id: string, user: string) {
    const result = visible(user).find(r => r.state.room.id === id);
    if (!result) throw new Error('无法访问该群聊');
    return result;
  }
  function bucket(key: string) {
    if (!files.has(key)) files.set(key, new Files());
    return files.get(key)!;
  }

  function route(path: string, user: string, method: string, data: unknown) {
    const [pathname, search] = path.split('?');
    const query = new URLSearchParams(search);
    const [group, id, section, item, action] = pathname.slice(1).split('/');
    const read = method === 'GET';
    if (path === '/health') return { authMode: 'demo', runtime: 'demo' };
    if (path === '/sign-out') return;
    if (path === '/identity') {
      const person = people.find(p => p.id === (read ? user : (data as { personId: string }).personId));
      if (!person) throw new ApiError(401, '请选择演示身份');
      return read ? person : { person, token: person.id };
    }
    if (path === '/people' && read) return people;
    const actor = find(people, user);
    if (path === '/people') {
      const person = { ...data as Person, id: uid() };
      people.push(person);
      return person;
    }
    if (group === 'library' && id === 'resources') {
      const personal = bucket('user/' + user);
      if (section || !read) return personal.route(method, actor.name, data, section, item, query);
      return [
        ...personal.list().map(file => ({ ...file, visibility: 'private', roomId: null, roomName: null })),
        ...visible(user).flatMap(r => r.files.list().filter(f => f.kind !== 'memory').map(file => ({
          ...file, visibility: 'room', roomId: r.state.room.id, roomName: r.state.room.name,
        }))),
      ];
    }
    if (section === 'memories') {
      const scope = group === 'rooms' ? 'task' : group === 'agents' ? 'agent' : 'team';
      const key = scope === 'task' ? action : id;
      const rows = memories.get(key) ?? [];
      if (item === 'suggestions' || item === 'legacy') return [];
      if (action === 'versions') return rows.filter(m => m.id === item);
      if (read) return rows.filter((m, i) => rows.findIndex(other => other.id === m.id) === i);
      const input = data as MemoryInput;
      const memory: Memory = { ...input, id: item || uid(), scope, author: actor.name, createdAt: now(),
        version: (input.version ?? 0) + 1, sourcePlanId: null, suggestedScope: null, suggestedAgentId: null };
      memories.set(key, [memory, ...rows]);
      return memory;
    }
    if (group === 'skills') return read ? skills : publish(skills, id, data);
    if (group === 'tools') return read ? tools : publish(tools, id, { ...data as Tool, kind: 'mcp' });
    if (group === 'agents') {
      if (read) return agents;
      const agent = publish(agents, id, data as Agent);
      for (const team of teams) team.agents = team.agents.map(a => a.id === id ? agent : a);
      for (const sim of rooms) {
        const instance = sim.state.agents.find(a => a.definitionId === id);
        if (instance) {
          Object.assign(instance, agent);
          sim.notify();
        }
      }
      return agent;
    }
    if (group === 'teams') {
      if (section === 'resources') return bucket('team/' + id).route(method, actor.name, data, item, action, query);
      if (read) return teams;
      const input = data as Team;
      return publish(teams, id, { ...input, agents: [input.leadId, ...input.workerIds].map(key => find(agents, key)) });
    }
    if (group !== 'rooms') throw new Error('该功能需要完整版服务');
    if (!id) {
      if (read) return visible(user).map(r => r.state.room);
      const input = data as { name: string; teamId: string; people: string[] };
      const members = [actor, ...people.filter(p => p.id !== user && input.people.includes(p.id))];
      const sim = new Simulation(roomSnapshot(input.name, find(teams, input.teamId), members), schedule);
      rooms.unshift(sim);
      return sim.state.room;
    }
    const sim = room(id, user);
    const state = sim.state;
    if (!section && read) return { ...state, canManageRoles: actor.role === 'admin' || user === state.room.ownerId };
    if (!section && method === 'DELETE') {
      rooms.splice(rooms.indexOf(sim), 1);
      return;
    }
    if (section === 'read') return;
    if (section === 'runner-status') return {};
    if (section === 'agent-runs') {
      if (item) return sim.runs.find(r => r.run.id === item);
      const runs = sim.runs.map(r => r.run).filter(run =>
        (!query.has('agentId') || run.agentId === query.get('agentId')) &&
        (!query.has('stepId') || run.stepId === query.get('stepId')));
      const offset = runs.findIndex(run => run.id === query.get('before')) + 1;
      return runs.slice(offset, offset + 30);
    }
    const source = (ref: FileRef) => ref.roomId ? room(ref.roomId, user).files : bucket('user/' + user);
    let result: unknown;
    if (section === 'resources') {
      if (item === 'import') {
        const ref = data as FileRef;
        result = sim.files.copy(source(ref), ref, actor.name);
      } else {
        result = sim.files.route(method, actor.name, data, item, action, query);
        if (read) return result;
      }
    } else if (section === 'messages') {
      if (read) return [];
      const input = data as Pick<Message, 'text' | 'replyId' | 'targetId' | 'mentionIds'> & { attachments: AttachmentInput[] };
      const attachments = (input.attachments ?? []).map(file => {
        if ('base64' in file) return attachment(sim.files.save(file, actor.name));
        if (file.roomId === id) return attachment(sim.files.revision(file.id, file.version).info);
        return attachment(sim.files.copy(source(file), file, actor.name));
      });
      const msg = sim.message(actor, input.text, { replyId: input.replyId, targetId: input.targetId, mentionIds: input.mentionIds, attachments });
      if (input.targetId) sim.respond(actor, find(state.agents, input.targetId), msg);
    } else if (section === 'plans') {
      const plan = find(state.plans, item);
      if (action === 'start') sim.start(plan);
      else if (action === 'archive') plan.archivedAt = (data as { archived: boolean }).archived ? now() : undefined;
      else if (method === 'DELETE' && plan.status === 'draft') state.plans.splice(state.plans.indexOf(plan), 1);
      else throw new Error('该任务状态不支持此操作');
    } else if (section === 'steps') {
      const plan = state.plans.find(p => p.steps.some(s => s.id === item));
      if (!plan) throw new Error('任务已删除');
      sim.changeStep(plan, find(plan.steps, item), action, actor, data as Parameters<Simulation['changeStep']>[4]);
    } else if (section === 'members') {
      if (method === 'DELETE') {
        if (state.plans.some(p => p.steps.some(s => s.status !== 'complete' && s.reviewerIds.includes(item)))) {
          throw new Error('该成员还有未完成的审核');
        }
        state.members = state.members.filter(m => m.id !== item);
        state.roles.forEach(role => { role.memberIds = role.memberIds.filter(key => key !== item); });
      } else {
        const selected = (data as { people: string[] }).people;
        state.members.push(...people.filter(m => selected.includes(m.id) && !state.members.includes(m)));
      }
    } else if (section === 'roles') {
      if (method === 'DELETE') state.roles = state.roles.filter(r => r.id !== item);
      else publish(state.roles, item, data);
    } else throw new Error('该功能需要完整版服务');
    sim.notify();
    return result;
  }

  return {
    request: async <T>(path: string, token = '', options: { method?: string; value?: unknown; signal?: AbortSignal; blob?: boolean } = {}): Promise<T> => {
      options.signal?.throwIfAborted();
      return structuredClone(route(path, token, options.method ?? 'GET', options.value)) as T;
    },
    readEvents: async (id, token, signal, handlers) => {
      if (signal.aborted) return;
      const sim = room(id, token);
      sim.listeners.add(handlers.refresh);
      signal.addEventListener('abort', () => sim.listeners.delete(handlers.refresh), { once: true });
      handlers.connection(true);
    },
  } satisfies Pick<typeof import('../web/client.js'), 'request' | 'readEvents'>;
}
