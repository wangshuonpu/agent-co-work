import type { LegacyAgentMemory, Memory, MemoryInput, MemoryScope, MemorySuggestion, MemoryVersion, Person } from '../shared/contracts.js';
import { id, now, Problem, type Store } from './store.js';

export type MemoryTarget = { scope: MemoryScope; owner: string };
const fields = `m.id, m.scope, v.version, v.title, v.content, v.author, v.created_at AS createdAt,
  m.source_plan_id AS sourcePlanId, m.suggested_scope AS suggestedScope, m.suggested_agent_id AS suggestedAgentId`;
const latest = 'FROM memories m JOIN memory_versions v ON v.memory_id = m.id AND v.version = m.version';
const suggestionSource = `SELECT ${fields}, p.id AS planId, p.title AS planTitle ${latest}
  JOIN plans p ON p.id = m.owner JOIN rooms r ON r.id = p.room_id
  JOIN room_people rp ON rp.room_id = r.id AND rp.person_id = ?
  WHERE m.scope = 'task' AND m.suggested_scope = ?
  AND (CASE WHEN m.suggested_scope = 'team' THEN json_extract(r.team_config, '$.id') ELSE m.suggested_agent_id END) = ?`;
const legacyAgentSource = `SELECT ${fields}, t.id AS teamId, json_extract(tv.config, '$.name') AS teamName ${latest}
  JOIN teams t ON m.owner = json_array(t.id, ?)
  JOIN team_versions tv ON tv.team_id = t.id AND tv.version = t.current_version
  WHERE m.scope = 'agent' AND (? OR EXISTS (
    SELECT 1 FROM rooms r JOIN room_people rp ON rp.room_id = r.id
    WHERE rp.person_id = ? AND json_extract(r.team_config, '$.id') = t.id
  ))`;
const keywords = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9_]{2,}|\p{Script=Han}{1,2}/gu) ?? []);

export class Memories {
  constructor(private readonly store: Store) {}

  list({ scope, owner }: MemoryTarget, limit = 150): Memory[] {
    return this.store.all<Memory>(`SELECT ${fields} ${latest} WHERE m.scope = ? AND m.owner = ?
      ORDER BY v.created_at DESC, m.rowid DESC LIMIT ?`, scope, owner, limit);
  }

  get({ scope, owner }: MemoryTarget, memoryId: string): Memory {
    const memory = this.store.one<Memory>(`SELECT ${fields} ${latest} WHERE m.scope = ? AND m.owner = ? AND m.id = ?`, scope, owner, memoryId);
    if (!memory) throw new Problem(404, '记忆不存在');
    return memory;
  }

  versions(target: MemoryTarget, memoryId: string): MemoryVersion[] {
    this.get(target, memoryId);
    return this.store.all<MemoryVersion>(`SELECT version, title, content, author, created_at AS createdAt
      FROM memory_versions WHERE memory_id = ? ORDER BY version DESC`, memoryId);
  }

  save(target: MemoryTarget, input: MemoryInput, author: string, memoryId?: string, metadata?: {
    sourcePlanId: string; suggestedScope?: 'team' | 'agent'; suggestedAgentId?: string; sourceMemoryId?: string; sourceVersion?: number;
  }): Memory {
    return this.store.transaction(() => {
      const current = memoryId ? this.get(target, memoryId) : undefined;
      if (current && current.version !== input.version) throw new Problem(409, '记忆已有新版本，请重新打开后编辑');
      if (metadata?.sourceMemoryId) {
        const prior = this.store.one<{ id: string }>(`SELECT id FROM memories WHERE scope = ? AND owner = ? AND source_memory_id = ? AND source_version = ?`,
          target.scope, target.owner, metadata.sourceMemoryId, metadata.sourceVersion ?? null);
        if (prior) return this.get(target, prior.id);
      }
      const key = memoryId ?? id();
      const version = (current?.version ?? 0) + 1;
      if (current) {
        this.store.run('UPDATE memories SET version = ? WHERE id = ?', version, key);
        if (target.scope === 'task' && metadata) this.store.run(`UPDATE memories SET source_plan_id = ?,
          suggested_scope = ?, suggested_agent_id = ? WHERE id = ?`, metadata.sourcePlanId,
        metadata.suggestedScope ?? null, metadata.suggestedAgentId ?? null, key);
      }
      else this.store.run('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', key, target.scope, target.owner, version,
        metadata?.sourcePlanId ?? null, metadata?.suggestedScope ?? null, metadata?.suggestedAgentId ?? null,
        metadata?.sourceMemoryId ?? null, metadata?.sourceVersion ?? null);
      this.store.run('INSERT INTO memory_versions VALUES (?, ?, ?, ?, ?, ?)', key, version, input.title, input.content, author, now());
      return this.get(target, key);
    });
  }

  suggestions(target: MemoryTarget, personId: string): MemorySuggestion[] {
    return this.store.all<MemorySuggestion>(`${suggestionSource}
      AND NOT EXISTS (SELECT 1 FROM memories accepted WHERE accepted.scope = ? AND accepted.owner = ?
        AND accepted.source_memory_id = m.id AND accepted.source_version = v.version)
      ORDER BY v.created_at DESC, m.rowid DESC LIMIT 150`, personId, target.scope, target.owner, target.scope, target.owner);
  }

  acceptSuggestion(target: MemoryTarget, actor: Person, memoryId: string, version: number): Memory {
    const note = this.store.one<MemorySuggestion>(`${suggestionSource} AND m.id = ?`,
      actor.id, target.scope, target.owner, memoryId);
    if (!note) throw new Problem(404, '这条沉淀建议不可用');
    if (note.version !== version) throw new Problem(409, '任务记忆已有新版本，请重新读取');
    return this.save(target, note, actor.name, undefined, { sourcePlanId: note.planId, sourceMemoryId: note.id, sourceVersion: note.version });
  }

  legacyAgentMemories(target: MemoryTarget, actor: Person): LegacyAgentMemory[] {
    if (target.scope !== 'agent') return [];
    return this.store.all<LegacyAgentMemory>(`${legacyAgentSource} ORDER BY v.created_at DESC, m.rowid DESC LIMIT 150`,
      target.owner, actor.role === 'admin' ? 1 : 0, actor.id);
  }

  importLegacyAgentMemory(target: MemoryTarget, actor: Person, memoryId: string, version: number): Memory {
    return this.store.transaction(() => {
      if (target.scope !== 'agent') throw new Problem(404, '历史 Agent 记忆不存在');
      const note = this.store.one<LegacyAgentMemory>(`${legacyAgentSource} AND m.id = ?`,
        target.owner, actor.role === 'admin' ? 1 : 0, actor.id, memoryId);
      if (!note) throw new Problem(404, '历史 Agent 记忆不存在或已迁入');
      if (note.version !== version) throw new Problem(409, '记忆已有新版本，请重新读取');
      const moved = this.store.run('UPDATE OR IGNORE memories SET owner = ? WHERE id = ?', target.owner, memoryId);
      if (!moved.changes) throw new Problem(409, '已有同来源的 Agent 记忆，请先核对内容');
      return this.get(target, memoryId);
    });
  }

  async rememberTask(target: MemoryTarget, input: MemoryInput & { suggestedScope?: 'team' | 'agent' }, author: string, agentId: string, runId: string) {
    const active = this.store.one(`SELECT 1 FROM agent_runs WHERE id = ? AND status = 'running'`, runId);
    const plan = this.store.one(`SELECT 1 FROM plans WHERE id = ? AND status = 'active'`, target.owner);
    if (target.scope !== 'task' || !active || !plan) throw new Problem(409, '该任务或 Agent 执行已结束');
    const identical = this.store.one<Memory>(`SELECT ${fields} ${latest}
      WHERE m.scope = 'task' AND m.owner = ? AND v.title = ? AND v.content = ? AND v.author = ?
      AND m.suggested_scope IS ? AND m.suggested_agent_id IS ? LIMIT 1`,
    target.owner, input.title, input.content, author, input.suggestedScope ?? null, input.suggestedScope === 'agent' ? agentId : null);
    return identical ?? this.save(target, input, author, undefined, {
      sourcePlanId: target.owner, suggestedScope: input.suggestedScope,
      suggestedAgentId: input.suggestedScope === 'agent' ? agentId : undefined,
    });
  }

  context(targets: MemoryTarget[], query: string) {
    const terms = keywords(query.slice(0, 4_000));
    const items = targets.flatMap((target) => {
      const list = this.list(target, 60).map((memory) => ({
        memory, score: [...keywords(memory.title + ' ' + memory.content)].filter((term) => terms.has(term)).length,
      }));
      return list.sort((a, b) => b.score - a.score)
        .filter(({ score }, index) => target.scope === 'task' || score > 0 || index === 0)
        .slice(0, 2).map(({ memory }) => memory);
    });
    const visible = new Map(items.map((item) => [item.id, item]));
    return {
      excerpts: items.map(({ id, scope, title, content }) => ({ id, scope, title, excerpt: content.slice(0, 650) })),
      read: async (id: string) => {
        const memory = visible.get(id);
        if (!memory) throw new Problem(403, '该记忆未授权给当前执行');
        return JSON.stringify({ title: memory.title, scope: memory.scope, content: memory.content });
      },
    };
  }
}
