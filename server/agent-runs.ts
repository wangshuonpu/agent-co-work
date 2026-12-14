import { randomBytes } from 'node:crypto';
import type { AgentRun, AgentRunDetail, AgentRunEvent, AgentRunEventKind, AgentRunEventTrace, AgentRunStatus } from '../shared/contracts.js';
import { now, Problem, Store } from './store.js';

export type RuntimeObservation = {
  kind: AgentRunEventKind;
  detail?: AgentRunEvent['detail'];
  trace?: AgentRunEventTrace;
};

export const DEFAULT_AGENT_TIMEOUTS = { chatIdle: 120_000, stepIdle: 120_000 };
const MAX_TRACE_STRING = 40_000;
const MAX_TRACE_JSON = 160_000;

export class AgentTimeout extends Error {
  constructor(idleTimeoutMs: number) {
    super(`Agent 无进展超时，连续 ${Math.ceil(idleTimeoutMs / 1000)} 秒没有新的模型输出或工具进展，已请求取消本次调用。请重试。`);
  }
}

function clampValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_TRACE_STRING ? `${value.slice(0, MAX_TRACE_STRING)}\n…(已截断，原长 ${value.length} 字符)` : value;
  }
  if (value == null || typeof value !== 'object') return value;
  if (depth >= 8) return '[Nested]';
  if (Array.isArray(value)) {
    const items = value.slice(0, 60).map((item) => clampValue(item, depth + 1));
    if (value.length > 60) items.push(`…(共 ${value.length} 项，已截断)`);
    return items;
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) result[key] = clampValue(item, depth + 1);
  }
  return result;
}

function serializeTrace(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    const json = JSON.stringify(clampValue(value));
    if (json.length <= MAX_TRACE_JSON) return json;
    return JSON.stringify({ truncated: true, preview: json.slice(0, 4000) });
  } catch {
    return null;
  }
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

const fields = `r.id, r.job_id AS jobId, j.agent_id AS agentId, json_extract(COALESCE(av.config, a.config), '$.name') AS agentName,
  j.kind, j.message_id AS messageId, j.step_id AS stepId, json_extract(s.config, '$.title') AS stepTitle,
  r.attempt, r.runtime, r.model, r.status, r.started_at AS startedAt, r.finished_at AS finishedAt,
  NULLIF(r.timeout_ms, 0) AS timeoutMs, r.idle_timeout_ms AS idleTimeoutMs,
  r.error, r.export_status AS exportStatus, r.trace_url AS traceUrl, r.export_error AS exportError`;

const from = `FROM agent_runs r JOIN jobs j ON j.id = r.job_id
  JOIN room_agents a ON a.id = j.agent_id
  LEFT JOIN agent_versions av ON av.agent_id = a.definition_id AND av.version = r.agent_version
  LEFT JOIN steps s ON s.id = j.step_id`;

export class AgentRuns {
  constructor(private readonly store: Store) {}

  start(jobId: string, roomId: string, startedAt: string, idleTimeoutMs: number | null, runtime: AgentRun['runtime'], taskAttempt: number | null) {
    const runId = randomBytes(16).toString('hex');
    this.store.run(`INSERT INTO agent_runs (id, job_id, room_id, attempt, runtime, status, started_at, timeout_ms, idle_timeout_ms, phase, agent_version)
      VALUES (?, ?, ?, COALESCE(?, (SELECT COALESCE(MAX(attempt), 0) + 1 FROM agent_runs WHERE job_id = ?)), ?, 'running', ?, 0, ?, 'started',
        (SELECT a.current_version FROM jobs j JOIN room_agents ra ON ra.id = j.agent_id
          JOIN agents a ON a.id = ra.definition_id WHERE j.id = ?))`,
    runId, jobId, roomId, taskAttempt, jobId, runtime, startedAt, idleTimeoutMs, jobId);
    this.addEvent(runId, 'started', startedAt, {});
    return runId;
  }

  recordInput(roomId: string, runId: string, input: { system: string; prompt: string }) {
    const encoded = serializeTrace(input);
    if (!encoded) return;
    this.store.run('UPDATE agent_runs SET trace_input = ? WHERE id = ? AND room_id = ?', encoded, runId, roomId);
  }

  recordOutput(roomId: string, runId: string, output: string) {
    if (!output) return;
    const clamped = output.length > MAX_TRACE_STRING
      ? `${output.slice(0, MAX_TRACE_STRING)}\n…(已截断，原长 ${output.length} 字符)`
      : output;
    this.store.run('UPDATE agent_runs SET trace_output = ? WHERE id = ? AND room_id = ?', clamped, runId, roomId);
  }

  report(roomId: string, runId: string, observation: RuntimeObservation) {
    return this.store.transaction(() => {
      if (!this.store.one("SELECT id FROM agent_runs WHERE id = ? AND room_id = ? AND status = 'running'", runId, roomId)) return;
      const { kind, detail = {}, trace } = observation;
      const createdAt = now();
      const eventId = this.addEvent(runId, kind, createdAt, detail, trace);
      this.store.run('UPDATE agent_runs SET phase = ?, model = COALESCE(?, model) WHERE id = ?',
        kind, detail.model ?? null, runId);
      this.notify(roomId);
      return { id: eventId, kind, createdAt, detail, ...(trace ? { trace } : {}) } satisfies AgentRunEvent;
    });
  }

  finish(runId: string, status: Exclude<AgentRunStatus, 'running'>, error: string | null) {
    const finishedAt = now();
    const result = this.store.run(`UPDATE agent_runs SET status = ?, finished_at = ?, error = ?, phase = ?
      WHERE id = ? AND status = 'running'`, status, finishedAt, error, status, runId);
    if (result.changes) this.addEvent(runId, status, finishedAt, {});
    return Boolean(result.changes);
  }

  list(roomId: string, filters: { agentId?: string; stepId?: string; before?: string; limit: number }) {
    const where = ['r.room_id = ?'];
    const values: string[] = [roomId];
    if (filters.agentId) {
      where.push('j.agent_id = ?');
      values.push(filters.agentId);
    }
    if (filters.stepId) {
      where.push('j.step_id = ?');
      values.push(filters.stepId);
    }
    if (filters.before) {
      where.push('r.rowid < (SELECT rowid FROM agent_runs WHERE id = ? AND room_id = ?)');
      values.push(filters.before, roomId);
    }
    return this.store.all<AgentRun>(`SELECT ${fields} ${from} WHERE ${where.join(' AND ')}
      ORDER BY r.rowid DESC LIMIT ?`, ...values, filters.limit);
  }

  detail(roomId: string, runId: string): AgentRunDetail {
    const row = this.store.one<AgentRun & { traceInputRaw: string | null; traceOutputRaw: string | null }>(
      `SELECT ${fields}, r.trace_input AS traceInputRaw, r.trace_output AS traceOutputRaw ${from} WHERE r.room_id = ? AND r.id = ?`,
      roomId, runId);
    if (!row) throw new Problem(404, 'Agent 日志不存在');
    const { traceInputRaw, traceOutputRaw, ...run } = row;
    const events = this.store.all<Omit<AgentRunEvent, 'detail' | 'trace'> & { detail: string; trace: string | null }>(
      'SELECT id, kind, created_at AS createdAt, detail, trace FROM agent_run_events WHERE run_id = ? ORDER BY id', runId)
      .map((event) => {
        const parsedTrace = parseJson<AgentRunEventTrace>(event.trace);
        return {
          id: event.id,
          kind: event.kind,
          createdAt: event.createdAt,
          detail: JSON.parse(event.detail) as AgentRunEvent['detail'],
          ...(parsedTrace ? { trace: parsedTrace } : {}),
        };
      });
    const input = parseJson<{ system: string; prompt: string }>(traceInputRaw) ?? null;
    const output = traceOutputRaw ?? null;
    return { run, events, ...(input || output ? { trace: { input, output } } : {}) };
  }

  exportResult(roomId: string, runId: string, status: AgentRun['exportStatus'], traceUrl: string | null = null, error: string | null = null) {
    this.store.transaction(() => {
      this.store.run('UPDATE agent_runs SET export_status = ?, trace_url = COALESCE(?, trace_url), export_error = ? WHERE id = ? AND room_id = ?',
        status, traceUrl, error, runId, roomId);
      this.notify(roomId);
    });
  }

  recoverExports() {
    this.store.transaction(() => {
      const rooms = this.store.all<{ id: string }>("SELECT DISTINCT room_id AS id FROM agent_runs WHERE export_status = 'pending'");
      this.store.run("UPDATE agent_runs SET export_status = 'failed' WHERE export_status = 'pending'");
      for (const room of rooms) this.notify(room.id);
    });
  }

  private addEvent(runId: string, kind: AgentRunEventKind, at: string, detail: AgentRunEvent['detail'], trace?: AgentRunEventTrace) {
    return Number(this.store.run('INSERT INTO agent_run_events (run_id, kind, detail, trace, created_at) VALUES (?, ?, ?, ?, ?)',
      runId, kind, JSON.stringify(detail), serializeTrace(trace), at).lastInsertRowid);
  }

  private notify(roomId: string) {
    this.store.run('INSERT INTO events (room_id) VALUES (?)', roomId);
  }
}
