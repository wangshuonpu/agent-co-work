import { useMemo, useState, type ReactNode } from 'react';
import {
  AlertTriangle, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleDot, Copy, Cpu, Sparkles, Wrench,
} from 'lucide-react';
import type { AgentRun, AgentRunDetail, AgentRunDetailResponse, AgentRunEvent, AgentRunEventKind, AgentUsage } from '../shared/contracts.js';
import './trace-viewer.css';

const eventTitles: Record<AgentRunEventKind, string> = {
  started: '开始执行', request: '调用 Agent 运行时', demo_response: '生成演示回复', runtime_ready: '运行时就绪',
  first_text: '收到首段回复', api_retry: '模型请求重试', model_error: '模型返回错误', model_turn: '收到模型消息',
  model_generation: '模型生成', tool_started: '开始调用工具', tool_complete: '工具调用', tool_failed: '工具调用失败',
  tool_result_received: 'SDK 工具结果', result: '收到运行结果', complete: '执行完成', failed: '执行失败',
  timeout: '执行超时', interrupted: '执行中断', cancelled: '人工取消执行',
};

type SpanKind = 'agent' | 'generation' | 'tool' | 'warning' | 'event';

type TraceSpan = {
  id: string;
  depth: number;
  kind: SpanKind;
  name: string;
  subtitle?: string;
  status: 'ok' | 'error' | 'warning' | 'running';
  startMs: number;
  endMs: number;
  durationMs: number;
  eventKind?: AgentRunEventKind;
  model?: string;
  tool?: string;
  stopReason?: string;
  usage?: AgentUsage;
  error?: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  raw: unknown;
};

export function formatMs(ms: number) {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)} ms`;
  if (safe < 10_000) return `${(safe / 1000).toFixed(2)} s`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)} s`;
  const min = Math.floor(safe / 60_000);
  const sec = ((safe % 60_000) / 1000).toFixed(0);
  return `${min}m ${sec}s`;
}

function tryParseJson(value: unknown): { parsed: unknown; isJsonString: boolean } {
  if (typeof value !== 'string') return { parsed: value, isJsonString: false };
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return { parsed: JSON.parse(trimmed), isJsonString: true };
    } catch {
      return { parsed: value, isJsonString: false };
    }
  }
  return { parsed: value, isJsonString: false };
}

function summarizeUsage(run: AgentRun, events: AgentRunEvent[]): AgentUsage | undefined {
  const resultUsage = events.findLast((event) => event.kind === 'result')?.detail.usage;
  if (resultUsage) return resultUsage;
  const generations = events.filter((event) => event.kind === 'model_generation' && event.detail.usage);
  if (!generations.length) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  for (const event of generations) {
    inputTokens += event.detail.usage?.inputTokens ?? 0;
    outputTokens += event.detail.usage?.outputTokens ?? 0;
    cacheReadTokens += event.detail.usage?.cacheReadTokens ?? 0;
    cacheWriteTokens += event.detail.usage?.cacheWriteTokens ?? 0;
  }
  return {
    inputTokens: inputTokens || undefined,
    outputTokens: outputTokens || undefined,
    cacheReadTokens: cacheReadTokens || undefined,
    cacheWriteTokens: cacheWriteTokens || undefined,
    turns: run.runtime === 'demo' ? undefined : generations.length,
  };
}

function buildSpans(detail: AgentRunDetail): { spans: TraceSpan[]; totalMs: number; hasKeySpans: boolean } {
  const { run, events, trace } = detail;
  const originMs = Date.parse(run.startedAt);
  const lastEventMs = events.length ? Date.parse(events.at(-1)!.createdAt) : originMs;
  const runEndMs = run.finishedAt ? Date.parse(run.finishedAt) : Math.max(lastEventMs, Date.now());
  const totalMs = Math.max(1, runEndMs - originMs);
  const totalUsage = summarizeUsage(run, events);

  const rootStatus: TraceSpan['status'] = run.status === 'running' ? 'running'
    : run.status === 'complete' ? 'ok' : 'error';

  const rootSpan: TraceSpan = {
    id: `root:${run.id}`,
    depth: 0,
    kind: 'agent',
    name: `${run.agentName} · ${run.stepTitle || '群聊回复'}`,
    subtitle: `第 ${run.attempt} 次`,
    status: rootStatus,
    startMs: 0,
    endMs: totalMs,
    durationMs: totalMs,
    model: run.model ?? undefined,
    usage: totalUsage,
    error: run.error ?? undefined,
    input: trace?.input ?? undefined,
    output: trace?.output ?? undefined,
    metadata: {
      runId: run.id,
      jobId: run.jobId,
      kind: run.kind,
      runtime: run.runtime,
      status: run.status,
      attempt: run.attempt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    },
    raw: { run, trace, eventCount: events.length },
  };

  const pendingToolStarts = new Map<string, number[]>();
  let generationCount = 0;
  let lastTurnAnchorMs = 0;
  const children: TraceSpan[] = [];

  for (const event of events) {
    const endOffset = Math.max(0, Date.parse(event.createdAt) - originMs);
    if (event.kind === 'tool_started') {
      const toolKey = event.detail.tool ?? '__tool__';
      const queue = pendingToolStarts.get(toolKey) ?? [];
      queue.push(endOffset);
      pendingToolStarts.set(toolKey, queue);
    }

    let startOffset = event.trace?.startedAt
      ? Math.max(0, Date.parse(event.trace.startedAt) - originMs)
      : endOffset;

    if (event.kind === 'model_generation') {
      generationCount++;
      if (!event.trace?.startedAt) startOffset = Math.min(lastTurnAnchorMs, endOffset);
      lastTurnAnchorMs = endOffset;
      const failed = event.detail.result && event.detail.result !== 'complete';
      children.push({
        id: `event:${event.id}`,
        depth: 1,
        kind: 'generation',
        name: `模型调用 #${event.trace?.metadata?.turn ?? generationCount}`,
        subtitle: event.detail.model ?? run.model ?? undefined,
        status: failed ? 'error' : event.detail.stopReason === 'max_tokens' ? 'warning' : 'ok',
        startMs: startOffset,
        endMs: endOffset,
        durationMs: Math.max(0, endOffset - startOffset),
        eventKind: event.kind,
        model: event.detail.model ?? run.model ?? undefined,
        stopReason: event.detail.stopReason,
        usage: event.detail.usage,
        error: failed ? (event.detail.stopReason ?? event.detail.result) : undefined,
        input: event.trace?.input,
        output: event.trace?.output,
        metadata: event.trace?.metadata,
        raw: event,
      });
      continue;
    }

    if (event.kind === 'tool_complete' || event.kind === 'tool_failed') {
      const toolKey = event.detail.tool ?? '__tool__';
      const queuedStart = pendingToolStarts.get(toolKey)?.shift();
      if (!event.trace?.startedAt && queuedStart != null) startOffset = Math.min(queuedStart, endOffset);
      lastTurnAnchorMs = endOffset;
      children.push({
        id: `event:${event.id}`,
        depth: 1,
        kind: 'tool',
        name: event.detail.tool ? `工具 · ${event.detail.tool}` : '工具调用',
        subtitle: event.kind === 'tool_failed' ? '失败' : undefined,
        status: event.kind === 'tool_failed' ? 'error' : 'ok',
        startMs: startOffset,
        endMs: endOffset,
        durationMs: Math.max(0, endOffset - startOffset),
        eventKind: event.kind,
        tool: event.detail.tool,
        error: event.detail.toolError,
        input: event.trace?.input,
        output: event.trace?.output,
        metadata: event.trace?.metadata,
        raw: event,
      });
      continue;
    }

    if (event.kind === 'tool_result_received') {
      const isErr = event.detail.result === 'error';
      children.push({
        id: `event:${event.id}`,
        depth: 1,
        kind: 'tool',
        name: `SDK 工具结果 · ${event.detail.tool ?? '工具'}`,
        status: isErr ? 'error' : 'ok',
        startMs: startOffset,
        endMs: endOffset,
        durationMs: Math.max(0, endOffset - startOffset),
        eventKind: event.kind,
        tool: event.detail.tool,
        error: isErr ? (event.detail.toolError ?? 'error') : undefined,
        output: event.trace?.output,
        metadata: event.trace?.metadata,
        raw: event,
      });
      continue;
    }

    if (event.kind === 'api_retry' || event.kind === 'model_error') {
      children.push({
        id: `event:${event.id}`,
        depth: 1,
        kind: 'warning',
        name: eventTitles[event.kind],
        subtitle: event.detail.model,
        status: event.kind === 'model_error' ? 'error' : 'warning',
        startMs: startOffset,
        endMs: endOffset,
        durationMs: Math.max(0, endOffset - startOffset),
        eventKind: event.kind,
        model: event.detail.model,
        error: event.detail.toolError ?? event.detail.result,
        metadata: event.trace?.metadata,
        raw: event,
      });
      continue;
    }

    if (event.kind === 'runtime_ready' || event.kind === 'request') {
      lastTurnAnchorMs = endOffset;
    }

    children.push({
      id: `event:${event.id}`,
      depth: 1,
      kind: 'event',
      name: eventTitles[event.kind] ?? event.kind,
      subtitle: event.detail.tool ?? event.detail.model ?? event.detail.result,
      status: event.kind === 'failed' || event.kind === 'timeout' ? 'error' : 'ok',
      startMs: startOffset,
      endMs: endOffset,
      durationMs: Math.max(0, endOffset - startOffset),
      eventKind: event.kind,
      model: event.detail.model,
      tool: event.detail.tool,
      stopReason: event.detail.stopReason,
      usage: event.detail.usage,
      error: event.detail.toolError,
      input: event.trace?.input,
      output: event.trace?.output,
      metadata: event.trace?.metadata,
      raw: event,
    });
  }

  const hasKeySpans = children.some((span) => span.kind !== 'event');
  return { spans: [rootSpan, ...children], totalMs, hasKeySpans };
}

function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className="trace-mini-btn" onClick={() => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  }}>
    {copied ? <Check size={12} /> : <Copy size={12} />}
    <span>{copied ? '已复制' : label}</span>
  </button>;
}

function JsonNode({ name, value, depth, defaultOpenDepth }: {
  name?: string; value: unknown; depth: number; defaultOpenDepth: number;
}) {
  const { parsed, isJsonString } = useMemo(() => tryParseJson(value), [value]);
  const isObject = parsed !== null && typeof parsed === 'object';
  const isArray = Array.isArray(parsed);
  const entries = isObject ? (isArray ? parsed.map((item, idx) => [String(idx), item] as const) : Object.entries(parsed as Record<string, unknown>)) : [];
  const [open, setOpen] = useState(depth < defaultOpenDepth);
  const [stringExpanded, setStringExpanded] = useState(false);

  if (isObject) {
    const empty = entries.length === 0;
    const summary = isArray ? `[${entries.length}]` : `{${entries.length}}`;
    return <div className="json-node">
      <button type="button" className="json-branch" disabled={empty} onClick={() => setOpen((v) => !v)}>
        <span className="json-caret" aria-hidden="true">
          {!empty && (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
        </span>
        {name !== undefined && <span className="json-key">{name}: </span>}
        <span className="json-punct">{isArray ? '[' : '{'}</span>
        {(!open || empty) && <span className="json-summary">{empty ? '' : ` ${entries.length} 项 `}</span>}
        {(!open || empty) && <span className="json-punct">{isArray ? ']' : '}'}</span>}
        {open && !empty && <span className="json-count">{summary}</span>}
        {isJsonString && <span className="json-parsed-tag">JSON</span>}
      </button>
      {open && !empty && <div className="json-children">
        {entries.map(([key, item]) => (
          <JsonNode key={key} name={key} value={item} depth={depth + 1} defaultOpenDepth={defaultOpenDepth} />
        ))}
      </div>}
    </div>;
  }

  if (typeof value === 'string') {
    const isLong = value.length > 180 || value.includes('\n');
    const preview = isLong && !stringExpanded ? `${value.slice(0, 180)}…` : value;
    return <div className="json-leaf">
      {name !== undefined && <span className="json-key">{name}: </span>}
      <span className="json-string">"{preview}"</span>
      {isLong && <button type="button" className="json-inline-more" onClick={() => setStringExpanded((v) => !v)}>
        {stringExpanded ? '收起' : `展开 (${value.length} 字)`}
      </button>}
    </div>;
  }

  const cls = typeof value === 'number' ? 'json-number' : typeof value === 'boolean' ? 'json-bool' : 'json-null';
  return <div className="json-leaf">
    {name !== undefined && <span className="json-key">{name}: </span>}
    <span className={cls}>{String(value)}</span>
  </div>;
}

function JsonTree({ data, defaultDepth = 2 }: { data: unknown; defaultDepth?: number }) {
  const [treeKey, setTreeKey] = useState(0);
  const [openDepth, setOpenDepth] = useState(defaultDepth);
  const rawText = useMemo(() => {
    try { return typeof data === 'string' ? data : JSON.stringify(data, null, 2); }
    catch { return String(data); }
  }, [data]);

  return <div className="json-tree-wrap">
    <div className="json-tree-toolbar">
      <button type="button" className="trace-mini-btn" onClick={() => { setOpenDepth(12); setTreeKey((k) => k + 1); }}>全部展开</button>
      <button type="button" className="trace-mini-btn" onClick={() => { setOpenDepth(1); setTreeKey((k) => k + 1); }}>折叠</button>
      <CopyButton text={rawText} />
    </div>
    <div className="json-tree" key={treeKey}>
      <JsonNode value={data} depth={0} defaultOpenDepth={openDepth} />
    </div>
  </div>;
}

function CollapsibleSection({ title, badge, defaultOpen = true, copyText, children }: {
  title: string; badge?: string; defaultOpen?: boolean; copyText?: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return <section className="trace-section">
    <div className="trace-section-head">
      <button type="button" className="trace-section-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{title}</span>
        {badge && <small className="trace-section-badge">{badge}</small>}
      </button>
      {copyText && <CopyButton text={copyText} />}
    </div>
    {open && <div className="trace-section-body">{children}</div>}
  </section>;
}

function StructuredValue({ value }: { value: unknown }) {
  const { parsed, isJsonString } = useMemo(() => tryParseJson(value), [value]);
  if (parsed !== null && typeof parsed === 'object') {
    return <JsonTree data={parsed} defaultDepth={isJsonString ? 2 : 2} />;
  }
  return <pre className="trace-text-block">{String(value)}</pre>;
}

function SpanIcon({ kind }: { kind: SpanKind }) {
  if (kind === 'agent') return <Sparkles size={13} className="trace-icon trace-icon-agent" />;
  if (kind === 'generation') return <Cpu size={13} className="trace-icon trace-icon-generation" />;
  if (kind === 'tool') return <Wrench size={13} className="trace-icon trace-icon-tool" />;
  if (kind === 'warning') return <AlertTriangle size={13} className="trace-icon trace-icon-warning" />;
  return <CircleDot size={12} className="trace-icon trace-icon-event" />;
}

const spanKindLabels: Record<SpanKind, string> = {
  agent: 'AGENT', generation: 'LLM', tool: 'TOOL', warning: 'WARN', event: 'EVENT',
};

export function TraceInspector({ detail }: { detail: AgentRunDetailResponse }) {
  const { run, events, langfuseEnabled } = detail;
  const traceUrl = langfuseEnabled ? run.traceUrl : null;
  const exportStatus = langfuseEnabled ? run.exportStatus : 'disabled';
  const { spans, totalMs, hasKeySpans } = useMemo(() => buildSpans(detail), [detail]);
  const [showAllEvents, setShowAllEvents] = useState(!hasKeySpans);
  const [selectedId, setSelectedId] = useState<string>(() => spans[0]?.id ?? '');
  const [viewMode, setViewMode] = useState<'structured' | 'raw'>('structured');

  const visibleSpans = useMemo(
    () => (showAllEvents || !hasKeySpans ? spans : spans.filter((span) => span.kind !== 'event')),
    [spans, showAllEvents, hasKeySpans],
  );
  const activeSpan = visibleSpans.find((span) => span.id === selectedId) ?? visibleSpans[0];
  const rootUsage = spans[0]?.usage;

  const isPromptPair = activeSpan?.input && typeof activeSpan.input === 'object' && !Array.isArray(activeSpan.input)
    && 'system' in (activeSpan.input as Record<string, unknown>) && 'prompt' in (activeSpan.input as Record<string, unknown>);

  return <div className="trace-viewer">
    <div className="trace-summary">
      <div className="trace-kpis">
        <div className="trace-kpi"><span>运行时</span><strong>{run.runtime ?? '—'}</strong></div>
        <div className="trace-kpi"><span>模型</span><strong>{run.runtime === 'demo' ? '演示模式' : run.model ?? '默认'}</strong></div>
        <div className="trace-kpi"><span>总耗时</span><strong>{run.finishedAt ? formatMs(totalMs) : '运行中'}</strong></div>
        {rootUsage?.inputTokens != null && <div className="trace-kpi"><span>输入 / 输出</span>
          <strong>{rootUsage.inputTokens.toLocaleString()} / {(rootUsage.outputTokens ?? 0).toLocaleString()}</strong></div>}
        {rootUsage?.cacheReadTokens != null && rootUsage.cacheReadTokens > 0 && <div className="trace-kpi"><span>缓存命中</span>
          <strong>{rootUsage.cacheReadTokens.toLocaleString()}</strong></div>}
        {rootUsage?.costUsd != null && <div className="trace-kpi"><span>估算费用</span><strong>${rootUsage.costUsd.toFixed(4)}</strong></div>}
        <div className="trace-kpi trace-kpi-id"><span>运行 ID</span><code>{run.id.slice(0, 12)}…</code><CopyButton text={run.id} label="ID" /></div>
      </div>
      <div className="trace-summary-actions">
        {traceUrl ? <a className="button secondary small trace-langfuse-btn" href={traceUrl} target="_blank" rel="noopener noreferrer">
          在 Langfuse 中查看 <ArrowUpRight size={13} />
        </a> : exportStatus === 'failed' ? <span className="trace-export-hint trace-export-error" title={run.exportError ?? undefined}>
          Langfuse 上报失败（本地轨迹完整）
        </span> : exportStatus === 'pending' ? <span className="trace-export-hint">Langfuse 上报中…</span>
          : exportStatus === 'sent' ? <span className="trace-export-hint">已同步至 Langfuse</span>
            : <span className="trace-export-hint">本地调用链</span>}
      </div>
    </div>

    {run.error && <p role="alert" className="error trace-run-error">{run.error}</p>}

    <div className="trace-split">
      <div className="trace-waterfall">
        <div className="trace-pane-header">
          <div className="trace-pane-title">
            <strong>调用链瀑布流</strong>
            <small>{visibleSpans.length} 项</small>
          </div>
          {hasKeySpans && <div className="trace-seg">
            <button type="button" className={!showAllEvents ? 'active' : ''} onClick={() => setShowAllEvents(false)}>关键调用</button>
            <button type="button" className={showAllEvents ? 'active' : ''} onClick={() => setShowAllEvents(true)}>全部 ({events.length + 1})</button>
          </div>}
        </div>
        <div className="trace-axis" aria-hidden="true">
          <span className="trace-axis-label">调用节点</span>
          <span className="trace-axis-scale">
            <span>0s</span>
            <span>{formatMs(totalMs / 2)}</span>
            <span>{formatMs(totalMs)}</span>
          </span>
        </div>
        <div className="trace-rows" role="listbox" aria-label="调用链节点列表">
          {visibleSpans.map((span) => {
            const startPct = Math.min(98, (span.startMs / totalMs) * 100);
            const widthPct = Math.max(1.4, Math.min(100 - startPct, (span.durationMs / totalMs) * 100));
            const isSelected = activeSpan?.id === span.id;
            return <button key={span.id} type="button" role="option" aria-selected={isSelected}
              className={`trace-row${isSelected ? ' selected' : ''} trace-row-${span.status}`}
              onClick={() => setSelectedId(span.id)}>
              <span className={`trace-row-name${span.depth > 0 ? ' child' : ''}`}>
                <SpanIcon kind={span.kind} />
                <span className="trace-row-title" title={span.name}>{span.name}</span>
                <span className="trace-row-dur">{formatMs(span.durationMs)}</span>
              </span>
              <span className="trace-bar-lane" aria-hidden="true">
                <span className={`trace-bar trace-bar-${span.kind} trace-bar-status-${span.status}`}
                  style={{ left: `${startPct}%`, width: `${widthPct}%` }} />
              </span>
            </button>;
          })}
        </div>
      </div>

      {activeSpan && <div className="trace-inspector">
        <div className="trace-pane-header">
          <div className="trace-inspector-title">
            <span className={`trace-type-pill trace-type-${activeSpan.kind}`}>{spanKindLabels[activeSpan.kind]}</span>
            <strong title={activeSpan.name}>{activeSpan.name}</strong>
          </div>
          <div className="trace-seg">
            <button type="button" className={viewMode === 'structured' ? 'active' : ''} onClick={() => setViewMode('structured')}>结构化</button>
            <button type="button" className={viewMode === 'raw' ? 'active' : ''} onClick={() => setViewMode('raw')}>原始 JSON</button>
          </div>
        </div>
        <div className="trace-inspector-meta">
          <span>起始 +{formatMs(activeSpan.startMs)}</span>
          <span>耗时 {formatMs(activeSpan.durationMs)}</span>
          {activeSpan.model && <span>模型 {activeSpan.model}</span>}
          {activeSpan.stopReason && <span>结束原因 {activeSpan.stopReason === 'max_tokens' ? '达到输出上限' : activeSpan.stopReason}</span>}
          {activeSpan.usage?.inputTokens != null && <span>Token {activeSpan.usage.inputTokens} → {activeSpan.usage.outputTokens ?? 0}</span>}
        </div>
        <div className="trace-inspector-body">
          {viewMode === 'raw' ? (
            <JsonTree data={activeSpan.raw} defaultDepth={3} />
          ) : (
            <>
              {activeSpan.error && <p role="alert" className="error trace-span-error">{activeSpan.error}</p>}
              {isPromptPair ? (
                <>
                  <CollapsibleSection title="System Prompt" defaultOpen={false}
                    badge={`${String((activeSpan.input as { system: string }).system).length} 字`}
                    copyText={String((activeSpan.input as { system: string }).system)}>
                    <pre className="trace-text-block">{String((activeSpan.input as { system: string }).system)}</pre>
                  </CollapsibleSection>
                  <CollapsibleSection title="Input Context" defaultOpen
                    copyText={String((activeSpan.input as { prompt: string }).prompt)}>
                    <StructuredValue value={(activeSpan.input as { prompt: string }).prompt} />
                  </CollapsibleSection>
                </>
              ) : activeSpan.input !== undefined ? (
                <CollapsibleSection title="Input" defaultOpen
                  copyText={typeof activeSpan.input === 'string' ? activeSpan.input : JSON.stringify(activeSpan.input, null, 2)}>
                  <StructuredValue value={activeSpan.input} />
                </CollapsibleSection>
              ) : null}

              {activeSpan.output !== undefined && (
                <CollapsibleSection title="Output" defaultOpen
                  copyText={typeof activeSpan.output === 'string' ? activeSpan.output : JSON.stringify(activeSpan.output, null, 2)}>
                  <StructuredValue value={activeSpan.output} />
                </CollapsibleSection>
              )}

              {activeSpan.metadata && Object.keys(activeSpan.metadata).length > 0 && (
                <CollapsibleSection title="Metadata" defaultOpen={activeSpan.input === undefined && activeSpan.output === undefined}>
                  <JsonTree data={activeSpan.metadata} defaultDepth={2} />
                </CollapsibleSection>
              )}

              {activeSpan.input === undefined && activeSpan.output === undefined && !activeSpan.metadata && !activeSpan.error && (
                <div className="trace-empty-note">
                  <p>该节点为轻量生命周期事件，可切换到「原始 JSON」查看完整字段。</p>
                </div>
              )}
            </>
          )}
        </div>
      </div>}
    </div>
  </div>;
}
