import { spawn } from 'node:child_process';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod/v4';
import type { AgentUsage, McpTool, MemoryInput } from '../shared/contracts.js';
import type { RuntimeObservation } from './agent-runs.js';
import { now, Problem } from './store.js';
import { mcpTools } from './tools.js';

export type ResourceReader = (id: string) => Promise<string>;
export type RunRequest = {
  system: string;
  prompt: string;
  model?: string;
  readResource?: ResourceReader;
  readMemory?: ResourceReader;
  saveTaskMemory?: (note: MemoryInput & { suggestedScope?: 'team' | 'agent' }) => Promise<string>;
  mcpTools?: McpTool[];
  onText?: (text: string) => void;
  onProgress?: () => void;
  onObservation?: (observation: RuntimeObservation) => void;
  demo?: () => string;
  workspace?: { cwd: string; writable: boolean; commands?: { names: string[]; run: (name: string) => Promise<string> } };
  signal?: AbortSignal;
};
export interface Runtime {
  name: 'sdk' | 'cli' | 'demo';
  run(request: RunRequest): Promise<string>;
}
type ClaudeEvent = {
  type: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  errors?: string[];
  error?: string;
  error_status?: number | null;
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  ttft_ms?: number;
  api_error_status?: number | null;
  model?: string;
  message?: ClaudeMessage;
  usage?: ClaudeUsage;
  num_turns?: number;
  total_cost_usd?: number;
  duration_api_ms?: number;
  event?: { type: string; message?: ClaudeMessage; index?: number; content_block?: ClaudeBlock; usage?: ClaudeUsage;
    delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string } };
};
type ClaudeBlock = { type: string; text?: string; input?: unknown; id?: string; name?: string; [key: string]: unknown };
type ClaudeMessage = { id?: string; model?: string; usage?: ClaudeUsage; content?: ClaudeBlock[] | string; stop_reason?: string | null };
type ClaudeUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
type ClaudeSdk = {
  query(args: { prompt: string; options: Record<string, unknown> }): AsyncIterable<ClaudeEvent>;
  createSdkMcpServer(args: { name: string; version: string; tools: unknown[] }): unknown;
  tool<T extends z.ZodRawShape>(name: string, desc: string, schema: T,
    handler: (args: z.infer<z.ZodObject<T>>) => Promise<unknown>): unknown;
};

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
const MAX_OUTPUT_CHARS = 150_000;
const DEFAULT_ANTHROPIC_BUDGET_USD = 0.25;

function childEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => (
    /^(ANTHROPIC_|SSL_CERT_|LC_)/.test(key)
    || /^(HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)
    || /^(API_TIMEOUT_MS|CLAUDE_CODE_MAX_RETRIES|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|DISABLE_TELEMETRY|NODE_USE_ENV_PROXY|NODE_EXTRA_CA_CERTS|PATH|HOME|USER|LANG|TMPDIR|TERM)$/.test(key)
  )));
  env.API_TIMEOUT_MS ??= '30000';
  env.CLAUDE_CODE_MAX_RETRIES ??= '1';
  return env;
}

function usageOf(usage: ClaudeUsage | undefined): AgentUsage {
  return {
    inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens,
    cacheReadTokens: usage?.cache_read_input_tokens, cacheWriteTokens: usage?.cache_creation_input_tokens,
  };
}

function observe(request: RunRequest) {
  let draft = '';
  const announced = new Set<string>();
  const completed = new Set<string>();
  const toolNames = new Map<string, string>();
  const receivedToolResults = new Set<string>();
  const messages: Array<{ role: 'user' | 'assistant'; content: ClaudeBlock[] | string }> = [{ role: 'user', content: request.prompt }];
  let turn: { id: string; model?: string; startedAt: string; usage: ClaudeUsage; blocks: Map<number, ClaudeBlock>;
    arguments: Map<number, string>; stopReason?: string | null; streamed: boolean; ttftMs?: number } | undefined;
  function finishTurn(outcome = 'complete') {
    if (!turn) return;
    const finished = turn;
    turn = undefined;
    completed.add(finished.id);
    const blocks = [...finished.blocks.entries()].sort(([a], [b]) => a - b).map(([index, block]) => {
      const args = finished.arguments.get(index);
      if (!args) return block;
      try { return { ...block, input: JSON.parse(args) as unknown }; }
      catch { return { ...block, partialInput: args }; }
    });
    request.onObservation?.({ kind: 'model_generation', detail: { model: finished.model, usage: usageOf(finished.usage), result: outcome,
      stopReason: finished.stopReason ?? undefined },
      trace: { startedAt: finished.startedAt, input: { system: request.system, messages: messages.slice() }, output: blocks,
        metadata: { messageId: finished.id, turn: completed.size, stopReason: finished.stopReason, timeToFirstTokenMs: finished.ttftMs,
          timingSource: finished.ttftMs != null ? 'sdk_ttft' : finished.streamed ? 'observed_stream' : 'observed_message',
          inputSource: 'sdk_observed_context' } } });
    if (blocks.length) messages.push({ role: 'assistant', content: blocks });
  }
  const rememberTool = (block: ClaudeBlock) => {
    if (block.type === 'tool_use' && block.id && block.name) toolNames.set(block.id, block.name.replace(/^mcp__project__/, ''));
  };
  function beginTurn(message: ClaudeMessage, streamed: boolean, ttftMs?: number) {
    if (!message.id || completed.has(message.id)) return;
    if (turn?.id === message.id) return turn;
    finishTurn();
    const offset = typeof ttftMs === 'number' && Number.isFinite(ttftMs) && ttftMs >= 0 && ttftMs <= 3_600_000 ? ttftMs : undefined;
    turn = { id: message.id, model: message.model, startedAt: new Date(Date.now() - (offset ?? 0)).toISOString(),
      usage: message.usage ?? {}, blocks: new Map(), arguments: new Map(), streamed, ttftMs: offset };
    return turn;
  }
  const onEvent = (event: ClaudeEvent) => {
    if (event.type === 'system' && event.subtype === 'init') {
      request.onObservation?.({ kind: 'runtime_ready', detail: { model: event.model } });
    }
    if (event.type === 'system' && event.subtype === 'api_retry') {
      const response = event.error_status == null ? '未收到 HTTP 响应' : `HTTP ${event.error_status}`;
      const retry = event.attempt != null && event.max_retries != null ? `重试 ${event.attempt}/${event.max_retries} · ` : '';
      request.onObservation?.({ kind: 'api_retry', detail: { result: retry + response },
        trace: { metadata: { httpStatus: event.error_status, errorCode: event.error, attempt: event.attempt,
          maxRetries: event.max_retries, retryDelayMs: event.retry_delay_ms } } });
    }
    if (event.type === 'assistant' && event.error) {
      finishTurn('failed');
      request.onObservation?.({ kind: 'model_error', detail: { result: failureMessage(event.error) },
        trace: { metadata: { errorCode: event.error, httpStatus: event.api_error_status } } });
      return;
    }
    if (event.type === 'assistant' && event.message?.id) {
      const message = event.message;
      const id = event.message.id;
      if (!announced.has(id)) {
        announced.add(id);
        request.onObservation?.({ kind: 'model_turn', detail: { model: message.model, usage: usageOf(message.usage) } });
      }
      const observed = beginTurn(message, false);
      if (observed && !observed.streamed && Array.isArray(message.content)) for (const block of message.content) {
        rememberTool(block);
        if (block.type === 'text' || block.type === 'tool_use') observed.blocks.set(observed.blocks.size, block);
      }
      if (observed && !observed.streamed && message.stop_reason) finishTurn();
    }
    if (event.type === 'user' && Array.isArray(event.message?.content)) {
      const results = event.message.content.filter(({ type }) => type === 'tool_result');
      if (results.length) messages.push({ role: 'user', content: results });
      for (const result of results) {
        const id = typeof result.tool_use_id === 'string' ? result.tool_use_id : undefined;
        if (!id || receivedToolResults.has(id)) continue;
        receivedToolResults.add(id);
        const tool = toolNames.get(id);
        const failed = result.is_error === true;
        const content = result.content;
        const message = typeof content === 'string' ? content
          : Array.isArray(content) ? content.find((block) => block?.type === 'text')?.text : undefined;
        const toolError = failed && typeof message === 'string' ? message.replace(/\s+/g, ' ').trim().slice(0, 200) || undefined : undefined;
        request.onObservation?.({ kind: 'tool_result_received', detail: { tool, toolError, result: failed ? 'error' : 'success' },
          trace: { output: result, metadata: { toolUseId: id } } });
      }
    }
    if (event.type === 'result') {
      finishTurn(event.is_error || event.subtype !== 'success' ? 'failed' : 'complete');
      request.onObservation?.({ kind: 'result', detail: {
        result: event.subtype,
        usage: { ...usageOf(event.usage), turns: event.num_turns, costUsd: event.total_cost_usd, durationApiMs: event.duration_api_ms },
      }, trace: { output: event.result, metadata: { errors: event.errors, httpStatus: event.api_error_status } } });
    }
    if (event.type === 'stream_event' && event.event) {
      const frame = event.event;
      if (frame.type === 'message_start' && frame.message) beginTurn(frame.message, true, event.ttft_ms);
      if (turn) {
        if (frame.type === 'content_block_start' && frame.index != null && frame.content_block) {
          rememberTool(frame.content_block);
          if (frame.content_block.type === 'text' || frame.content_block.type === 'tool_use') turn.blocks.set(frame.index, { ...frame.content_block });
        }
        if (frame.type === 'content_block_delta' && frame.index != null) {
          const block = turn.blocks.get(frame.index);
          if (block && frame.delta?.type === 'text_delta') block.text = (block.text ?? '') + (frame.delta.text ?? '');
          if (block && frame.delta?.type === 'input_json_delta') turn.arguments.set(frame.index,
            (turn.arguments.get(frame.index) ?? '') + (frame.delta.partial_json ?? ''));
        }
        if (frame.type === 'message_delta') {
          turn.usage = { ...turn.usage, ...frame.usage };
          turn.stopReason = frame.delta?.stop_reason;
        }
        if (frame.type === 'message_stop') finishTurn();
      }
    }
    const delta = event.type === 'stream_event' && event.event?.delta;
    if (delta && ((delta.type === 'thinking_delta' && delta.thinking)
      || (delta.type === 'input_json_delta' && delta.partial_json))) request.onProgress?.();
    if (delta && delta.type === 'text_delta' && delta.text) {
      if (!draft) request.onObservation?.({ kind: 'first_text' });
      draft += delta.text;
      if (draft.length > MAX_OUTPUT_CHARS) throw new Error('Agent 输出超过长度限制。');
      request.onText?.(draft);
    }
  };
  return Object.assign(onEvent, { finishTurn });
}

function failureMessage(detail: string) {
  if (/proxy connect|proxy error|proxy authentication|tunneling socket|proxy tunnel|\b407\b/i.test(detail)) {
    return '代理未能连接模型服务，请检查代理配置和网关连通性。';
  }
  if (/unauthoriz|authentication|invalid api key|not logged in|please run.*login|\b401\b/i.test(detail)) {
    return '模型服务认证失败，请核对当前网关的 API Key 和认证方式。';
  }
  if (/forbidden|oauth_org_not_allowed|account_on_hold|verification_required|\b403\b/i.test(detail)) {
    return '模型服务拒绝访问，请检查账号权限和网关地址。';
  }
  if (/overloaded|rate[_ ]limit|quota|billing|\b(?:429|529)\b/i.test(detail)) {
    return '模型服务暂时无法处理请求，请检查额度或稍后重试。';
  }
  if (/enotfound|connection|network|timeout|timed.out|unable to connect|fetch failed|econn/i.test(detail)) {
    return '连接模型服务失败或响应超时，请检查网络和网关。';
  }
  if (/model_not_found|model not found|\b404\b/i.test(detail)) return '模型或网关地址不可用，请核对模型名称和地址。';
  if (/max_budget/.test(detail)) return '本次 Agent 已达到 SDK 费用估算上限。';
  if (/max_turns/.test(detail)) return '本次 Agent 已达到模型调用轮次上限。';
  return '模型服务未返回可用结果，请检查模型配置。';
}

function resultText(event: ClaudeEvent | undefined, limits: { budgetUsd?: number; turns: number }, diagnostics = '') {
  if (event?.subtype === 'success' && !event.is_error && event.result?.trim()) {
    if (event.result.length > MAX_OUTPUT_CHARS) throw new Error('Agent 输出超过长度限制。');
    return event.result.trim();
  }
  if (event?.subtype === 'error_max_budget_usd' && limits.budgetUsd != null) {
    const estimate = event.total_cost_usd == null ? '' : `，本次 SDK 估算 $${event.total_cost_usd.toFixed(4)}`;
    throw new Error(`本次 Agent 已达到 SDK 费用估算上限 $${limits.budgetUsd}${estimate}。`);
  }
  if (event?.subtype === 'error_max_turns') throw new Error(`本次 Agent 已达到模型调用轮次上限（${limits.turns} 轮）。`);
  throw new Error(failureMessage([event?.subtype, event?.result, ...(event?.errors ?? []), diagnostics].join(' ')));
}

async function withScratch<T>(run: (cwd: string) => Promise<T>) {
  const cwd = await mkdtemp(join(tmpdir(), 'cowork-agent-'));
  try {
    return await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function workspaceToolAllowed(cwd: string, name: string, input: unknown) {
  if (!input || typeof input !== 'object') return false;
  const args = input as Record<string, unknown>;
  const glob = name === 'Glob' ? args.pattern : args.glob;
  if (typeof glob === 'string' && (isAbsolute(glob) || glob.split(/[\\/]/).some((part) => part === '..' || part === '.git'))) return false;
  const path = ['Read', 'Write', 'Edit'].includes(name) ? args.file_path : args.path ?? cwd;
  if (typeof path !== 'string' || path.includes('\0')) return false;
  const inside = (location: string) => {
    const relativePath = relative(cwd, location);
    const parts = relativePath.split(sep);
    return parts[0] !== '..' && !isAbsolute(relativePath) && !parts.some((part) => part.toLowerCase() === '.git');
  };
  let candidate = resolve(cwd, path);
  if (!inside(candidate)) return false;
  while (true) {
    try {
      await lstat(candidate);
      return inside(await realpath(candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || candidate === cwd) return false;
      try { await lstat(candidate); return false; } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      candidate = dirname(candidate);
    }
  }
}

export async function runSdk(sdk: ClaudeSdk, request: RunRequest, budgetUsd?: number) {
  const execute = async (cwd: string) => {
    const controller = new AbortController();
    const onEvent = observe(request);
    const cancel = () => { onEvent.finishTurn('interrupted'); controller.abort(); };
    const reader = request.readResource;
    const local: Record<string, unknown> = {};
    if (reader) {
      local.read_material =
        sdk.tool('read_material', 'Read a room or team resource using an exact authorized ID from the supplied context. Use the resource description when a binary file cannot be read as text.', { resourceId: z.string().max(100) },
          async (args) => {
            const startedAt = now();
            request.onObservation?.({ kind: 'tool_started', detail: { tool: 'read_material' } });
            try {
              const text = await reader(args.resourceId);
              const output = { content: [{ type: 'text', text }] };
              request.onObservation?.({ kind: 'tool_complete', detail: { tool: 'read_material' }, trace: { startedAt, input: args, output } });
              return output;
            } catch (error) {
              const toolError = error instanceof Problem && error.statusCode === 403 ? '资料 ID 未授权给当前执行。请使用上下文中明确提供的资料 ID。'
                : error instanceof Problem && error.statusCode === 404 ? '已授权的资料或指定版本不存在。' : '资料读取失败。';
              const output = { isError: true, content: [{ type: 'text', text: toolError }] };
              request.onObservation?.({ kind: 'tool_failed', detail: { tool: 'read_material', toolError },
                trace: { startedAt, input: args, output, metadata: { statusCode: error instanceof Problem ? error.statusCode : undefined } } });
              return output;
            }
          });
    }
    const readMemory = request.readMemory;
    if (readMemory) local.read_memory = sdk.tool('read_memory', 'Read an existing memory using an ID in the current memory excerpts.',
      { memoryId: z.string().max(100) }, async ({ memoryId }) => {
        try {
          return { content: [{ type: 'text', text: await readMemory(memoryId) }] };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error instanceof Problem ? error.message : '记忆读取失败' }] };
        }
      });
    const saveTaskMemory = request.saveTaskMemory;
    if (saveTaskMemory) local.save_task_memory = sdk.tool('save_task_memory',
      'Save a concise decision or handoff note for the current task. Optionally suggest it for human approval as team or agent memory.',
      { title: z.string().trim().min(1).max(100), content: z.string().trim().min(1).max(2000), suggestedScope: z.enum(['team', 'agent']).optional() },
      async (args) => {
        try {
          return { content: [{ type: 'text', text: await saveTaskMemory(args) }] };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error instanceof Problem ? error.message : '记忆保存失败' }] };
        }
      });
    const commands = request.workspace?.commands;
    if (commands) local.run_local_command = sdk.tool('run_local_command',
      'Run a preconfigured local command. Available commands: ' + commands.names.join(', '),
      { name: z.enum(commands.names) }, async ({ name }) => {
        try {
          return { content: [{ type: 'text', text: await commands.run(name) }] };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '本地命令失败' }] };
        }
      });
    const server = Object.keys(local).length ? sdk.createSdkMcpServer({
      name: 'project', version: '1.0.0', tools: Object.values(local),
    }) : undefined;
    const { servers, allowed } = mcpTools(request.mcpTools ?? []);
    Object.keys(local).forEach((name) => allowed.add('mcp__project__' + name));
    const builtins = request.workspace ? ['Read', 'Glob', 'Grep', ...(request.workspace.writable ? ['Edit', 'Write'] : [])] : [];
    builtins.forEach((name) => allowed.add(name));
    const limits = { budgetUsd, turns: request.workspace ? 40 : allowed.size ? 5 : 2 };
    if (request.signal?.aborted) throw request.signal.reason;
    request.signal?.addEventListener('abort', cancel, { once: true });
    let result: ClaudeEvent | undefined;
    let stderr = '';
    try {
      const stream = sdk.query({
        prompt: request.prompt,
        options: {
          cwd,
          env: childEnv(),
          stderr: (chunk: string) => { stderr = (stderr + chunk).slice(-8000); },
          model: request.model || process.env.COWORK_MODEL || undefined,
          pathToClaudeCodeExecutable: process.env.COWORK_CLAUDE_PATH || undefined,
          systemPrompt: request.system,
          maxTurns: limits.turns,
          ...(budgetUsd == null ? {} : { maxBudgetUsd: budgetUsd }),
          abortController: controller,
          permissionMode: 'dontAsk',
          settingSources: [],
          persistSession: false,
          tools: builtins,
          skills: [],
          mcpServers: { ...servers, ...(server ? { project: server } : {}) },
          strictMcpConfig: true,
          allowedTools: [...allowed],
          hooks: { PreToolUse: [{ hooks: [async (input: { tool_name: string; tool_input?: unknown }) =>
            allowed.has(input.tool_name) && (!builtins.includes(input.tool_name) || await workspaceToolAllowed(cwd, input.tool_name, input.tool_input)) ? {} : {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '当前执行未授权使用此工具',
              },
            }] }] },
          includePartialMessages: true,
        },
      });
      for await (const event of stream) {
        onEvent(event);
        if (event.type === 'result') result = event;
      }
    } catch (error) {
      if (request.signal?.aborted) throw request.signal.reason;
      return resultText(result, limits, [error instanceof Error ? error.message : '', stderr].join('\n'));
    } finally {
      onEvent.finishTurn(request.signal?.aborted ? 'interrupted' : 'incomplete');
      request.signal?.removeEventListener('abort', cancel);
    }
    return resultText(result, limits, stderr);
  };
  return request.workspace ? execute(await realpath(request.workspace.cwd)) : withScratch(execute);
}

async function runCli(request: RunRequest, budgetUsd?: number) {
  return withScratch(async (cwd) => {
    const model = request.model || process.env.COWORK_MODEL;
    const limits = { budgetUsd, turns: 2 };
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--system-prompt', request.system,
      '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
      '--permission-mode', 'dontAsk', '--max-turns', String(limits.turns),
    ];
    if (budgetUsd != null) args.push('--max-budget-usd', String(budgetUsd));
    if (model) args.push(`--model=${model}`);
    if (request.signal?.aborted) throw request.signal.reason;
    const child = spawn(process.env.COWORK_CLAUDE_PATH || 'claude', args, { cwd, env: childEnv(), stdio: 'pipe' });
    const onEvent = observe(request);
    const cancel = () => { onEvent.finishTurn('interrupted'); child.kill('SIGKILL'); };
    request.signal?.addEventListener('abort', cancel, { once: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    child.stdin.on('error', () => {});
    const completion = new Promise<{ code: number | null; error: Error | null }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, error }));
      child.once('close', (code) => resolve({ code, error: null }));
    });
    child.stdin.end(request.prompt);
    const lines = createInterface({ input: child.stdout });
    let result: ClaudeEvent | undefined;
    try {
      for await (const line of lines) {
        let event: ClaudeEvent;
        try { event = JSON.parse(line) as ClaudeEvent; } catch { continue; }
        onEvent(event);
        if (event.type === 'result') result = event;
      }
      const { error } = await completion;
      if (request.signal?.aborted) throw request.signal.reason;
      if (error) throw new Error('无法启动 Claude CLI，请检查本机是否已安装 claude。');
      return resultText(result, limits, stderr);
    } finally {
      onEvent.finishTurn(request.signal?.aborted ? 'interrupted' : 'incomplete');
      request.signal?.removeEventListener('abort', cancel);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
}

export async function createRuntime(): Promise<Runtime> {
  const mode = process.env.COWORK_RUNTIME ?? 'auto';
  if (mode === 'demo') {
    return {
      name: 'demo',
      async run(request) {
        if (!request.demo) throw new Error('未提供演示响应。');
        const result = request.demo();
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (request.signal?.aborted) throw request.signal.reason;
        request.onText?.(result);
        return result;
      },
    };
  }
  if (!['auto', 'sdk', 'cli'].includes(mode)) throw new Error('COWORK_RUNTIME 必须是 auto、sdk、cli 或 demo。');
  const baseUrl = process.env.ANTHROPIC_BASE_URL?.trim();
  const configuredBudget = process.env.COWORK_AGENT_BUDGET_USD?.trim();
  const budget = configuredBudget ? Number(configuredBudget)
    : !baseUrl || /^https:\/\/api\.anthropic\.com\/?$/i.test(baseUrl) ? DEFAULT_ANTHROPIC_BUDGET_USD : 0;
  if (!Number.isFinite(budget) || budget < 0) throw new Error('COWORK_AGENT_BUDGET_USD 必须是非负数。');
  const budgetUsd = budget || undefined;
  if (mode !== 'cli') {
    try {
      const sdk = await import(SDK_PACKAGE) as ClaudeSdk;
      return { name: 'sdk', run: (request) => runSdk(sdk, request, budgetUsd) };
    } catch (error) {
      const missingPackage = error instanceof Error
        && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND'
        && error.message.includes(`'${SDK_PACKAGE}'`);
      if (!missingPackage) throw error;
      if (mode === 'sdk') throw new Error('Claude Agent SDK 未安装，请先运行 pnpm install。');
    }
  }
  return { name: 'cli', run: (request) => runCli(request, budgetUsd) };
}
