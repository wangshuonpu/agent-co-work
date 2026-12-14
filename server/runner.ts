import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { RuntimeObservation } from './agent-runs.js';
import type { RunnerAssignment, RunnerTool } from './runner-protocol.js';
import { createRuntime, type RunRequest, type Runtime } from './runtime.js';

const exec = promisify(execFile);
const workspaceInput = z.object({
  root: z.string().refine(isAbsolute),
  writable: z.boolean().default(false),
  commands: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/), z.object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
  })).default({}),
});
const configInput = z.object({
  url: z.url(),
  workspaces: z.record(z.uuid(), workspaceInput).default({}),
}).strict();
type RunnerConfig = z.infer<typeof configInput>;
type Post = (path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;

function runnerUrl(value: string) {
  const url = new URL(value);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
      || url.username || url.password || url.search || url.hash) {
    throw new Error('执行器地址必须使用 HTTPS，本机回环地址可使用 HTTP。');
  }
  return url.href.replace(/\/$/, '');
}

async function localWorkspace(assignment: RunnerAssignment, config: RunnerConfig, signal: AbortSignal): Promise<RunRequest['workspace']> {
  const workspace = config.workspaces[assignment.agentId];
  if (!workspace) return;
  const cwd = await realpath(workspace.root);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Agent 的工作区路径需要指向本机目录。');
  const names = assignment.role === 'worker' ? Object.keys(workspace.commands) : [];
  const commands = names.length ? {
    names,
    async run(name: string) {
      if (!Object.hasOwn(workspace.commands, name)) throw new Error('本机未授权此命令。');
      const { command, args } = workspace.commands[name];
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(?:ANTHROPIC_|LANGFUSE_|COWORK_RUNNER_)/.test(key)));
      try {
        const { stdout, stderr } = await exec(command, args, { cwd, signal, env, maxBuffer: 1024 * 1024 });
        return [stdout, stderr].filter(Boolean).join('\n').slice(-12_000) || '命令已通过。';
      } catch (error) {
        signal.throwIfAborted();
        const failure = error as { code?: string | number; stdout?: string; stderr?: string };
        const detail = [failure.stdout, failure.stderr].filter(Boolean).join('\n').slice(-12_000);
        throw new Error('本地命令 ' + name + ' 执行失败（' + failure.code + '）。' + (detail ? '\n' + detail : ''));
      }
    },
  } : undefined;
  return { cwd, writable: assignment.role === 'worker' && workspace.writable, commands };
}

function safeObservation(event: RuntimeObservation): RuntimeObservation {
  if (!event.trace || Buffer.byteLength(JSON.stringify(event.trace)) <= 300_000) return event;
  return { ...event, trace: {
    startedAt: event.trace.startedAt,
    metadata: { truncated: true, preview: JSON.stringify(event.trace).slice(0, 6000) },
  } };
}

export async function runAssignment(assignment: RunnerAssignment, config: RunnerConfig, runtime: Runtime, post: Post, shutdown: AbortSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([shutdown, controller.signal]);
  const call = (action: string, body?: unknown) => post(assignment.runId + '/' + action, body, signal);
  const observations: RuntimeObservation[] = [];
  let text: string | undefined;
  let inFlight: Promise<void> | undefined;
  const flush = () => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      while (observations.length || text !== undefined) {
        const body = { observations: observations.splice(0, 4), text };
        text = undefined;
        await call('updates', body);
      }
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  };
  const timer = setInterval(() => { void flush().catch((error) => controller.abort(error)); }, 400);
  const lease = setInterval(() => { void call('heartbeat').catch((error) => controller.abort(error)); }, 10_000);
  try {
    const workspace = await localWorkspace(assignment, config, signal);
    const tool = async (input: RunnerTool): Promise<string> => {
      const response = await call('tool', input) as { result: string };
      return response.result;
    };
    const result = await runtime.run({
      system: assignment.system, prompt: assignment.prompt, model: assignment.model,
      mcpTools: assignment.mcpTools, workspace, signal,
      readResource: assignment.tools.readResource ? (resourceId) => tool({ name: 'readResource', resourceId }) : undefined,
      readMemory: assignment.tools.readMemory ? (memoryId) => tool({ name: 'readMemory', memoryId }) : undefined,
      saveTaskMemory: assignment.tools.saveTaskMemory ? (note) => tool({ name: 'saveTaskMemory', note }) : undefined,
      onText: (output) => { text = output.slice(0, 150_000); },
      onObservation: (event) => { observations.push(safeObservation(event)); },
    });
    await flush();
    signal.throwIfAborted();
    await call('complete', { text: result });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1500) || '执行失败';
    await flush().catch(() => undefined);
    await post(assignment.runId + '/fail', { error: message }).catch(() => undefined);
    throw error;
  } finally {
    clearInterval(timer);
    clearInterval(lease);
  }
}

async function main() {
  if (!process.argv[2]) throw new Error('用法：pnpm runner <本地配置.json>');
  const config = configInput.parse(JSON.parse(await readFile(process.argv[2], 'utf8')));
  const url = runnerUrl(config.url);
  const token = process.env.COWORK_RUNNER_TOKEN;
  if (!token || token.length < 32) throw new Error('请设置当前设备的 COWORK_RUNNER_TOKEN。');
  const runtime = await createRuntime();
  if (runtime.name !== 'sdk') throw new Error('本地执行器需要 Claude Agent SDK，请配置 COWORK_RUNTIME=sdk。');
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  const post: Post = async (path, body, signal = shutdown.signal) => {
    const response = await fetch(url + '/runner/' + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const data = await response.json() as { error?: string } | null;
    if (!response.ok) throw new Error(data?.error ?? 'HTTP ' + response.status);
    return data;
  };
  console.log('本地执行器已启动，连接 ' + url);
  while (!shutdown.signal.aborted) {
    try {
      const assignment = await post('claim') as RunnerAssignment | null;
      if (assignment) {
        await runAssignment(assignment, config, runtime, post, shutdown.signal);
        continue;
      }
    } catch (error) {
      if (!shutdown.signal.aborted) console.error(error instanceof Error ? error.message : error);
    }
    await sleep(2000, undefined, { signal: shutdown.signal }).catch(() => undefined);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
