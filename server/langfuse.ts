import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentRun, AgentRunEvent, AgentUsage } from '../shared/contracts.js';
import type { RuntimeObservation } from './agent-runs.js';

type EventTrace = RuntimeObservation['trace'];
export type RunTraceData = {
  input?: { system: string; prompt: string };
  output?: string;
  observations: Map<number, NonNullable<EventTrace>>;
};

export interface TraceExporter {
  (roomId: string, run: AgentRun, events: AgentRunEvent[], startSent?: boolean, sentEventIds?: ReadonlySet<number>, trace?: RunTraceData): Promise<string | null>;
  captureContent?: boolean;
  observation?(roomId: string, run: AgentRun, event: AgentRunEvent, trace?: EventTrace): Promise<void>;
}

function timeNs(date: string) {
  return String(BigInt(Date.parse(date)) * 1_000_000n);
}

function attribute(key: string, value: string | number) {
  return { key, value: typeof value === 'number' ? { doubleValue: value } : { stringValue: value } };
}

function spanId(runId: string, key: string) {
  return createHash('sha256').update(runId + key).digest('hex').slice(0, 16);
}

type Attribute = ReturnType<typeof attribute>;
type Span = {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  status: { code: number; message: string };
  attributes: Attribute[];
  events: { timeUnixNano: string; name: string; attributes: Attribute[] }[];
};

function traceAttributes(roomId: string, run: AgentRun) {
  const attributes = [
    attribute('langfuse.trace.session_id', roomId),
    attribute('langfuse.trace.metadata.job_id', run.jobId),
    attribute('langfuse.trace.metadata.agent_id', run.agentId),
    attribute('langfuse.trace.metadata.agent_name', run.agentName),
    attribute('langfuse.trace.metadata.run_kind', run.kind),
    attribute('langfuse.trace.metadata.runtime', run.runtime ?? 'unknown'),
    attribute('langfuse.trace.metadata.attempt', run.attempt),
  ];
  if (run.stepTitle) attributes.push(attribute('langfuse.trace.metadata.step_title', run.stepTitle));
  return attributes;
}

function addContent(attributes: Attribute[], captureContent: boolean, input?: unknown, output?: unknown) {
  if (!captureContent) return;
  if (input !== undefined) attributes.push(attribute('langfuse.observation.input', JSON.stringify(input)));
  if (output !== undefined) attributes.push(attribute('langfuse.observation.output', JSON.stringify(output)));
}

function addUsage(attributes: Attribute[], usage?: AgentUsage) {
  if (!usage) return;
  const tokenUsage = { input: usage.inputTokens, output: usage.outputTokens,
    cache_read_input_tokens: usage.cacheReadTokens, cache_creation_input_tokens: usage.cacheWriteTokens };
  if (Object.values(tokenUsage).some((value) => value !== undefined)) {
    attributes.push(attribute('langfuse.observation.usage_details', JSON.stringify(tokenUsage)));
  }
}

function observationSpan(roomId: string, run: AgentRun, event: AgentRunEvent, parentSpanId: string,
  captureContent: boolean, trace?: EventTrace): Span {
  const generation = event.kind === 'model_generation';
  const tool = event.kind === 'tool_failed' || event.kind === 'tool_complete';
  const failed = event.kind === 'tool_failed' || event.kind === 'model_error'
    || (event.kind === 'tool_result_received' && event.detail.result === 'error') || (generation && event.detail.result !== 'complete');
  const attributes = [
    ...traceAttributes(roomId, run),
    attribute('langfuse.observation.type', generation ? 'generation' : tool ? 'tool' : 'event'),
  ];
  if (event.kind === 'api_retry' || event.detail.stopReason === 'max_tokens') attributes.push(attribute('langfuse.observation.level', 'WARNING'));
  if (generation && event.detail.model) attributes.push(attribute('gen_ai.request.model', event.detail.model));
  if (generation) addUsage(attributes, event.detail.usage);
  for (const [key, value] of Object.entries(trace?.metadata ?? {})) {
    if (value !== undefined) attributes.push(attribute('langfuse.observation.metadata.' + key, typeof value === 'string' || typeof value === 'number' ? value : JSON.stringify(value)));
  }
  addContent(attributes, captureContent, trace?.input, trace?.output);
  return {
    traceId: run.id, spanId: spanId(run.id, `observation:${event.id}`), parentSpanId,
    name: generation ? `模型调用 #${trace?.metadata?.turn ?? event.id} · ${event.detail.model ?? run.model ?? 'Claude'}`
      : event.kind === 'tool_result_received' ? `SDK 工具结果 · ${event.detail.tool ?? '未知工具'}` : event.detail.tool ?? event.kind,
    startTimeUnixNano: timeNs(trace?.startedAt ?? event.createdAt),
    endTimeUnixNano: timeNs(event.createdAt),
    status: { code: failed ? 2 : 1, message: event.detail.toolError ?? event.detail.stopReason ?? event.detail.result ?? event.kind },
    attributes, events: [],
  };
}

export function createLangfuseExporter(env: NodeJS.ProcessEnv = process.env, send: typeof fetch = fetch): TraceExporter | undefined {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_PROJECT_ID } = env;
  if (!LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY) return;
  const host = new URL(LANGFUSE_BASE_URL || 'https://cloud.langfuse.com');
  if (!['https:', 'http:'].includes(host.protocol) || host.username || host.password || host.search || host.hash) {
    throw new Error('LANGFUSE_BASE_URL 必须是 HTTP(S) 实例地址。');
  }
  const timeoutMs = Number(env.LANGFUSE_TIMEOUT_MS ?? 10000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
    throw new Error('LANGFUSE_TIMEOUT_MS 应为 1000–60000 的整数');
  }
  const captureContent = env.LANGFUSE_CAPTURE_CONTENT?.trim().toLowerCase() !== 'false';
  const base = host.href.replace(/\/+$/, '');
  const endpoint = `${base}/api/public/otel/v1/traces`;
  const authorization = 'Basic ' + Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64');

  async function sendSpans(spans: Span[]) {
    const body = JSON.stringify({ resourceSpans: [{
      resource: { attributes: [attribute('service.name', 'ai-cowork')] },
      scopeSpans: [{ scope: { name: 'ai-cowork.agent' }, spans }],
    }] });
    let failure = 'Langfuse 上报失败。';
    for (let attempt = 0; attempt < 3; attempt++) {
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response | undefined;
      try {
        response = await send(endpoint, { method: 'POST', redirect: 'error', headers: {
          Authorization: authorization, 'Content-Type': 'application/json', 'x-langfuse-ingestion-version': '4',
        }, body, signal });
      } catch {
        failure = signal.aborted ? `Langfuse 上报超时（${timeoutMs} ms）。` : 'Langfuse 连接失败。';
      }
      if (response?.ok) {
        const ack = await response.json().catch(() => undefined) as { partialSuccess?: { rejectedSpans?: string | number } } | undefined;
        if (ack !== undefined || response.status === 204) {
          const rejected = Number(ack?.partialSuccess?.rejectedSpans ?? 0);
          if (rejected > 0) throw new Error(`Langfuse 拒收了 ${rejected} 条观测记录。`);
          return;
        }
        failure = signal.aborted ? `等待 Langfuse 确认超时（${timeoutMs} ms）。` : 'Langfuse 返回了无效的上报确认。';
      } else if (response) {
        failure = `Langfuse 上报返回 HTTP ${response.status}。`;
        await response.body?.cancel().catch(() => {});
        if (response.status !== 408 && response.status !== 429 && response.status < 500) throw new Error(failure);
      }
      if (attempt < 2) await delay(250 * 2 ** attempt);
    }
    throw new Error(failure);
  }

  const exporter: TraceExporter = async (roomId, run, events, startSent, sentEventIds, trace) => {
    const start = timeNs(run.startedAt);
    const rootId = spanId(run.id, 'start');
    const summaryId = spanId(run.id, 'run');
    const title = `${run.agentName} · ${run.stepTitle || '群聊回复'}`;
    const baseAttributes = [...traceAttributes(roomId, run), attribute('langfuse.trace.metadata.status', run.status)];
    const running = run.status === 'running';
    const attributes = [...baseAttributes, attribute('langfuse.observation.type', running ? 'span' : 'agent')];
    addContent(attributes, captureContent, trace?.input, running ? undefined : trace?.output);
    const result = events.findLast((event) => event.kind === 'result');
    if (result?.detail.usage) {
      attributes.push(attribute('langfuse.observation.metadata.sdk_usage', JSON.stringify(result.detail.usage)));
    }
    if (result?.detail.result) attributes.push(attribute('langfuse.observation.metadata.sdk_result', result.detail.result));
    const resultMetadata = result && trace?.observations.get(result.id)?.metadata;
    if (resultMetadata) attributes.push(attribute('langfuse.observation.metadata.sdk_result_details', JSON.stringify(resultMetadata)));

    const summary: Span = {
      traceId: run.id, spanId: running ? rootId : summaryId, name: running || !startSent ? title : '执行结果',
      ...(!running && startSent ? { parentSpanId: rootId } : {}),
      startTimeUnixNano: start, endTimeUnixNano: timeNs(run.finishedAt ?? run.startedAt),
      status: { code: running || run.status === 'complete' ? 1 : 2, message: run.error ?? run.status },
      attributes,
      events: running ? [] : events.map((event) => ({
        timeUnixNano: timeNs(event.createdAt), name: event.kind,
        attributes: Object.entries(event.detail).map(([key, value]) => attribute('cowork.' + key,
          typeof value === 'string' ? value : JSON.stringify(value))),
      })),
    };
    const spans = [summary];
    const parentId = startSent ? rootId : summaryId;
    if (!running) for (const event of events) {
      if (!sentEventIds?.has(event.id) && ['model_generation', 'tool_complete', 'tool_failed', 'tool_result_received', 'api_retry', 'model_error'].includes(event.kind)) {
        spans.push(observationSpan(roomId, run, event, parentId, captureContent, trace?.observations.get(event.id)));
      }
    }
    await sendSpans(spans);
    return LANGFUSE_PROJECT_ID ? `${base}/project/${encodeURIComponent(LANGFUSE_PROJECT_ID)}/traces/${run.id}` : null;
  };
  exporter.captureContent = captureContent;
  exporter.observation = (roomId, run, event, trace) =>
    sendSpans([observationSpan(roomId, run, event, spanId(run.id, 'start'), captureContent, trace)]);
  return exporter;
}
