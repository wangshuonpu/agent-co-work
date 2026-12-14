import { accessSync, constants } from 'node:fs';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { inviteOrigin } from '../server/accounts.js';

const env = process.env;
const origin = inviteOrigin(env.COWORK_PUBLIC_ORIGIN);
if (env.COWORK_AUTH_MODE !== 'invite' || env.COWORK_HOST !== '127.0.0.1' || env.PORT !== '4317') {
  throw new Error('ECS 服务仅支持 invite 和 127.0.0.1:4317');
}
if (env.COWORK_DB !== '/var/lib/ai-cowork/ai-cowork.sqlite') throw new Error('请使用部署模板指定的持久化数据库路径');
if (env.COWORK_RUNTIME !== 'sdk' && env.COWORK_RUNTIME !== 'demo') throw new Error('请指定 sdk 或 demo 运行模式');

function health() {
  return new Promise((resolve, reject) => {
    const request = get({
      hostname: '127.0.0.1', port: 4317, path: '/api/health', agent: false,
      headers: { Host: origin.host, 'X-Forwarded-Proto': origin.protocol.slice(0, -1), 'X-Real-IP': '127.0.0.1' },
      signal: AbortSignal.timeout(1500),
    }, (response) => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const state = JSON.parse(data);
          if (response.statusCode !== 200 || !state.ok || state.authMode !== 'invite' || state.runtime !== env.COWORK_RUNTIME) {
            throw new Error('健康检查结果与部署配置不一致');
          }
          resolve();
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
  });
}

if (process.argv[2] === 'health') {
  for (let attempt = 1; ; attempt++) {
    try { await health(); break; }
    catch (error) {
      if (attempt >= 20) throw error;
      await delay(500);
    }
  }
  console.log('AI-Cowork 本机健康检查通过');
} else {
  for (const file of ['dist/index.html', 'server/index.js', 'server/skills/task-planning/SKILL.md',
    'server/skills/artifact-revision/SKILL.md']) accessSync(file, constants.R_OK);
  if (env.COWORK_RUNTIME === 'sdk') {
    const keys = [env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN].filter((value) => value?.trim());
    if (keys.length !== 1) throw new Error('请为云端 SDK 配置一种模型凭据。仅试运行可选 COWORK_RUNTIME=demo');
    await import('@anthropic-ai/claude-agent-sdk');
    const sdk = createRequire(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
    const executable = env.COWORK_CLAUDE_PATH || sdk.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
    accessSync(executable, constants.X_OK);
  }
  console.log('AI-Cowork 部署配置检查通过');
}
