import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { AgentRun, AgentRunDetailResponse, AgentRunEventKind, AgentRunStatus, RoomSnapshot } from '../shared/contracts.js';
import { request } from './client.js';
import { TraceInspector } from './trace-viewer.js';
import { Drawer, FormError } from './ui.js';

export const runEvents: Record<AgentRunEventKind, string> = {
  started: '开始执行', request: '调用 Agent 运行时', demo_response: '生成演示回复', runtime_ready: '运行时就绪', first_text: '收到首段回复',
  api_retry: '模型请求重试', model_error: '模型返回错误',
  model_turn: '收到模型消息', model_generation: '本轮模型生成结束', tool_started: '开始调用工具', tool_complete: '工具调用完成', tool_failed: '工具调用失败',
  tool_result_received: 'SDK 收到工具结果',
  result: '收到运行结果', complete: '执行完成', failed: '执行失败', timeout: '执行超时', interrupted: '执行中断', cancelled: '人工取消执行',
};
const statusLabels: Record<AgentRunStatus, string> = {
  running: '运行中', complete: '已完成', failed: '失败', timeout: '超时', interrupted: '中断', cancelled: '已取消',
};

const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit',
  minute: '2-digit', second: '2-digit', hour12: false });
const PAGE_SIZE = 30;

export function runDuration(ms: number) {
  const seconds = Math.max(0, ms) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)} 秒` : `${Math.floor(seconds)} 秒`;
}

export function AgentLogs({ snapshot, token, close, runId, stepId }: {
  snapshot: RoomSnapshot; token: string; close: () => void; runId?: string; stepId?: string;
}) {
  const [agentId, setAgentId] = useState('');
  const [stepFilter, setStepFilter] = useState(stepId ?? '');
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [older, setOlder] = useState<AgentRun[]>([]);
  const [selected, setSelected] = useState<string | null>(runId ?? null);
  const [detail, setDetail] = useState<AgentRunDetailResponse | null>(null);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [more, setMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const base = `/rooms/${snapshot.room.id}/agent-runs`;
  const filters = new URLSearchParams();
  if (agentId) filters.set('agentId', agentId);
  if (stepFilter) filters.set('stepId', stepFilter);
  filters.set('limit', String(PAGE_SIZE));
  const query = filters.toString();

  useEffect(() => {
    const abort = new AbortController();
    setError('');
    void request<AgentRun[]>(`${base}?${query}`, token, { signal: abort.signal }).then((items) => {
      if (abort.signal.aborted) return;
      setRuns(items);
      setLoaded(true);
    }).catch((error: Error) => { if (!abort.signal.aborted) setError(error.message); });
    return () => abort.abort();
  }, [base, query, snapshot.cursor, token]);

  useEffect(() => {
    if (!selected) return;
    const abort = new AbortController();
    void request<AgentRunDetailResponse>(`${base}/${selected}`, token, { signal: abort.signal })
      .then((value) => { if (!abort.signal.aborted) setDetail(value); })
      .catch((error: Error) => { if (!abort.signal.aborted) setError(error.message); });
    return () => abort.abort();
  }, [base, selected, snapshot.cursor, token]);

  function resetList() {
    setRuns([]);
    setOlder([]);
    setMore(true);
    setLoaded(false);
    setSelected(null);
  }

  const currentIds = new Set(runs.map((run) => run.id));
  const records = [...runs, ...older.filter((run) => !currentIds.has(run.id))];
  if (detail?.run.id === selected && !records.some((run) => run.id === selected)) records.unshift(detail.run);
  async function loadMore() {
    const before = older.at(-1)?.id ?? runs.at(-1)?.id;
    if (!before) return;
    setLoadingMore(true);
    setError('');
    try {
      const items = await request<AgentRun[]>(`${base}?${query}&before=${before}`, token);
      setOlder((previous) => [...previous, ...items]);
      setMore(items.length === PAGE_SIZE);
    } catch (error) {
      setError(error instanceof Error ? error.message : '无法加载历史日志');
    } finally {
      setLoadingMore(false);
    }
  }
  return <Drawer title="Agent 日志" wide onClose={close}>
    <div className="log-toolbar">
      <label><span>Agent</span><select value={agentId} disabled={loadingMore} onChange={(event) => {
        setAgentId(event.target.value);
        resetList();
      }}>
        <option value="">全部 Agent</option>
        {snapshot.agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select></label>
      {stepFilter && <button className="button secondary" onClick={() => { setStepFilter(''); resetList(); }} disabled={loadingMore}>查看全部任务与对话</button>}
    </div>
    <FormError error={error} />
    {records.length === 0 && <p className="empty-list">{loaded ? '没有符合条件的执行记录。' : '正在加载执行记录…'}</p>}
    {records.map((run) => {
      const isOpen = selected === run.id;
      const info = isOpen && detail?.run.id === run.id ? detail : null;
      return <div className="log-record" key={run.id}>
        <button className="log-row" aria-expanded={isOpen} onClick={() => setSelected(isOpen ? null : run.id)}>
          <span><strong>{run.agentName}</strong>
            <small>{run.kind === 'chat' ? '群聊回复' : run.stepTitle || '任务执行'} · 第 {run.attempt} 次</small></span>
          <span className="log-row-time">{dateFormat.format(new Date(run.startedAt))}</span>
          <span className={`log-state log-state-${run.status}`}>{statusLabels[run.status]}</span>
          <ChevronDown size={16} />
        </button>
        {isOpen && <div className="log-detail">
          {info ? <TraceInspector key={info.run.id} detail={info} /> : <p className="muted">正在加载调用链详情…</p>}
        </div>}
      </div>;
    })}
    {more && runs.length === PAGE_SIZE && <button className="button secondary log-more" onClick={() => void loadMore()}
      disabled={loadingMore}>{loadingMore ? '正在加载…' : '加载更多'}</button>}
  </Drawer>;
}
