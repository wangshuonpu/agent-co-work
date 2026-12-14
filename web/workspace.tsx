import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, Archive, ArrowLeft, ArrowUpRight, Bot, Brain, CheckCircle2, ChevronRight, ClipboardCheck, ClipboardList, FileText, FolderOpen, Minimize2, Plus, RotateCcw, Trash2, XCircle } from 'lucide-react';
import type { Person, Plan, Resource, Room, RoomSnapshot, Step } from '../shared/contracts.js';
import { pendingReviewers, reviewMembers, stepArtifactName } from '../shared/contracts.js';
import { ApiError, fileData, request } from './client.js';
import { ForwardFile, LibraryDrawer } from './file-library.js';
import { RunnerBadge } from './runner-status.js';
import { AgentLogs } from './logs.js';
import { MemoryPanel } from './memory.js';
import { detectResourceFormat, formatShortTime, isAgentAuthor, ResourceFormatIcon, ResourceViewer } from './resource-viewer.js';
import { Field, Form, value } from './setup.js';
import { reviewLabels, TaskDag, useTaskDagDock } from './task-dag.js';
import { Drawer, FormError, Status } from './ui.js';

export type RoomAction =
  | { kind: 'task-memory'; planId: string; title: string }
  | { kind: 'resource-import' }
  | { kind: 'resource-forward'; resourceId: string; name: string; version: number }
  | { kind: 'resource-edit'; resource?: Resource }
  | { kind: 'resource'; resourceId: string; version?: number }
  | { kind: 'logs'; runId?: string; stepId?: string }
  | { kind: 'review'; step: Step };

export function WorkspaceDrawer({ action, actor, snapshot, membership, rooms, token, close, open, changed }: {
  action: RoomAction; actor: Person; snapshot: RoomSnapshot; membership: string; rooms: Room[]; token: string; close: () => void; open: (action: RoomAction) => void;
  changed: () => Promise<void>;
}) {
  const base = `/rooms/${snapshot.room.id}`;
  if (action.kind === 'task-memory') return <Drawer title={action.title} onClose={close}>
    <MemoryPanel key={action.planId} path={`${base}/memories/task/${action.planId}`} token={token} taskAgents={snapshot.agents} />
  </Drawer>;
  if (action.kind === 'logs') return <AgentLogs snapshot={snapshot} token={token} close={close} runId={action.runId} stepId={action.stepId} />;
  if (action.kind === 'resource-import') return <LibraryDrawer key={membership} token={token} room={snapshot.room} close={close}
    imported={(file) => { void changed().then(() => open({ kind: 'resource', resourceId: file.id })).catch(close); }} />;
  if (action.kind === 'resource-forward') return <ForwardFile token={token} rooms={rooms}
    file={{ roomId: snapshot.room.id, id: action.resourceId, version: action.version, name: action.name }}
    close={() => open({ kind: 'resource', resourceId: action.resourceId, version: action.version })} done={close} />;
  if (action.kind === 'resource-edit') return <ResourceEditor
    onImport={() => open({ kind: 'resource-import' })} resource={action.resource} base={base} token={token} close={close} submit={async (payload) => {
      const saved = await request<Resource>(action.resource ? `${base}/resources/${action.resource.id}` : `${base}/resources`,
        token, { method: action.resource ? 'PUT' : 'POST', value: payload });
      await changed();
      open({ kind: 'resource', resourceId: saved.id });
    }} />;
  if (action.kind === 'resource') {
    const resource = snapshot.resources.find((item) => item.id === action.resourceId);
    if (!resource) return <Drawer title="查看资料" onClose={close}><p>资料不存在。</p></Drawer>;
    const agentNames = new Set(snapshot.agents.map((agent) => agent.name));
    const memberNames = new Set(snapshot.members.map((member) => member.name));
    return <ResourceViewer resource={resource} version={action.version} base={base}
      action={resource.kind === 'memory' ? undefined : { label: '转发', run: (version, name) =>
        open({ kind: 'resource-forward', resourceId: resource.id, name, version }) }}
      token={token} close={close} edit={() => open({ kind: 'resource-edit', resource })}
      remove={async () => {
        await request(`${base}/resources/${resource.id}`, token, { method: 'DELETE', value: { version: resource.version } });
        close();
        await changed().catch(() => {});
      }}
      agentNames={agentNames} memberNames={memberNames} />;
  }

  const current = snapshot.plans.flatMap((plan) => plan.steps).find((step) => step.id === action.step.id);
  if (!current || current.attempt !== action.step.attempt || current.artifactVersion !== action.step.artifactVersion
    || !pendingReviewers(current).includes(actor.id)) {
    return <Drawer title="审核已更新" onClose={close}><p>当前版本已处理或审核成员已调整，请查看最新任务进度。</p></Drawer>;
  }
  return <ReviewDrawer step={current} snapshot={snapshot} base={base} token={token} close={close} open={open} changed={changed} />;
}

function ReviewDrawer({ step, snapshot, base, token, close, open, changed }: {
  step: Step; snapshot: RoomSnapshot; base: string; token: string; close: () => void;
  open: (action: RoomAction) => void; changed: () => Promise<void>;
}) {
  const [decision, setDecision] = useState<'approve' | 'reject' | ''>('');
  const [feedback, setFeedback] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirmWrapRef = useRef<HTMLDivElement>(null);
  const agent = snapshot.agents.find((member) => member.id === step.agentId);
  const reviewerIds = reviewMembers(step);
  const reviewers = reviewLabels(step, snapshot.members);
  const confirmed = step.reviews.filter((review) => reviewerIds.includes(review.reviewerId) && review.decision === 'approve'
    && review.attempt === step.attempt && review.artifactVersion === step.artifactVersion);
  const artifacts = step.artifactId ? [{
    id: step.artifactId,
    version: step.artifactVersion,
    resource: snapshot.resources.find((item) => item.id === step.artifactId),
  }] : [];

  useEffect(() => {
    if (!confirmOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!confirmWrapRef.current?.contains(event.target as Node)) setConfirmOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setConfirmOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [confirmOpen]);

  function requestConfirm() {
    if (decision !== 'approve' && decision !== 'reject') {
      setError('请选择审核决定');
      return;
    }
    setError('');
    setConfirmOpen(true);
  }

  async function submitReview() {
    if (busy || (decision !== 'approve' && decision !== 'reject')) return;
    setBusy(true);
    setError('');
    try {
      await request(`${base}/steps/${step.id}/review`, token, { method: 'POST', value: {
        decision, feedback, attempt: step.attempt, artifactVersion: step.artifactVersion,
      } });
      setConfirmOpen(false);
      await changed();
      close();
    } catch (cause) {
      setConfirmOpen(false);
      setError(cause instanceof Error ? cause.message : '提交审核失败');
    } finally {
      setBusy(false);
    }
  }

  const submitTone = decision === 'approve' ? 'review-btn-approve' : decision === 'reject' ? 'review-btn-reject' : 'primary';
  const submitLabel = decision === 'approve' ? '提交通过' : decision === 'reject' ? '提交打回重做' : '提交审核';

  return <Drawer title={`审核 · ${step.title}`} onClose={close}>
    <div className="review-drawer">
      <section className="review-summary" aria-label="审核信息">
        <div className="review-summary-head">
          <Status step={step.status} />
          <span className="review-summary-attempt">第 {step.attempt} 次尝试</span>
          {reviewerIds.length > 1 && <span className="review-summary-progress">{confirmed.length}/{reviewerIds.length} 人已确认</span>}
        </div>
        <dl className="review-summary-meta">
          <div>
            <dt>执行 Agent</dt>
            <dd className="review-summary-agent">
              <Bot size={13} className={agent?.role === 'lead' ? 'step-agent-lead' : 'step-agent-worker'} aria-hidden="true" />
              <span>{agent?.name || '待分配'}</span>
            </dd>
          </div>
          <div>
            <dt>确认人</dt>
            <dd>{reviewers.join('、') || '待指定'}</dd>
          </div>
        </dl>
      </section>

      <section className="review-artifacts" aria-label="待审核产物">
        <div className="review-section-head">
          <h3>待审核产物</h3>
          <span className="review-count-badge">{artifacts.length} 份</span>
        </div>
        {artifacts.length > 0 ? <div className="review-artifact-list">
          {artifacts.map((item) => {
            const name = item.resource?.name ?? stepArtifactName(step.title);
            const format = detectResourceFormat(name, item.resource?.mime ?? 'text/markdown');
            return <button type="button" className="review-artifact-card" key={`${item.id}-${item.version ?? 'latest'}`} onClick={() => open({
              kind: 'resource', resourceId: item.id, version: item.version ?? undefined,
            })}>
              <span className="review-artifact-icon"><ResourceFormatIcon format={format.kind} size={17} /></span>
              <span className="review-artifact-body">
                <strong>{name}</strong>
                <small>{item.resource?.authorName ? `${item.resource.authorName} · ` : ''}{item.resource?.updatedAt ? formatShortTime(item.resource.updatedAt) : '点击预览完整内容'}</small>
              </span>
              {item.version != null && <span className="version-tag">v{item.version}</span>}
              <span className="review-artifact-action">查看<ArrowUpRight size={13} aria-hidden="true" /></span>
            </button>;
          })}
        </div> : <p className="review-artifact-empty">本阶段暂未关联产物文件。</p>}
      </section>

      {step.reviews.length > 0 && <details className="review-history">
        <summary>历史审核记录 · {step.reviews.length} 条</summary>
        <div className="review-history-list">
          {step.reviews.map((review) => <div key={review.id} className="step-review-item">
            <span>{review.reviewerName}</span>
            <span className="version-tag">v{review.artifactVersion}</span>
            <span className={review.decision === 'approve' ? 'step-review-approve' : 'step-review-reject'}>
              {review.decision === 'approve' ? '通过' : '打回'}
            </span>
            {review.feedback && <span className="step-review-feedback">{review.feedback}</span>}
          </div>)}
        </div>
      </details>}

      <section className="review-form-section" aria-label="审核结论">
        <form className="editor-form" onSubmit={(event) => { event.preventDefault(); requestConfirm(); }}>
          <fieldset disabled={busy} className="form-fields">
            <div className="field">
              <span>审核决定</span>
              <div className="review-decision-grid" role="radiogroup" aria-label="审核决定">
                <label className={`review-decision-card review-decision-approve ${decision === 'approve' ? 'selected' : ''}`}>
                  <input type="radio" name="decision" value="approve" checked={decision === 'approve'} onChange={() => { setDecision('approve'); setError(''); setConfirmOpen(false); }} />
                  <CheckCircle2 size={17} aria-hidden="true" />
                  <span><strong>通过</strong><small>确认产物符合要求，继续推进流程</small></span>
                </label>
                <label className={`review-decision-card review-decision-reject ${decision === 'reject' ? 'selected' : ''}`}>
                  <input type="radio" name="decision" value="reject" checked={decision === 'reject'} onChange={() => { setDecision('reject'); setError(''); setConfirmOpen(false); }} />
                  <XCircle size={17} aria-hidden="true" />
                  <span><strong>打回重做</strong><small>退回 Agent 按意见修改后重新提交</small></span>
                </label>
              </div>
            </div>
            <Field label={decision === 'reject' ? '审核意见（请写明修改点）' : '审核意见（选填）'}
              note={decision === 'reject' ? '具体指出需要补充或修正的内容，Agent 会直接按此返工。' : '通过时可留空，或补充给下一阶段的注意事项。'}>
              <textarea name="feedback" rows={5} maxLength={8000} value={feedback} onChange={(event) => setFeedback(event.target.value)}
                placeholder={decision === 'reject' ? '例如：第 2 节缺少风险评估依据，请补充具体条款引用后重新提交…' : '可填写审核备注或补充说明…'} />
            </Field>
          </fieldset>
          <FormError error={error} />
          <footer className="form-actions">
            <div className="review-submit-wrap" ref={confirmWrapRef}>
              {confirmOpen && (decision === 'approve' || decision === 'reject') && <div
                className={`review-confirm-popover ${decision === 'approve' ? 'review-confirm-approve' : 'review-confirm-reject'}`}
                role="dialog" aria-label="确认提交审核">
                <div className="review-confirm-head">
                  {decision === 'approve' ? <CheckCircle2 size={15} aria-hidden="true" /> : <XCircle size={15} aria-hidden="true" />}
                  <strong>{decision === 'approve' ? '确认通过此阶段？' : '确认打回重做？'}</strong>
                </div>
                <p className="review-confirm-desc">
                  {decision === 'approve' ? '提交后将确认当前产物，并继续推进后续流程。' : '提交后将退回执行 Agent 按你的意见重新修改。'}
                </p>
                {decision === 'reject' && !feedback.trim() && <p className="review-confirm-warn">尚未填写修改意见，建议补充具体返工要求。</p>}
                <div className="review-confirm-actions">
                  <button type="button" className="button secondary small" disabled={busy} onClick={() => setConfirmOpen(false)}>取消</button>
                  <button type="button" className={`button small ${submitTone}`} disabled={busy} onClick={() => void submitReview()}>
                    {busy ? '提交中…' : decision === 'approve' ? '确认通过' : '确认打回'}
                  </button>
                </div>
              </div>}
              <button type="submit" className={`button ${submitTone}`} disabled={busy || !decision} aria-expanded={confirmOpen}>
                {busy ? '提交中…' : submitLabel}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  </Drawer>;
}

function textLike(mime: string, name: string) {
  return detectResourceFormat(name, mime).textReadable;
}

function ResourceEditor({ resource, base, token, close, submit, onImport }: {
  onImport: () => void;
  resource?: Resource; base: string; token: string; close: () => void; submit: (payload: unknown) => Promise<void>;
}) {
  const [kind, setKind] = useState<'file' | 'memory'>(resource?.kind === 'memory' ? 'memory' : 'file');
  const [format, setFormat] = useState<'text' | 'file'>(resource && !textLike(resource.mime, resource.name) ? 'file' : 'text');
  const [original, setOriginal] = useState('');
  const [loaded, setLoaded] = useState(!resource || !textLike(resource.mime, resource.name));
  const [error, setError] = useState('');
  useEffect(() => {
    if (!resource || !textLike(resource.mime, resource.name)) return;
    const stop = new AbortController();
    void request<Blob>(`${base}/resources/${resource.id}/content?version=${resource.version}`, token, { blob: true, signal: stop.signal })
      .then((blob) => blob.text()).then((text) => { setOriginal(text); setLoaded(true); })
      .catch((cause) => { if (!stop.signal.aborted) setError(cause.message); });
    return () => stop.abort();
  }, [base, resource, token]);
  return <Drawer title={resource ? '提交资料新版本' : '添加群资料'} onClose={close}>
    {!resource && <div className="list-intro"><p>添加后全群可见，退群后将失去访问权限。</p>
      <button className="button secondary" onClick={onImport}><FolderOpen size={15} />从我的资料库导入</button>
    </div>}
    <FormError error={error} />
    {!loaded ? <p className="muted">正在读取资料…</p> : <Form label={resource ? '保存新版本' : '添加资料'} action={async (form) => {
      const file = form.get('file') as File | null;
      const name = value(form, 'name').trim() || file?.name;
      if (!name) throw new Error('请输入资料名称');
      if (format === 'file' && !file?.size) throw new Error('请选择要上传的文件');
      await submit({
        name, kind, expectedVersion: resource?.version,
        ...(format === 'file' && file ? { mime: file.type || 'application/octet-stream', base64: await fileData(file) }
          : { mime: resource && textLike(resource.mime, resource.name) ? resource.mime : 'text/markdown', text: value(form, 'content') }),
      });
    }}>
      <Field label="资料类型"><select value={kind} disabled={Boolean(resource)} onChange={(event) => {
        const selected = event.target.value as typeof kind;
        setKind(selected);
        if (selected === 'memory') setFormat('text');
      }}><option value="file">资料</option><option value="memory">群记忆</option></select></Field>
      {kind === 'file' && <Field label="内容来源"><select value={format} onChange={(event) => setFormat(event.target.value as typeof format)}>
        <option value="text">编写文本</option><option value="file">上传文件</option></select></Field>}
      <Field label="资料名称"><input name="name" defaultValue={resource?.name} required={format === 'text'} maxLength={100} /></Field>
      {format === 'text' ? <Field label="正文"><textarea name="content" defaultValue={original} rows={12} /></Field>
        : <Field label="文件" note="单个文件最大 5 MB。"><input name="file" type="file" required /></Field>}
    </Form>}
  </Drawer>;
}


const highlightTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export function highlightTaskStep(stepId: string) {
  const detail = document.getElementById(`task-step-${stepId}`);
  if (!detail) return;
  detail.focus({ preventScroll: true });
  detail.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const prevTimer = highlightTimers.get(detail);
  if (prevTimer) clearTimeout(prevTimer);
  detail.classList.remove('panel-step-highlight');
  void detail.offsetWidth;
  detail.classList.add('panel-step-highlight');
  highlightTimers.set(detail, setTimeout(() => {
    detail.classList.remove('panel-step-highlight');
    highlightTimers.delete(detail);
  }, 2200));
}

export function TaskPanel({ snapshot, plan, actor, token, changed, open, openAgent, canOpenAgent, onSelect, retry }: {
  snapshot: RoomSnapshot; plan?: Plan; actor: Person; token: string; changed: () => Promise<void>; open: (action: RoomAction) => void;
  openAgent?: (definitionId: string) => void; canOpenAgent?: (definitionId: string) => boolean;
  onSelect: (id: string | null) => void; retry: (stepId: string) => void;
}) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState<{ top: number; right: number } | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const deletePopoverRef = useRef<HTMLDivElement>(null);
  const { isBannerActive, dockToPanel, expandToBanner } = useTaskDagDock();

  useEffect(() => {
    if (!deleteConfirm) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (deletePopoverRef.current?.contains(target) || deleteTriggerRef.current?.contains(target)) return;
      setDeleteConfirm(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setDeleteConfirm(null);
    };
    const onScroll = () => setDeleteConfirm(null);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [deleteConfirm]);

  useEffect(() => { setDeleteConfirm(null); }, [plan?.id]);

  function openDeleteConfirm() {
    if (deleteConfirm) { setDeleteConfirm(null); return; }
    const rect = deleteTriggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const top = Math.max(12, rect.top - 10);
    const right = Math.min(Math.max(12, window.innerWidth - rect.right), window.innerWidth - 268);
    setDeleteConfirm({ top, right });
  }

  async function start(draft: Plan) {
    setError('');
    setStarting(true);
    try {
      await request(`/rooms/${snapshot.room.id}/plans/${draft.id}/start`, token, {
        method: 'POST', value: { version: draft.version },
      });
      await changed();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '启动失败');
      if (cause instanceof ApiError && cause.status === 409) await changed().catch(() => {});
    } finally {
      setStarting(false);
    }
  }

  async function changeTask(action: 'delete' | 'archive' | 'restore') {
    if (!plan || starting) return;
    setStarting(true);
    setError('');
    setDeleteConfirm(null);
    try {
      const path = `/rooms/${snapshot.room.id}/plans/${plan.id}`;
      await request(action === 'delete' ? path : path + '/archive', token, {
        method: action === 'delete' ? 'DELETE' : 'POST',
        value: { version: plan.version, ...(action !== 'delete' && { archived: action === 'archive' }) },
      });
      await changed();
      onSelect(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '任务更新失败');
      if (cause instanceof ApiError && cause.status === 409) await changed().catch(() => {});
    } finally { setStarting(false); }
  }

  if (!plan) {
    const current = snapshot.plans.filter((item) => !item.archivedAt);
    const archived = snapshot.plans.filter((item) => item.archivedAt);
    const renderCard = (item: Plan, isArchived = false) => {
      const done = item.steps.filter((step) => step.status === 'complete').length;
      return <button type="button" className={`task-list-card ${isArchived ? 'task-list-card-archived' : ''}`} key={item.id} onClick={() => onSelect(item.id)}>
        <span className="task-list-card-icon"><ClipboardList size={15} aria-hidden="true" /></span>
        <span className="task-list-card-body">
          <strong>{item.title}</strong>
          <small>{item.steps.length > 0 ? `${done}/${item.steps.length} 步已完成` : '暂无步骤'}</small>
        </span>
        <Status plan={item.status} />
      </button>;
    };
    return <div className="task-list-panel">
      <div className="section-header">
        <h3>任务计划 <small>{current.length}</small></h3>
      </div>
      {current.length === 0 ? <div className="side-empty">
        <ClipboardList size={20} />
        <p>在群聊里 @ 主 Agent 发起任务。</p>
      </div> : <div className="task-list-group">{current.map((item) => renderCard(item))}</div>}
      <details className="task-archive">
        <summary>
          <ChevronRight size={14} className="task-archive-chevron" aria-hidden="true" />
          <Archive size={13} className="task-archive-icon" aria-hidden="true" />
          <span>已归档</span>
          <small className="task-archive-count">{archived.length}</small>
        </summary>
        {archived.length ? <div className="task-archive-list">{archived.map((item) => renderCard(item, true))}</div>
          : <p className="task-archive-empty">暂无归档任务</p>}
      </details>
    </div>;
  }
  const missingRoles = [...new Set(plan.steps.flatMap((step) => step.reviewRoles?.filter((role) =>
    !role.memberIds.length).map((role) => role.name) ?? []))];
  const pinnedInBanner = isBannerActive(plan.id);
  const completedCount = plan.steps.filter((step) => step.status === 'complete').length;
  return <div className="task-detail">
    <button type="button" className="nav-back side-back" onClick={() => onSelect(null)}>
      <ArrowLeft size={14} aria-hidden="true" />
      <span>返回任务列表</span>
    </button>
    <section className="task-overview" aria-label="任务概览">
      <div className="task-overview-head">
        <h3>{plan.title}</h3>
        <div className="task-overview-badges">
          <Status plan={plan.status} />
          {plan.archivedAt && <span className="task-archived-tag">已归档</span>}
        </div>
      </div>
      {plan.goal && <p className="plan-goal">{plan.goal}</p>}
      {Boolean(plan.workflows?.length) && <div className="task-overview-meta">
        <span className="task-overview-meta-label">领域流程</span>
        <span className="task-overview-meta-value">
          {plan.workflows?.map(({ name, version }) => `${name} v${version}`).join('、')}
        </span>
      </div>}
      {plan.steps.length > 0 && (pinnedInBanner ? <div className="task-dag-pinned-notice">
        <span>流程轨道图已在聊天顶部展开</span>
        <button type="button" className="task-dag-toggle" onClick={() => dockToPanel(plan.id)}>
          <Minimize2 size={11} /><span>收回</span>
        </button>
      </div> : <TaskDag steps={plan.steps} agents={snapshot.agents} members={snapshot.members}
        onExpand={plan.status === 'active' ? () => expandToBanner(plan.id) : undefined}
        onStep={(step) => highlightTaskStep(step.id)} />)}
      <div className="task-overview-actions">
        <button type="button" className="button secondary small" onClick={() => open({
          kind: 'task-memory', planId: plan.id, title: plan.title + ' · 任务记忆',
        })}><Brain size={14} />任务记忆</button>
        {plan.status === 'draft' && <button ref={deleteTriggerRef} type="button" className="button secondary small task-delete-btn"
          disabled={starting} aria-expanded={Boolean(deleteConfirm)} onClick={openDeleteConfirm}>
          <Trash2 size={13} />删除草稿
        </button>}
        {plan.status === 'complete' && <button type="button" className="button secondary small" disabled={starting}
          onClick={() => void changeTask(plan.archivedAt ? 'restore' : 'archive')}>
          {plan.archivedAt ? <><RotateCcw size={13} />取消归档</> : <><Archive size={13} />归档任务</>}
        </button>}
        {plan.status === 'draft' && <button className="button primary small task-start-button" disabled={starting || missingRoles.length > 0} onClick={() => void start(plan)}>
          {starting ? '正在启动…' : '开始执行'}
        </button>}
      </div>
      {deleteConfirm && createPortal(
        <div ref={deletePopoverRef} className="task-confirm-popover" role="dialog" aria-label="确认删除草稿"
          style={{ top: deleteConfirm.top, right: deleteConfirm.right }}>
          <div className="task-confirm-head">
            <Trash2 size={14} aria-hidden="true" />
            <strong>删除草稿？</strong>
          </div>
          <p className="task-confirm-desc">将永久删除「{plan.title}」，群聊中的历史消息会保留但不再关联该草案。</p>
          <div className="review-confirm-actions">
            <button type="button" className="button secondary small" disabled={starting} onClick={() => setDeleteConfirm(null)}>取消</button>
            <button type="button" className="button small review-btn-reject" disabled={starting} onClick={() => void changeTask('delete')}>
              {starting ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>,
        document.body,
      )}
      {missingRoles.length > 0 && <p className="role-impact">「{missingRoles.join('、')}」待分配。请前往「成员 → 群角色」绑定成员。</p>}
      {plan.status === 'draft' && <p className="plan-edit-hint">需要调整时，回复群聊中的计划消息，告诉主 Agent 怎么改。</p>}
    </section>
    <FormError error={error} />
    {plan.steps.length > 0 && <section className="task-steps-section" aria-label="执行阶段">
      <div className="task-steps-header">
        <h4>执行阶段</h4>
        <span className="task-steps-count">{completedCount}/{plan.steps.length} 已完成</span>
      </div>
      <div className="task-steps">
        {plan.steps.map((step, index) => {
          const agent = snapshot.agents.find((member) => member.id === step.agentId);
          const reviewerIds = reviewMembers(step);
          const reviewers = reviewLabels(step, snapshot.members);
          const confirmed = step.reviews.filter((review) => reviewerIds.includes(review.reviewerId) && review.decision === 'approve'
            && review.attempt === step.attempt && review.artifactVersion === step.artifactVersion);
          const canReview = step.status === 'review' && reviewerIds.includes(actor.id)
            && !confirmed.some(({ reviewerId }) => reviewerId === actor.id);
          const deps = plan.steps.filter((item) => step.dependsOn.includes(item.key));
          const canRetry = step.status === 'failed' || step.status === 'cancelled';
          const runnerId = step.runnerId ?? (step.attempt === 0 && agent?.execution?.mode === 'runner' ? agent.execution.runnerId : null);
          const hasActions = canReview || canRetry || step.attempt > 0;
          const order = String(index + 1).padStart(2, '0');
          return <article className={`panel-step panel-step-${step.status}`} id={`task-step-${step.id}`} tabIndex={-1} key={step.id}>
            <div className="step-card-head">
              <div className="step-card-title-group">
                <span className="step-index" aria-hidden="true">{order}</span>
                <strong className="step-title">{step.title}</strong>
              </div>
              <Status step={step.status} />
            </div>
            <dl className="step-meta">
              <div className="step-meta-row">
                <dt>执行</dt>
                <dd className="step-meta-agent">
                  <Bot size={12} className={agent?.role === 'lead' ? 'step-agent-lead' : 'step-agent-worker'} aria-hidden="true" />
                  {agent ? (openAgent && canOpenAgent?.(agent.definitionId)
                    ? <button type="button" className="step-agent-link" onClick={() => openAgent(agent.definitionId)}>{agent.name}</button>
                    : <span>{agent.name}</span>) : <span>待分配</span>}
                  {step.attempt > 0 && <span className="step-attempt-tag">第 {step.attempt} 次</span>}
                </dd>
              </div>
              {runnerId && <div className="step-meta-row">
                <dt>执行器</dt>
                <dd><code>{runnerId}</code>
                  {['queued', 'running', 'pending', 'draft'].includes(step.status) &&
                    <RunnerBadge id={runnerId} queued={step.status === 'queued'} />}
                </dd>
              </div>}
              {deps.length > 0 && <div className="step-meta-row">
                <dt>依赖</dt>
                <dd>{deps.map((dep) => dep.title).join('、')}</dd>
              </div>}
              {step.requiresReview && <div className="step-meta-row">
                <dt>确认</dt>
                <dd>
                  <span>{reviewers.join('、') || '待指定'}</span>
                  {step.status === 'review' && reviewerIds.length > 1 && <span className="step-review-progress">
                    · {confirmed.length}/{reviewerIds.length} 已确认
                  </span>}
                </dd>
              </div>}
            </dl>
            {step.artifactId && <button className="step-artifact" onClick={() => open({
              kind: 'resource', resourceId: step.artifactId!, version: step.artifactVersion ?? undefined,
            })}>
              <FileText size={14} className="step-artifact-icon" aria-hidden="true" />
              <span className="step-artifact-label">查看产物</span>
              {step.artifactVersion != null && <span className="version-tag">v{step.artifactVersion}</span>}
              <ArrowUpRight size={13} className="step-artifact-arrow" aria-hidden="true" />
            </button>}
            {step.reviews.length > 0 && <details className="step-reviews"><summary>审核记录 · {step.reviews.length}</summary>
              {step.reviews.map((review) => <p key={review.id} className="step-review-item">
                <span>{review.reviewerName}</span>
                <span className="version-tag">v{review.artifactVersion}</span>
                <span className={review.decision === 'approve' ? 'step-review-approve' : 'step-review-reject'}>{review.decision === 'approve' ? '通过' : '打回'}</span>
                {review.feedback && <span className="step-review-feedback">{review.feedback}</span>}
              </p>)}
            </details>}
            {step.error && <p className="error step-error">{step.error}</p>}
            {hasActions && <div className="step-actions">
              {canReview && <button className="button primary small" onClick={() => open({ kind: 'review', step })}><ClipboardCheck size={13} />审核产物</button>}
              {canRetry && <button className="button secondary small" onClick={() => retry(step.id)}><RotateCcw size={13} />重试步骤</button>}
              {step.attempt > 0 && <button className="step-log-button" onClick={() => open({ kind: 'logs', stepId: step.id })}><Activity size={13} />执行日志</button>}
            </div>}
          </article>;
        })}
      </div>
    </section>}
  </div>;
}

export function ResourcePanel({ snapshot, open }: { snapshot: RoomSnapshot; open: (action: RoomAction) => void }) {
  const agentNames = new Set(snapshot.agents.map((agent) => agent.name));
  const memberNames = new Set(snapshot.members.map((member) => member.name));
  return <>
    <div className="section-header"><h3>共享资料</h3><button className="icon-button" aria-label="添加资料" onClick={() => open({ kind: 'resource-edit' })}><Plus size={17} /></button></div>
    {snapshot.resources.length === 0 && <div className="side-empty"><FolderOpen size={20} /><p>还没有群资料</p>
      <button className="text-button" onClick={() => open({ kind: 'resource-edit' })}>添加资料</button></div>}
    {snapshot.resources.map((item) => {
      const format = detectResourceFormat(item.name, item.mime);
      const isAgent = isAgentAuthor(item.authorName, item.kind, agentNames, memberNames);
      return <button className="panel-row" key={item.id} onClick={() => open({ kind: 'resource', resourceId: item.id })}>
        <ResourceFormatIcon format={format.kind} size={17} />
        <span>
          <strong>{item.name}</strong>
          <small className="resource-row-meta">
            {item.authorName && <span className="resource-row-author">
              {isAgent && <Bot size={11} className="resource-row-bot" aria-hidden="true" />}
              <span>{item.authorName}</span>
            </span>}
            <span>{formatShortTime(item.updatedAt)}</span>
          </small>
        </span>
        <span className="version-tag">v{item.version}</span>
      </button>;
    })}
  </>;
}
