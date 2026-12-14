import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer as createTlsServer } from 'node:https';
import { isIP } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { createApi } from './api.js';
import { Accounts, inviteOrigin } from './accounts.js';
import { DEFAULT_AGENT_TIMEOUTS } from './agent-runs.js';
import { createLangfuseExporter } from './langfuse.js';
import { Project } from './project.js';
import { createRuntime } from './runtime.js';
import { Store } from './store.js';
import { createRunnerApi, runnerTokens } from './runner-api.js';
import { Worker } from './worker.js';
import { Workflow } from './workflow.js';

const dev = process.argv.includes('--dev');
const root = resolve('dist');
const host = process.env.COWORK_HOST?.trim() || '127.0.0.1';
const authMode = process.env.COWORK_AUTH_MODE ?? 'demo';
if (authMode !== 'demo' && authMode !== 'invite') throw new Error('COWORK_AUTH_MODE 应为 demo 或 invite');
const origin = authMode === 'invite' ? inviteOrigin(process.env.COWORK_PUBLIC_ORIGIN) : undefined;
if (origin && host !== '127.0.0.1' && host !== '::1') throw new Error('邀请模式须监听回环地址，请使用 HTTPS 反向代理或 SSH 隧道');
if (origin?.protocol === 'https:' && dev) throw new Error('HTTPS 邀请模式请先执行 pnpm build，再执行 pnpm start');
const port = Number(process.env.PORT ?? '4317');
const concurrency = Number(process.env.COWORK_CONCURRENCY ?? '3');
const timeouts = {
  chatIdle: Number(process.env.COWORK_AGENT_TIMEOUT_MS ?? DEFAULT_AGENT_TIMEOUTS.chatIdle),
  stepIdle: Number(process.env.COWORK_STEP_IDLE_TIMEOUT_MS ?? DEFAULT_AGENT_TIMEOUTS.stepIdle),
};
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 应为 1–65535 的整数');
if (!isIP(host)) throw new Error('COWORK_HOST 应为 IPv4 或 IPv6 地址');
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('COWORK_CONCURRENCY 应为 1–8 的整数');
for (const [key, value] of [
  ['COWORK_AGENT_TIMEOUT_MS', timeouts.chatIdle], ['COWORK_STEP_IDLE_TIMEOUT_MS', timeouts.stepIdle],
] as const) {
  if (!Number.isInteger(value) || value < 1000 || value > 3600000) throw new Error(`${key} 应为 1000–3600000 的整数`);
}
if (!dev && !existsSync(resolve(root, 'index.html'))) throw new Error('请先运行 pnpm build，或使用 pnpm dev。');

const path = process.env.COWORK_DB ?? resolve('data/ai-cowork.sqlite');
const runtime = await createRuntime();
const store = new Store(path);
const project = new Project(store);
const accounts = origin ? new Accounts(project, origin) : undefined;
const worker = new Worker(new Workflow(project), runtime, concurrency, timeouts, createLangfuseExporter());
worker.setMaxListeners(0);
const api = createApi(worker, { allowIpAccess: host !== '127.0.0.1', accounts });
const runnerApi = createRunnerApi(worker, accounts ? {} : runnerTokens(process.env.COWORK_RUNNER_TOKENS), accounts);
const runnerPort = !accounts && process.env.COWORK_RUNNER_PORT ? Number(process.env.COWORK_RUNNER_PORT) : undefined;
const runnerCert = process.env.COWORK_RUNNER_TLS_CERT;
const runnerKey = process.env.COWORK_RUNNER_TLS_KEY;
if (runnerPort !== undefined && (!runnerCert || !runnerKey || !Number.isInteger(runnerPort) || runnerPort < 1 || runnerPort > 65535)) {
  throw new Error('远程执行器需要有效的 COWORK_RUNNER_PORT、COWORK_RUNNER_TLS_CERT 和 COWORK_RUNNER_TLS_KEY');
}
const remoteRunner = runnerPort && runnerCert && runnerKey
  ? createTlsServer({ cert: readFileSync(runnerCert), key: readFileSync(runnerKey) }, (req, res) => void runnerApi(req, res))
  : null;
const vite = dev ? await (await import('vite')).createServer({ server: { middlewareMode: true, hmr: false, ws: false } }) : null;
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
};
function staticFile(request: IncomingMessage, response: ServerResponse) {
  const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
  const file = pathname === '/' ? resolve(root, 'index.html') : resolve(root, `.${pathname}`);
  if (!['GET', 'HEAD'].includes(request.method ?? '') || !file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    'Content-Type': types[extname(file)] ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
  });
  if (request.method === 'HEAD') response.end();
  else createReadStream(file).pipe(response);
}

const server = createServer((request, response) => {
  if (accounts) {
    try { accounts.checkConnection(request); }
    catch { response.writeHead(403).end(); return; }
    response.setHeader('Referrer-Policy', 'no-referrer');
  }
  if (request.url?.startsWith('/runner/')) {
    const address = request.socket.remoteAddress?.replace(/^::ffff:/, '');
    if (address !== '127.0.0.1' && address !== '::1') response.writeHead(404).end();
    else void runnerApi(request, response);
  } else if (/^\/api(?:\/|\?|$)/.test(request.url ?? '')) void api(request, response);
  else if (vite) vite.middlewares(request, response);
  else staticFile(request, response);
});
server.on('error', (error) => {
  console.error(error.message);
  remoteRunner?.close();
  worker.close();
  void vite?.close();
  process.exitCode = 1;
});
server.listen(port, host, () => {
  worker.start();
  const localUrlHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host;
  console.log(`AI-Cowork ${origin?.origin ?? `http://${localUrlHost}:${port}`} · ${runtime.name} · ${authMode} · 监听 ${host}:${port}`);
  if (runtime.name === 'cli') console.log('当前使用本机 Claude CLI。安装 SDK 后可使用 COWORK_RUNTIME=sdk 启动。');
});
remoteRunner?.on('error', (error) => console.error(`执行器监听失败：${error.message}`));
remoteRunner?.listen(runnerPort, process.env.COWORK_RUNNER_HOST ?? '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    const draining = worker.close();
    remoteRunner?.closeAllConnections();
    remoteRunner?.close();
    server.closeAllConnections();
    server.close(() => {
      void Promise.all([draining, vite?.close()]).finally(() => {
        store.db.close();
        process.exit(0);
      });
    });
  });
}
