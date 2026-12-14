import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { Problem } from './store.js';
import { runnerKey } from './validation.js';
import { runnerResultInput, runnerToolInput, runnerUpdatesInput } from './runner-protocol.js';
import type { Worker } from './worker.js';
import type { Accounts } from './accounts.js';

const tokenSchema = z.record(runnerKey, z.string().min(32).max(256));
const leasePath = /^\/runner\/([a-f0-9]{32})\/(heartbeat|updates|tool|complete|fail)$/;
const digest = (token: string) => createHash('sha256').update(token).digest();

export function runnerTokens(raw: string | undefined) {
  try {
    return tokenSchema.parse(raw ? JSON.parse(raw) : {});
  } catch {
    throw new Error('COWORK_RUNNER_TOKENS 必须是执行器 ID 到至少 32 字符令牌的 JSON 对象');
  }
}

async function input(request: IncomingMessage) {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > 2_000_000) {
      request.resume();
      throw new Problem(413, '执行器报告过大');
    }
    parts.push(data);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } catch {
    throw new Problem(400, '无效的执行器请求');
  }
}

export function createRunnerApi(worker: Worker, tokens: Record<string, string>, accounts?: Accounts) {
  const presence = worker.workflow.project.runners;
  if (!accounts) presence.registerStatic(Object.keys(tokens));
  const identities = Object.entries(tokens).map(([id, token]) => ({ id, digest: digest(token) }));
  if (!accounts && new Set(Object.values(tokens)).size !== identities.length) throw new Error('每个执行器必须使用不同的令牌');
  return async (request: IncomingMessage, response: ServerResponse) => {
    const reply = (status: number, result: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(result));
    };
    try {
      accounts?.checkConnection(request);
      const token = /^Bearer (.{32,256})$/.exec(request.headers.authorization ?? '')?.[1];
      function authenticate(): { id: string; personId?: string } {
        if (token) {
          const runner = accounts ? accounts.deviceForToken(token)
            : identities.find((identity) => timingSafeEqual(digest(token), identity.digest));
          if (runner) return runner;
        }
        throw new Problem(401, '执行器未登记或令牌无效');
      }
      const runner = authenticate();
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (request.method !== 'POST') throw new Problem(405, '仅支持 POST');
      if (path === '/runner/claim') {
        presence.seen(runner.id);
        reply(200, await worker.claimRunner(runner.id, runner.personId));
        return;
      }
      const action = leasePath.exec(path);
      if (!action) throw new Problem(404, '执行器接口不存在');
      const [, runId, type] = action;
      const authorizeJob = () => {
        const current = authenticate();
        if (!accounts || !current.personId) return;
        const job = worker.workflow.runnerJob(current.id, runId);
        accounts.checkDeviceRoom(current.id, current.personId, job.roomId);
      };
      if (type === 'heartbeat') {
        authorizeJob();
        const lease = worker.workflow.runnerHeartbeat(runner.id, runId);
        presence.seen(runner.id);
        reply(200, lease);
      } else if (type === 'tool') {
        const body = runnerToolInput.parse(await input(request));
        authorizeJob();
        reply(200, { result: await worker.runnerTool(runner.id, runId, body) });
      } else {
        const body = await input(request);
        authorizeJob();
        if (type === 'updates') worker.runnerUpdates(runner.id, runId, runnerUpdatesInput.parse(body));
        if (type === 'complete') await worker.runnerResult(runner.id, runId, runnerResultInput.parse(body));
        if (type === 'fail') await worker.runnerResult(runner.id, runId, z.object({ error: z.string().min(1).max(1500) }).parse(body));
        reply(200, { ok: true });
      }
    } catch (error) {
      reply(error instanceof Problem ? error.statusCode : error instanceof z.ZodError ? 400 : 500,
        { error: error instanceof Problem ? error.message : '执行器请求失败' });
    }
  };
}
