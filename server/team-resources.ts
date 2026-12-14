import type { TeamResource, ResourceVersion } from '../shared/contracts.js';
import { id, now, Problem, type Store } from './store.js';
import { MAX_FILE_BYTES } from './validation.js';

export type ResourceFileInput = { name: string; mime: string; text?: string; base64?: string; expectedVersion?: number };
type TeamFileInput = ResourceFileInput & { description: string };
const columns = `r.id, v.name, v.description, 'file' AS kind, v.mime, v.version,
  v.created_at AS updatedAt, v.author_name AS authorName, length(v.content) AS size`;
const from = 'FROM team_resources r JOIN team_resource_versions v ON v.resource_id = r.id';

export function decodeResourceFile(input: ResourceFileInput) {
  const content = input.text === undefined ? Buffer.from(input.base64 ?? '', 'base64') : Buffer.from(input.text);
  if (content.length > MAX_FILE_BYTES) throw new Problem(413, '文件上限为 5 MB');
  return { content, mime: /^[\w.+-]+\/[\w.+-]+$/.test(input.mime) ? input.mime : 'application/octet-stream' };
}

export class TeamResources {
  constructor(private readonly store: Store) {}

  list(teamId: string): TeamResource[] {
    return this.store.all(`SELECT ${columns} ${from} WHERE r.team_id = ? AND v.version = r.current_version
      ORDER BY v.created_at DESC, r.rowid DESC`, teamId);
  }

  get(teamId: string, resourceId: string, version?: number): TeamResource {
    const row = this.store.one<TeamResource>(`SELECT ${columns} ${from}
      WHERE r.team_id = ? AND r.id = ? AND v.version = COALESCE(?, r.current_version)`, teamId, resourceId, version ?? null);
    if (!row) throw new Problem(404, '团队资料或版本不存在');
    return row;
  }

  versions(teamId: string, resourceId: string): ResourceVersion[] {
    this.get(teamId, resourceId);
    return this.store.all(`SELECT v.name, v.version, v.mime, length(v.content) AS size,
      v.author_name AS authorName, v.created_at AS createdAt ${from}
      WHERE r.team_id = ? AND r.id = ? ORDER BY v.version DESC`, teamId, resourceId);
  }

  content(teamId: string, resourceId: string, version?: number) {
    const row = this.store.one<{ name: string; description: string; content: Uint8Array; mime: string }>(
      `SELECT v.name, v.description, v.content, v.mime ${from}
      WHERE r.team_id = ? AND r.id = ? AND v.version = COALESCE(?, r.current_version)`, teamId, resourceId, version ?? null);
    if (!row) throw new Problem(404, '团队资料或版本不存在');
    return { ...row, content: Buffer.from(row.content) };
  }

  save(teamId: string, authorName: string, input: TeamFileInput, resourceId?: string): TeamResource {
    const file = decodeResourceFile(input);
    return this.store.transaction(() => {
      const current = resourceId ? this.get(teamId, resourceId) : undefined;
      if (current && current.version !== input.expectedVersion) throw new Problem(409, '资料已有新版本，请刷新后编辑');
      const key = current?.id ?? id();
      const version = (current?.version ?? 0) + 1;
      this.store.run(`INSERT INTO team_resources VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET current_version = excluded.current_version`, key, teamId, version);
      this.store.run('INSERT INTO team_resource_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        key, version, input.name, input.description, file.mime, file.content, authorName, now());
      return this.get(teamId, key);
    });
  }

  importLegacyKnowledge() {
    this.store.transaction(() => {
      const teams = this.store.all<{ id: string; knowledge: string }>(`SELECT t.id, json_extract(tv.config, '$.knowledge') AS knowledge
        FROM teams t JOIN team_versions tv ON tv.team_id = t.id AND tv.version = t.current_version
        WHERE trim(json_extract(tv.config, '$.knowledge')) <> ''`);
      for (const team of teams) {
        const key = 'legacy-team-knowledge-' + team.id;
        const inserted = this.store.run('INSERT OR IGNORE INTO team_resources VALUES (?, ?, 1)', key, team.id);
        if (!inserted.changes) continue;
        this.store.run('INSERT INTO team_resource_versions VALUES (?, 1, ?, ?, ?, ?, ?, ?)', key,
          '团队参考资料.md', '原团队配置中的参考资料', 'text/markdown', Buffer.from(team.knowledge), '团队配置', now());
      }
    });
  }
}
