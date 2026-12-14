import { createHash } from 'node:crypto';
import type { Agent, AgentInput, Skill, SkillRef, Team, TeamInput } from '../shared/contracts.js';
import { id, Problem, type Store } from './store.js';

type SkillRow = Omit<Skill, 'workflow'> & { workflow: string | null };
const unpack = ({ workflow, ...skill }: SkillRow): Skill => workflow ? { ...skill, workflow: JSON.parse(workflow) } : skill;

export class Skills {
  constructor(private readonly store: Store) {}

  list(): Skill[] {
    return this.store.all<SkillRow>(`SELECT id, version, name, content, workflow FROM skill_versions AS s WHERE version =
      (SELECT MAX(version) FROM skill_versions WHERE id = s.id) ORDER BY name COLLATE NOCASE, id`).map(unpack);
  }

  save(input: Pick<Skill, 'name' | 'content' | 'workflow'>, skillId: string = id(), expectedVersion?: number): Skill {
    return this.store.transaction(() => {
      const current = this.store.one<{ version: number }>('SELECT MAX(version) AS version FROM skill_versions WHERE id = ?', skillId)?.version;
      if (expectedVersion !== undefined && current !== expectedVersion) throw new Problem(409, 'Skill 已更新或不存在，请重新读取');
      const version = (current ?? 0) + 1;
      this.store.run('INSERT INTO skill_versions VALUES (?, ?, ?, ?, ?)', skillId, version, input.name, input.content, input.workflow ? JSON.stringify(input.workflow) : null);
      return { id: skillId, version, ...input };
    });
  }

  resolve(refs: SkillRef[]): Skill[] {
    return [...new Map(refs.map((ref) => [ref.id, ref])).values()].map(({ id, version }) => {
      const skill = this.store.one<SkillRow>('SELECT * FROM skill_versions WHERE id = ? AND version = ?', id, version);
      if (!skill) throw new Problem(400, '所选 Skill 版本不存在');
      return unpack(skill);
    });
  }

  checkLength(refs: SkillRef[]) {
    if (this.resolve(refs).reduce((size, { content }) => size + content.length, 0) > 48_000) {
      throw new Problem(400, '同一次执行的团队和 Agent Skill 合计最多 48000 个字符');
    }
  }

  private migrateInline<T extends AgentInput | TeamInput>(config: T, owner: string): T {
    if (!config.skill?.trim()) return config;
    const skillId = 'legacy-' + createHash('sha256').update(JSON.stringify([owner, config.skill])).digest('hex');
    this.store.run('INSERT OR IGNORE INTO skill_versions (id, version, name, content) VALUES (?, 1, ?, ?)', skillId, (config.name + ' · 原有 Skill').slice(0, 100), config.skill);
    return { ...config, skill: '', skillRefs: [{ id: skillId, version: 1 }, ...config.skillRefs ?? []] };
  }

  agentConfig<T extends AgentInput>(input: T, agentId: string): T {
    const config = this.migrateInline(input, 'agent:' + agentId);
    this.checkLength(config.skillRefs ?? []);
    return config;
  }

  teamConfig<T extends TeamInput>(input: T, teamId: string): T {
    const config = this.migrateInline(input, 'team:' + teamId);
    this.checkLength(config.skillRefs ?? []);
    return config;
  }

  migrate() {
    this.store.transaction(() => {
      const agent = (config: Agent) => this.migrateInline(config, 'agent:' + config.id);
      const team = (config: Team) => ({
        ...this.migrateInline(config, 'team:' + config.id),
        agents: config.agents.map(agent),
      });
      const tables = [
        ['agent_versions', 'agent_id', 'config', (value: Agent, owner: string) => agent({ ...value, id: owner }), "$.skill"],
        ['team_versions', 'team_id', 'config', (value: Team, owner: string) => team({ ...value, id: owner }), "$.skill"],
        ['room_agents', 'definition_id', 'config', (value: Agent, owner: string) => agent({ ...value, id: owner }), "$.skill"],
        ['rooms', 'id', 'team_config', (value: Team) => team(value), "$.skill"],
      ] as const;
      for (const [table, owner, column, convert, path] of tables) {
        const nested = table === 'team_versions' || table === 'rooms'
          ? `OR EXISTS (SELECT 1 FROM json_each(${column}, '$.agents') WHERE trim(json_extract(value, '$.skill')) <> '')` : '';
        const rows = this.store.all<{ rowid: number; owner: string; config: string }>(`SELECT rowid, ${owner} AS owner, ${column} AS config
          FROM ${table} WHERE trim(json_extract(${column}, ?)) <> '' ${nested}`, path);
        for (const row of rows) {
          this.store.run(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, JSON.stringify(convert(JSON.parse(row.config), row.owner)), row.rowid);
        }
      }
    });
  }
}
