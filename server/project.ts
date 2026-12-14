import type {
  Agent, AgentInput, AttachmentInput, ChatJob, Message, Person, Resource, ResourceKind, ResourceVersion, Room, RoomAgent, Team, TeamInput,
} from '../shared/contracts.js';
import { id, now, Problem, Store } from './store.js';
import { FileLibrary } from './file-library.js';
import { RunnerPresence } from './runner-presence.js';
import { RoomRoles } from './room-roles.js';
import { Skills } from './skills.js';
import { Tools } from './tools.js';
import { Memories, type MemoryTarget } from './memory.js';
import { decodeResourceFile, TeamResources, type ResourceFileInput } from './team-resources.js';

type ConfigRow = { id: string; version: number; config: string };

const messageFields = `id, seq, author_id AS authorId, author_type AS authorType, author_name AS authorName,
  text, target_id AS targetId, reply_id AS replyId, plan_id AS planId, created_at AS createdAt,
  review_request AS reviewRequest, mention_ids AS mentionIds, attachments`;
type MessageRow = Omit<Message, 'reviewRequest' | 'mentionIds' | 'attachments'> & {
  attachments: string | null;
  reviewRequest: string | null;
  mentionIds: string | null;
};

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unpackMessage({ reviewRequest, mentionIds, attachments, ...message }: MessageRow): Message {
  const unpacked: Message = { ...message };
  if (attachments) unpacked.attachments = JSON.parse(attachments);
  if (reviewRequest) unpacked.reviewRequest = JSON.parse(reviewRequest);
  if (mentionIds) {
    const parsed = JSON.parse(mentionIds) as string[];
    if (parsed.length) unpacked.mentionIds = parsed;
  }
  return unpacked;
}
const roomFields = `id, owner_id AS ownerId, name, team_name AS teamName, team_version AS teamVersion, json_extract(team_config, '$.id') AS teamId, created_at AS createdAt`;
const resourceFields = `r.id, r.name, r.kind, v.mime, r.current_version AS version, r.updated_at AS updatedAt,
  v.author_name AS authorName, length(v.content) AS size`;

function config<T>(row: ConfigRow): T {
  return { ...JSON.parse(row.config), id: row.id, version: row.version } as T;
}

type ResourceInput = ResourceFileInput & { kind: 'file' | 'memory' };

export class Project {
  readonly library = new FileLibrary(this);
  readonly roles: RoomRoles;
  readonly runners: RunnerPresence;
  readonly skills: Skills;
  readonly tools: Tools;
  readonly memories: Memories;
  readonly teamResources: TeamResources;

  constructor(readonly store: Store) {
    this.runners = new RunnerPresence(store);
    this.roles = new RoomRoles(store);
    this.roles.migrate();
    this.skills = new Skills(store);
    this.tools = new Tools(store);
    this.memories = new Memories(store);
    this.teamResources = new TeamResources(store);
    this.teamResources.importLegacyKnowledge();
    this.skills.migrate();
  }

  people(): Person[] {
    return this.store.all('SELECT id, name, role FROM people ORDER BY rowid');
  }

  person(personId: string | undefined): Person {
    const person = personId && this.store.one<Person>('SELECT id, name, role FROM people WHERE id = ?', personId);
    if (!person) throw new Problem(401, '请先选择身份');
    return person;
  }

  addPerson(actor: Person, input: Pick<Person, 'name' | 'role'>): Person {
    if (actor.role !== 'admin') throw new Problem(403, '只有管理员可以添加人员');
    if (this.store.one('SELECT id FROM people WHERE name = ? COLLATE NOCASE', input.name)) {
      throw new Problem(409, '已存在同名人员');
    }
    const person = { id: id(), ...input };
    this.store.run('INSERT INTO people VALUES (?, ?, ?)', person.id, person.name, person.role);
    return person;
  }

  agents(): Agent[] {
    return this.store.all<ConfigRow>(`SELECT a.id, v.version, v.config FROM agents a JOIN agent_versions v
      ON v.agent_id = a.id AND v.version = a.current_version ORDER BY a.rowid`).map(config<Agent>);
  }

  saveAgent(input: AgentInput, agentId?: string, expectedVersion?: number): Agent {
    return this.store.transaction(() => {
      const previous = this.currentVersion('agents', agentId, expectedVersion);
      const newId = agentId ?? id();
      const version = previous + 1;
      this.tools.resolve(input.toolRefs ?? []);
      const data = { ...this.skills.agentConfig(input, newId), capabilities: [...new Set(input.capabilities)] };
      this.store.run(`INSERT INTO agents VALUES (?, ?) ON CONFLICT(id)
        DO UPDATE SET current_version = excluded.current_version`, newId, version);
      this.store.run('INSERT INTO agent_versions VALUES (?, ?, ?)', newId, version, JSON.stringify(data));
      if (agentId) {
        // Only the team roster and the in-room identity are pinned. Validate all live combinations.
        const teams = this.store.all<{ refs: string | null }>(`SELECT json_extract(r.team_config, '$.skillRefs') AS refs
          FROM rooms r JOIN room_agents ra ON ra.room_id = r.id WHERE ra.definition_id = ? AND r.deleted_at IS NULL
          UNION SELECT json_extract(tv.config, '$.skillRefs') FROM team_versions tv JOIN teams t
          ON t.id = tv.team_id AND t.current_version = tv.version
          WHERE EXISTS (SELECT 1 FROM json_each(tv.config, '$.agents') WHERE json_extract(value, '$.id') = ?)`, agentId, agentId);
        for (const { refs } of teams) this.skills.checkLength([...JSON.parse(refs ?? '[]'), ...(data.skillRefs ?? [])]);
        this.syncQueuedRunners(agentId);
        this.store.run(`INSERT INTO events (room_id) SELECT DISTINCT ra.room_id FROM room_agents ra
          JOIN rooms r ON r.id = ra.room_id WHERE ra.definition_id = ? AND r.deleted_at IS NULL`, agentId);
      }
      return { ...data, id: newId, version };
    });
  }

  // Reconcile old queued rows on startup as well as on publish. Never move a claimed job.
  syncQueuedRunners(agentId?: string) {
    this.store.run(`UPDATE jobs AS j SET runner_id = current.runner_id FROM (
      SELECT ra.id, CASE WHEN json_extract(av.config, '$.execution.mode') = 'runner'
        THEN json_extract(av.config, '$.execution.runnerId') END AS runner_id
      FROM room_agents ra JOIN agents a ON a.id = ra.definition_id
      JOIN agent_versions av ON av.agent_id = a.id AND av.version = a.current_version
      WHERE (? IS NULL OR ra.definition_id = ?)
    ) AS current WHERE j.status = 'queued' AND j.agent_id = current.id AND j.runner_id IS NOT current.runner_id`,
    agentId ?? null, agentId ?? null);
  }

  teams(): Team[] {
    const definitions = new Map(this.agents().map((agent) => [agent.id, agent]));
    return this.store.all<ConfigRow>(`SELECT t.id, v.version, v.config FROM teams t JOIN team_versions v
      ON v.team_id = t.id AND v.version = t.current_version ORDER BY t.rowid`).map(config<Team>)
      .map((team) => ({ ...team, agents: team.agents.map((agent) => definitions.get(agent.id) ?? agent) }));
  }

  saveTeam(input: TeamInput, teamId?: string, expectedVersion?: number): Team {
    const ids = [input.leadId, ...input.workerIds];
    if (new Set(ids).size !== ids.length) throw new Problem(400, '每个团队成员只能选一次');
    return this.store.transaction(() => {
      const previous = this.currentVersion('teams', teamId, expectedVersion);
      const agents = ids.map((agentId) => {
        const found = this.agents().find((agent) => agent.id === agentId);
        if (!found) throw new Problem(400, '所选 Agent 已不存在');
        return found;
      });
      const newId = teamId ?? id();
      const version = previous + 1;
      this.tools.resolve(input.toolRefs ?? []);
      const data = { ...this.skills.teamConfig(input, newId), agents };
      for (const agent of agents) this.skills.checkLength([...(data.skillRefs ?? []), ...(agent.skillRefs ?? [])]);
      this.store.run(`INSERT INTO teams VALUES (?, ?) ON CONFLICT(id)
        DO UPDATE SET current_version = excluded.current_version`, newId, version);
      this.store.run('INSERT INTO team_versions VALUES (?, ?, ?)', newId, version, JSON.stringify(data));
      return { ...data, id: newId, version };
    });
  }

  private currentVersion(table: 'agents' | 'teams', itemId?: string, expected?: number): number {
    if (!itemId) return 0;
    const row = this.store.one<{ current: number }>(`SELECT current_version AS current FROM ${table} WHERE id = ?`, itemId);
    if (!row) throw new Problem(404, '配置不存在');
    if (row.current !== expected) throw new Problem(409, '配置已更新，请重新打开后编辑');
    return row.current;
  }

  rooms(personId: string): Room[] {
    return this.store.all(`SELECT r.id, r.owner_id AS ownerId, r.name, r.team_name AS teamName, r.team_version AS teamVersion,
      json_extract(r.team_config, '$.id') AS teamId, r.created_at AS createdAt,
      (SELECT COUNT(*) FROM message_mentions mm
        WHERE mm.room_id = r.id AND mm.person_id = rp.person_id AND mm.message_seq > rp.last_read_seq) AS unreadMentions,
      (SELECT mm.message_id FROM message_mentions mm
        WHERE mm.room_id = r.id AND mm.person_id = rp.person_id AND mm.message_seq > rp.last_read_seq
        ORDER BY mm.message_seq DESC LIMIT 1) AS latestMentionMessageId,
      (SELECT mm.message_seq FROM message_mentions mm
        WHERE mm.room_id = r.id AND mm.person_id = rp.person_id AND mm.message_seq > rp.last_read_seq
        ORDER BY mm.message_seq DESC LIMIT 1) AS latestMentionSeq
      FROM rooms r
      JOIN room_people rp ON rp.room_id = r.id AND rp.person_id = ?
      WHERE r.deleted_at IS NULL
      ORDER BY r.created_at DESC, r.rowid DESC`, personId);
  }

  markRoomRead(roomId: string, personId: string, seq?: number) {
    const latest = this.store.one<{ seq: number }>(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE room_id = ?', roomId,
    )!.seq;
    const target = seq === undefined ? latest : Math.min(seq, latest);
    this.store.run(
      'UPDATE room_people SET last_read_seq = MAX(last_read_seq, ?) WHERE room_id = ? AND person_id = ?',
      target, roomId, personId,
    );
    const row = this.store.one<{ lastReadSeq: number }>(
      'SELECT last_read_seq AS lastReadSeq FROM room_people WHERE room_id = ? AND person_id = ?',
      roomId, personId,
    );
    return { lastReadSeq: row?.lastReadSeq ?? target };
  }

  room(roomId: string, personId: string): Room {
    const row = this.store.one<Room>(`SELECT ${roomFields} FROM rooms WHERE id = ? AND deleted_at IS NULL AND id IN
      (SELECT room_id FROM room_people WHERE person_id = ?)`, roomId, personId);
    if (!row) throw new Problem(404, '群聊不存在或你未加入');
    return row;
  }

  createRoom(actor: Person, input: { name: string; teamId: string; people: string[] }): Room {
    return this.store.transaction(() => {
      const team = this.teams().find((item) => item.id === input.teamId);
      if (!team) throw new Problem(400, '请选择智能团队');
      const room = { id: id(), ownerId: actor.id, name: input.name, teamName: team.name, teamVersion: team.version, teamId: team.id, createdAt: now() };
      this.store.run('INSERT INTO rooms (id, name, team_name, team_version, team_config, created_at, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)', room.id, room.name, team.name, team.version,
        JSON.stringify(team), room.createdAt, room.ownerId);
      this.insertMembers(room.id, [actor.id, ...input.people]);
      for (const agent of team.agents) {
        this.store.run('INSERT INTO room_agents VALUES (?, ?, ?, ?, ?, ?)', id(), room.id,
          agent.id === team.leadId ? 'lead' : 'worker', agent.id, agent.version, JSON.stringify(agent));
      }
      this.event(room.id);
      return room;
    });
  }

  insertMembers(roomId: string, people: string[]) {
    const currentSeq = this.store.one<{ seq: number }>(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE room_id = ?', roomId,
    )!.seq;
    for (const personId of new Set(people)) {
      this.person(personId);
      this.store.run(
        'INSERT OR IGNORE INTO room_people (room_id, person_id, last_read_seq) VALUES (?, ?, ?)',
        roomId, personId, currentSeq,
      );
    }
  }

  members(roomId: string): Person[] {
    return this.store.all(`SELECT p.id, p.name, p.role FROM people p JOIN room_people m
      ON p.id = m.person_id WHERE m.room_id = ? ORDER BY p.rowid`, roomId);
  }

  memoryTarget(roomId: string, scope: string, targetId: string): MemoryTarget {
    if (scope === 'task' && this.store.one('SELECT id FROM plans WHERE id = ? AND room_id = ? AND deleted_at IS NULL', targetId, roomId)) {
      return { scope, owner: targetId };
    }
    const teamId = this.roomTeam(roomId).id;
    if (scope === 'team' && targetId === teamId) return { scope, owner: teamId };
    if (scope === 'agent') {
      const agent = this.roomAgents(roomId).find(({ id }) => id === targetId);
      if (agent) return this.agentMemoryTarget(agent.definitionId);
    }
    throw new Problem(404, '记忆空间不存在');
  }

  ensureTeamAccess(actor: Person, teamId: string) {
    if (!this.store.one('SELECT 1 FROM teams WHERE id = ?', teamId)) throw new Problem(404, '团队不存在');
    if (actor.role !== 'admin' && !this.store.one(`SELECT 1 FROM rooms r JOIN room_people p ON p.room_id = r.id
      WHERE p.person_id = ? AND r.deleted_at IS NULL AND json_extract(r.team_config, '$.id') = ? LIMIT 1`, actor.id, teamId)) {
      throw new Problem(403, '请先加入这个团队的群聊');
    }
  }

  teamMemoryTarget(actor: Person, teamId: string): MemoryTarget {
    this.ensureTeamAccess(actor, teamId);
    return { scope: 'team', owner: teamId };
  }

  agentMemoryTarget(agentId: string): MemoryTarget {
    if (!this.store.one('SELECT 1 FROM agents WHERE id = ?', agentId)) throw new Problem(404, 'Agent 不存在');
    return { scope: 'agent', owner: agentId };
  }

  roomAvailable(roomId: string) {
    return Boolean(this.store.one('SELECT 1 FROM rooms WHERE id = ? AND deleted_at IS NULL', roomId));
  }

  roomTeam(roomId: string): Team {
    const row = this.store.one<{ config: string }>('SELECT team_config AS config FROM rooms WHERE id = ? AND deleted_at IS NULL', roomId);
    if (!row) throw new Problem(404, '群聊不存在');
    const team = JSON.parse(row.config) as Team;
    const agents = this.roomAgents(roomId).map(({ id, definitionId, role, ...agent }) => ({ ...agent, id: definitionId }));
    return { ...team, agents };
  }

  roomAgents(roomId: string): RoomAgent[] {
    return this.store.all<ConfigRow & { role: RoomAgent['role']; definitionId: string }>(`SELECT
      ra.id, av.version, av.config, ra.role, ra.definition_id AS definitionId FROM room_agents ra
      JOIN agents a ON a.id = ra.definition_id
      JOIN agent_versions av ON av.agent_id = a.id AND av.version = a.current_version
      WHERE ra.room_id = ? ORDER BY ra.rowid`, roomId)
      .map((row) => ({ ...config<Agent>(row), role: row.role, definitionId: row.definitionId }));
  }

  agentRunner(roomId: string, agentId: string | null) {
    const agent = this.roomAgents(roomId).find(({ id }) => id === agentId);
    return agent?.execution?.mode === 'runner' ? agent.execution.runnerId : null;
  }

  messages(roomId: string, before?: number): Message[] {
    return this.store.all<MessageRow>(`SELECT ${messageFields} FROM messages WHERE room_id = ? AND seq < ?
      ORDER BY seq DESC LIMIT 120`, roomId, before ?? Number.MAX_SAFE_INTEGER).reverse().map(unpackMessage);
  }

  message(roomId: string, messageId: string): Message {
    const row = this.store.one<MessageRow>(`SELECT ${messageFields} FROM messages WHERE room_id = ? AND id = ?`, roomId, messageId);
    if (!row) throw new Problem(404, '引用消息不存在');
    return unpackMessage(row);
  }

  agentContext(roomId: string, agent: RoomAgent, message: Message): Message[] {
    const end = message.seq + 1;
    if (agent.role === 'lead') return this.messages(roomId, end).slice(-24);
    return this.store.all<MessageRow>(`SELECT ${messageFields} FROM messages
      WHERE room_id = ? AND seq < ? AND (author_id = ? OR target_id = ?) ORDER BY seq DESC LIMIT 16`,
    roomId, end, agent.id, agent.id).reverse().map(unpackMessage);
  }

  private extractMentionedPeople(roomId: string, input: {
    authorType: Message['authorType']; authorId?: string; text: string;
    mentionIds?: string[]; reviewRequest?: Message['reviewRequest'];
  }): string[] {
    const members = this.members(roomId);
    const memberIds = new Set(members.map((member) => member.id));
    const found = new Set<string>();
    for (const personId of input.mentionIds ?? []) {
      if (memberIds.has(personId)) found.add(personId);
    }
    for (const personId of input.reviewRequest?.reviewerIds ?? []) {
      if (memberIds.has(personId)) found.add(personId);
    }
    if (input.text.includes('@')) {
      for (const member of members) {
        if (found.has(member.id)) continue;
        const pattern = new RegExp(`(?:^|[^\\w])@${escapeRegex(member.name)}(?![A-Za-z0-9_])`);
        if (pattern.test(input.text)) found.add(member.id);
      }
    }
    if (input.authorType === 'person' && input.authorId) found.delete(input.authorId);
    return [...found];
  }

  appendMessage(roomId: string, message: {
    authorType: Message['authorType']; authorId?: string; authorName: string; text: string;
    targetId?: string | null; replyId?: string | null; planId?: string; clientKey?: string;
    reviewRequest?: Message['reviewRequest']; mentionIds?: string[]; attachments?: Message['attachments'];
  }): Message {
    const messageId = id();
    const mentioned = this.extractMentionedPeople(roomId, message);
    this.store.run(`INSERT INTO messages
      (id, room_id, author_type, author_id, author_name, text, target_id, reply_id, plan_id, client_key, created_at, review_request, mention_ids, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, messageId, roomId, message.authorType, message.authorId ?? null,
    message.authorName, message.text, message.targetId ?? null, message.replyId ?? null,
    message.planId ?? null, message.clientKey ?? null, now(),
    message.reviewRequest ? JSON.stringify(message.reviewRequest) : null,
    mentioned.length ? JSON.stringify(mentioned) : null,
    message.attachments?.length ? JSON.stringify(message.attachments) : null);
    const created = this.message(roomId, messageId);
    for (const personId of mentioned) {
      this.store.run(
        'INSERT OR IGNORE INTO message_mentions (room_id, message_seq, message_id, person_id) VALUES (?, ?, ?, ?)',
        roomId, created.seq, created.id, personId,
      );
    }
    return created;
  }

  say(roomId: string, person: Person, input: {
    text: string; targetId: string | null; replyId: string | null; mentionIds?: string[]; clientKey: string; attachments?: AttachmentInput[];
  }): Message {
    return this.store.transaction(() => {
      this.room(roomId, person.id);
      const existing = this.store.one<{ id: string }>(
        'SELECT id FROM messages WHERE room_id = ? AND author_id = ? AND client_key = ?', roomId, person.id, input.clientKey);
      if (existing) return this.message(roomId, existing.id);
      if (input.replyId) this.message(roomId, input.replyId);
      if (input.targetId && !this.roomAgents(roomId).some((agent) => agent.id === input.targetId)) {
        throw new Problem(400, '请在当前群聊选择 Agent');
      }
      const attachments = input.attachments?.map((file) => this.library.attach(person, roomId, file));
      if (attachments && new Set(attachments.map((file) => file.id)).size !== attachments.length) {
        throw new Problem(400, '一条消息只可选择同一文件的一个版本');
      }
      const message = this.appendMessage(roomId, { ...input, attachments, authorType: 'person', authorId: person.id, authorName: person.name });
      this.markRoomRead(roomId, person.id, message.seq);
      if (input.targetId) this.enqueueChat(roomId, input.targetId, message.id);
      this.event(roomId);
      return message;
    });
  }

  enqueueChat(roomId: string, agentId: string, messageId: string, forwarded = false) {
    this.store.run(`INSERT INTO jobs (id, room_id, kind, agent_id, message_id, forwarded, status, runner_id)
      VALUES (?, ?, 'chat', ?, ?, ?, 'queued', ?) ON CONFLICT(message_id, agent_id) DO NOTHING`,
    id(), roomId, agentId, messageId, Number(forwarded), this.agentRunner(roomId, agentId));
  }

  chatJobs(roomId: string): ChatJob[] {
    return this.store.all<ChatJob>(`SELECT j.id, j.agent_id AS agentId, j.message_id AS messageId, j.status, j.error, j.runner_id AS runnerId,
      r.id AS runId, r.status AS runStatus, r.started_at AS startedAt, NULLIF(r.timeout_ms, 0) AS timeoutMs, r.phase
      FROM jobs j LEFT JOIN agent_runs r ON j.status <> 'queued' AND r.id =
        (SELECT id FROM agent_runs WHERE job_id = j.id ORDER BY attempt DESC LIMIT 1)
      WHERE j.room_id = ? AND j.kind = 'chat' AND j.status IN ('queued', 'running', 'failed')
      ORDER BY j.seq DESC LIMIT 30`, roomId).reverse();
  }

  resources(roomId: string): Resource[] {
    return this.store.all(`SELECT ${resourceFields} FROM resources r JOIN resource_versions v
      ON v.resource_id = r.id AND v.version = r.current_version WHERE r.room_id = ? AND r.deleted_at IS NULL
      ORDER BY r.updated_at DESC, r.rowid DESC`, roomId);
  }

  findResource(roomId: string, resourceId: string, includeDeleted = false) {
    return this.store.one<Resource>(`SELECT ${resourceFields} FROM resources r JOIN resource_versions v
      ON v.resource_id = r.id AND v.version = r.current_version WHERE r.room_id = ? AND r.id = ?
      AND (? = 1 OR r.deleted_at IS NULL)`, roomId, resourceId, Number(includeDeleted));
  }

  resource(roomId: string, resourceId: string): Resource {
    const item = this.findResource(roomId, resourceId);
    if (!item) throw new Problem(404, '资料不存在');
    return item;
  }

  resourceVersions(roomId: string, resourceId: string): ResourceVersion[] {
    this.resource(roomId, resourceId);
    return this.store.all(`SELECT version, name, mime, length(content) AS size, author_name AS authorName, created_at AS createdAt
      FROM resource_versions WHERE resource_id = ? ORDER BY version DESC`, resourceId);
  }

  resourceContent(roomId: string, resourceId: string, version?: number, includeDeleted = false) {
    const item = this.findResource(roomId, resourceId, includeDeleted);
    if (!item) throw new Problem(404, '资料不存在');
    const row = this.store.one<{ content: Uint8Array; mime: string; name: string }>(
      'SELECT content, mime, name FROM resource_versions WHERE resource_id = ? AND version = ?', resourceId, version ?? item.version);
    if (!row) throw new Problem(404, '资料版本不存在');
    return { name: row.name, mime: row.mime, content: Buffer.from(row.content) };
  }

  deleteResource(roomId: string, resourceId: string, actor: Person, version: number) {
    return this.store.transaction(() => {
      this.room(roomId, actor.id);
      const resource = this.resource(roomId, resourceId);
      if (resource.version !== version) throw new Problem(409, '资料已有新版本，请刷新后删除');
      if (this.store.one("SELECT 1 FROM steps WHERE artifact_id = ? AND status = 'review'", resourceId)) {
        throw new Problem(409, '产物正在等待审核，请先处理审核');
      }
      this.store.run('UPDATE resources SET deleted_at = ? WHERE id = ?', now(), resourceId);
      this.event(roomId);
      return { ok: true };
    });
  }

  saveResource(roomId: string, person: Person, input: ResourceInput, resourceId?: string): Resource {
    const { content, mime } = decodeResourceFile(input);
    return this.store.transaction(() => {
      const existing = resourceId ? this.resource(roomId, resourceId) : undefined;
      if (existing?.kind === 'artifact') throw new Problem(403, '任务产物由任务尝试提交新版本');
      if (existing && existing.version !== input.expectedVersion) throw new Problem(409, '资料已有新版本，请刷新后编辑');
      const item = this.writeResource(roomId, { ...input, mime, content, authorName: person.name }, existing);
      this.event(roomId);
      return item;
    });
  }

  writeResource(roomId: string, input: {
    name: string; kind: ResourceKind; mime: string; content: Buffer; authorName: string;
  }, existing?: Resource): Resource {
    const version = (existing?.version ?? 0) + 1;
    const resourceId = existing?.id ?? id();
    const savedAt = now();
    this.store.run(`INSERT INTO resources (id, room_id, name, kind, current_version, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id)
      DO UPDATE SET name = excluded.name, current_version = excluded.current_version, updated_at = excluded.updated_at`,
    resourceId, roomId, input.name, input.kind, version, savedAt);
    this.store.run('INSERT INTO resource_versions (resource_id, version, mime, content, author_name, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?)',
      resourceId, version, input.mime, input.content, input.authorName, savedAt, input.name);
    return this.resource(roomId, resourceId);
  }

  event(roomId: string) {
    this.store.run('INSERT INTO events (room_id) VALUES (?)', roomId);
  }

  cursor(roomId: string) {
    return this.store.one<{ cursor: number }>('SELECT COALESCE(MAX(seq), 0) AS cursor FROM events WHERE room_id = ?', roomId)!.cursor;
  }
}
