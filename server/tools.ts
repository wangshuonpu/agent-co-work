import { createHash } from 'node:crypto';
import { READ_MATERIAL_TOOL, type McpTool, type SkillRef, type Tool } from '../shared/contracts.js';
import { id, Problem, type Store } from './store.js';

type Config = Omit<McpTool, keyof SkillRef | 'kind'>;

export class Tools {
  constructor(private readonly store: Store) {}

  list(): Tool[] {
    const rows = this.store.all<{ id: string; version: number; config: string }>(`SELECT id, version, config FROM tool_versions AS t
      WHERE version = (SELECT MAX(version) FROM tool_versions WHERE id = t.id) ORDER BY rowid`);
    return [READ_MATERIAL_TOOL, ...rows.map(({ config, ...ref }) => ({ ...JSON.parse(config) as Config, ...ref, kind: 'mcp' as const }))];
  }

  save(input: Config, toolId: string = id(), expectedVersion?: number): McpTool {
    return this.store.transaction(() => {
      const current = this.store.one<{ version: number }>('SELECT MAX(version) AS version FROM tool_versions WHERE id = ?', toolId)?.version;
      if (expectedVersion !== undefined && current !== expectedVersion) throw new Problem(409, '工具已更新或不存在，请重新读取');
      const version = (current ?? 0) + 1;
      this.store.run('INSERT INTO tool_versions VALUES (?, ?, ?)', toolId, version, JSON.stringify(input));
      return { ...input, id: toolId, version, kind: 'mcp' };
    });
  }

  resolve(refs: SkillRef[]): Tool[] {
    return [...new Map(refs.map((ref) => [ref.id, ref])).values()].map((ref) => {
      if (ref.id === READ_MATERIAL_TOOL.id && ref.version === READ_MATERIAL_TOOL.version) return READ_MATERIAL_TOOL;
      const row = this.store.one<{ config: string }>('SELECT config FROM tool_versions WHERE id = ? AND version = ?', ref.id, ref.version);
      if (!row) throw new Problem(400, '所选工具版本不存在');
      return { ...JSON.parse(row.config) as Config, ...ref, kind: 'mcp' };
    });
  }
}

export function mcpTools(tools: McpTool[]) {
  const servers: Record<string, { type: 'http'; url: string; headers?: Record<string, string> }> = {};
  const allowed = new Set<string>();
  for (const tool of tools) {
    const name = 'cowork_' + createHash('sha256').update(JSON.stringify([tool.url, tool.tokenEnv])).digest('hex').slice(0, 12);
    const token = tool.tokenEnv ? process.env[tool.tokenEnv] : undefined;
    if (tool.tokenEnv && !token) throw new Problem(400, `工具「${tool.name}」的令牌环境变量未配置`);
    servers[name] = { type: 'http', url: tool.url, ...(token && { headers: { Authorization: 'Bearer ' + token } }) };
    allowed.add(`mcp__${name}__${tool.toolName}`);
  }
  return { servers, allowed };
}
