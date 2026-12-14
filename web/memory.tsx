import { useCallback, useEffect, useState } from 'react';
import { Brain, CheckCircle2, History, Pencil, Plus, Sparkles, X } from 'lucide-react';
import type { LegacyAgentMemory, Memory, MemorySuggestion, MemoryVersion, RoomAgent } from '../shared/contracts.js';
import { request } from './client.js';
import { Field, Form, value } from './setup.js';
import { FormError, Rich, time } from './ui.js';

export function MemoryPanel({ path, token, editable = true, suggestions = false, legacyAgent = false, taskAgents }: {
  path: string; token: string; editable?: boolean; suggestions?: boolean; legacyAgent?: boolean; taskAgents?: RoomAgent[];
}) {
  const [entries, setEntries] = useState<Memory[]>();
  const [pending, setPending] = useState<MemorySuggestion[]>([]);
  const [legacy, setLegacy] = useState<LegacyAgentMemory[]>([]);
  const [editing, setEditing] = useState<Memory | 'new' | null>(null);
  const [history, setHistory] = useState<MemoryVersion[]>();
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [accepting, setAccepting] = useState<string>();
  const load = useCallback(async (signal?: AbortSignal) => {
    const [records, proposed, previous] = await Promise.all([
      request<Memory[]>(path, token, { signal }),
      suggestions ? request<MemorySuggestion[]>(path + '/suggestions', token, { signal }) : Promise.resolve([]),
      legacyAgent ? request<LegacyAgentMemory[]>(path + '/legacy', token, { signal }) : Promise.resolve([]),
    ]);
    if (!signal?.aborted) {
      setEntries(records);
      setPending(proposed);
      setLegacy(previous);
    }
  }, [path, token, suggestions, legacyAgent]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((cause) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [load]);

  async function adopt(suggestion: Memory, action: 'accept-suggestion' | 'import-legacy') {
    setAccepting(suggestion.id);
    setError('');
    try {
      await request(path + '/' + suggestion.id + '/' + action, token, { method: 'POST', value: { version: suggestion.version } });
      setNotice(action === 'import-legacy' ? '已加入 Agent 记忆' : '已沉淀这条记忆');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '沉淀失败');
    } finally { setAccepting(undefined); }
  }

  async function toggleHistory(memoryId: string) {
    if (history) { setHistory(undefined); return; }
    setLoadingHistory(true);
    setError('');
    try {
      setHistory(await request<MemoryVersion[]>(path + '/' + memoryId + '/versions', token));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取版本历史失败');
    } finally {
      setLoadingHistory(false);
    }
  }

  const existing = editing === 'new' ? null : editing;
  const suggestedFor = existing?.suggestedScope === 'team' ? 'team'
    : taskAgents?.find((agent) => agent.definitionId === existing?.suggestedAgentId)?.id ?? '';

  return <div className="memory-space">
    <div className="memory-toolbar">
      <div className="memory-toolbar-summary">
        <span>{entries ? `共 ${entries.length} 条记忆` : '正在读取记忆…'}</span>
        {pending.length > 0 && <span className="memory-pending-pill">{pending.length} 条待沉淀</span>}
      </div>
      {editable && editing !== 'new' && <button type="button" className="button primary small" onClick={() => { setEditing('new'); setHistory(undefined); setNotice(''); }}>
        <Plus size={14} />新增记忆
      </button>}
    </div>

    <FormError error={error} />
    {notice && <div className="memory-notice" role="status">
      <CheckCircle2 size={15} aria-hidden="true" />
      <span>{notice}</span>
      <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={13} /></button>
    </div>}

    {editable && editing && <section className="memory-editor-card" aria-label={existing ? '编辑记忆' : '新增记忆'}>
      <div className="memory-editor-head">
        <div className="memory-editor-title">
          <strong>{existing ? '编辑记忆' : '新增记忆'}</strong>
          {existing && <span className="version-tag">v{existing.version}</span>}
        </div>
        <button type="button" className="button secondary small" onClick={() => { setEditing(null); setHistory(undefined); }}>取消</button>
      </div>
      <Form key={existing?.id ?? 'new'} label={existing ? '保存新版本' : '保存记忆'} action={async (form) => {
        await request(path + (existing ? '/' + existing.id : ''), token, {
          method: existing ? 'PUT' : 'POST',
          value: { title: value(form, 'title'), content: value(form, 'content'), version: existing?.version,
            suggestFor: taskAgents ? value(form, 'suggestFor') : undefined },
        });
        setEditing(null);
        setHistory(undefined);
        setNotice(existing ? '已保存记忆新版本' : '已新增记忆');
        await load();
      }}>
        <Field label="标题"><input name="title" required maxLength={100} defaultValue={existing?.title} placeholder="例如，合同条款默认审查口径" autoFocus /></Field>
        <Field label="内容"><textarea name="content" required maxLength={10000} rows={6} defaultValue={existing?.content} placeholder="记录需要长期记住的规则、结论或偏好，支持 Markdown…" /></Field>
        {taskAgents && <Field label="建议沉淀到" note="由对应的团队或 Agent 记忆管理页确认。">
          <select name="suggestFor" defaultValue={suggestedFor}>
            <option value="">仅保留在任务中</option>
            <option value="team">团队记忆</option>
            {taskAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} 的记忆</option>)}
          </select>
        </Field>}
        {existing && <div className="memory-editor-tools">
          <button type="button" className="text-button memory-history-toggle" disabled={loadingHistory} onClick={() => void toggleHistory(existing.id)}>
            <History size={13} aria-hidden="true" />
            <span>{loadingHistory ? '正在读取版本…' : history ? '收起版本历史' : '查看版本历史'}</span>
          </button>
        </div>}
      </Form>
      {history && <div className="memory-version-list">
        {history.map((version) => <details key={version.version} className="memory-version-item">
          <summary>
            <span className="version-tag">v{version.version}</span>
            <strong>{version.title}</strong>
            <small>{version.author} · {time(version.createdAt)}</small>
          </summary>
          <div className="memory-version-body"><Rich text={version.content} /></div>
        </details>)}
      </div>}
    </section>}

    {pending.length > 0 && <section className="memory-queue" aria-label="待确认沉淀">
      <div className="memory-queue-head">
        <h3><Sparkles size={14} aria-hidden="true" />待确认沉淀</h3>
        <span className="review-count-badge">{pending.length} 条</span>
      </div>
      {legacyAgent && <p className="memory-queue-note">确认后，这条记忆会在该 Agent 参与的所有团队中生效。</p>}
      <div className="memory-queue-list">
        {pending.map((note) => <article className="memory-queue-card" key={note.id}>
          <div className="memory-queue-card-head">
            <div className="memory-queue-card-title">
              <strong>{note.title}</strong>
              <span className="memory-source-tag">来自任务 · {note.planTitle}</span>
            </div>
            <button type="button" className="button primary small" disabled={Boolean(accepting)} onClick={() => void adopt(note, 'accept-suggestion')}>
              {accepting === note.id ? '沉淀中…' : '确认沉淀'}
            </button>
          </div>
          <div className="memory-card-body"><Rich text={note.content} /></div>
        </article>)}
      </div>
    </section>}

    {legacy.length > 0 && <section className="memory-queue" aria-label="历史记忆">
      <div className="memory-queue-head">
        <h3><History size={14} aria-hidden="true" />历史记忆</h3>
        <span className="review-count-badge">{legacy.length} 条</span>
      </div>
      <p className="memory-queue-note">确认加入后，这条记忆会在该 Agent 参与的所有团队中生效。</p>
      <div className="memory-queue-list">
        {legacy.map((note) => <article className="memory-queue-card" key={note.id}>
          <div className="memory-queue-card-head">
            <div className="memory-queue-card-title">
              <strong>{note.title}</strong>
              <span className="memory-source-tag">原团队 · {note.teamName}</span>
            </div>
            <button type="button" className="button secondary small" disabled={Boolean(accepting)} onClick={() => void adopt(note, 'import-legacy')}>
              {accepting === note.id ? '加入中…' : '加入 Agent 记忆'}
            </button>
          </div>
          <div className="memory-card-body"><Rich text={note.content} /></div>
        </article>)}
      </div>
    </section>}

    {entries?.length === 0 && !editing && <div className="space-empty">
      <span className="space-empty-icon"><Brain size={20} aria-hidden="true" /></span>
      <h3>还没有记忆</h3>
      <p>将反复使用的约定、口径或项目经验记录在这里，Agent 会在后续协作中自动参考。</p>
      {editable && <button type="button" className="button primary small" onClick={() => { setEditing('new'); setHistory(undefined); setNotice(''); }}>
        <Plus size={14} />新增第一条记忆
      </button>}
    </div>}

    {entries && entries.length > 0 && <div className="memory-list">
      {entries.map((entry) => <article key={entry.id} className={`memory-card ${existing?.id === entry.id ? 'active' : ''}`}>
        <div className="memory-card-head">
          <span className="memory-card-icon"><Brain size={15} aria-hidden="true" /></span>
          <div className="memory-card-title">
            <strong>{entry.title}</strong>
            <small>{entry.author} · {time(entry.createdAt)}</small>
          </div>
          {entry.suggestedScope && <span className="memory-suggest-tag">建议沉淀</span>}
          <span className="version-tag">v{entry.version}</span>
          {editable && <button type="button" className="memory-edit-btn" onClick={() => { setEditing(entry); setHistory(undefined); setNotice(''); }}>
            <Pencil size={13} aria-hidden="true" /><span>编辑</span>
          </button>}
        </div>
        <div className="memory-card-body"><Rich text={entry.content} /></div>
      </article>)}
    </div>}
  </div>;
}
