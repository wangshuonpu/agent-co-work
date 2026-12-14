import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Activity, AlertCircle, ArrowDown, ArrowLeft, ArrowUp, ArrowUpRight, AtSign, CheckCircle2, ChevronRight, ClipboardList, FolderOpen, Hash, ListChecks, LoaderCircle,
  MessageSquare, Paperclip, Plus, Reply, RotateCcw, ShieldCheck, Trash2, Users, X, XCircle,
} from 'lucide-react';
import type { AttachmentInput, ChatJob, LiveReply, Message, Person, Plan, Room, RoomAgent, RoomSnapshot, Step, StepActivity } from '../shared/contracts.js';
import { ALL_MEMBERS, pendingReviewers, stepArtifactName } from '../shared/contracts.js';
import { AgentReply } from './agent-reply.js';
import { chatTimeline } from './chat-timeline.js';
import { request } from './client.js';
import { LibraryDrawer } from './file-library.js';
import { PlatformBadge, RunnerBadge } from './runner-status.js';
import { runDuration } from './logs.js';
import { Avatar, day, FormError, roleName, Status, time } from './ui.js';
import { ResourcePanel, TaskPanel, type RoomAction } from './workspace.js';

export type SideTab = 'members' | 'tasks' | 'resources';
const stepActivityLabels: Record<StepActivity, string> = {
  waiting: '等待模型响应', processing: '模型正在处理', reading: '正在读取共享资料',
  read: '已读取共享资料，等待模型继续', read_failed: '资料读取失败，等待模型继续',
  retrying: '正在重试模型请求', writing: '正在生成产物',
};

function AgentActivity({ label, loading }: { label: string; loading: boolean }) {
  return <small className="agent-activity" role="status">
    {loading && <LoaderCircle aria-hidden="true" className="agent-activity-spinner" size={13} />}
    {label}
  </small>;
}

function LiveStepCard({ plan, step, writingArtifact, showTask }: {
  plan: Plan; step: Step; writingArtifact: boolean; showTask: () => void;
}) {
  const stepIndex = plan.steps.findIndex((item) => item.id === step.id);
  const order = stepIndex >= 0 ? `${String(stepIndex + 1).padStart(2, '0')}/${String(plan.steps.length).padStart(2, '0')}` : null;
  const artifactName = stepArtifactName(step.title);
  return <button type="button" className="live-step-card" onClick={showTask} aria-label={`正在执行 ${step.title}，查看任务`}>
    <span className="live-step-body">
      <span className="live-step-kicker">
        <ListChecks size={12} aria-hidden="true" />
        <span className="live-step-plan">{plan.title}</span>
        {order && <span className="live-step-order">{order}</span>}
      </span>
      <strong className="live-step-title">{step.title}</strong>
      {writingArtifact && <span className="live-step-writing" role="status">
        <LoaderCircle size={12} className="agent-activity-spinner" aria-hidden="true" />
        <span>正在写入产物 · {artifactName}</span>
      </span>}
    </span>
    <ChevronRight size={14} className="live-step-arrow" aria-hidden="true" />
  </button>;
}

function TaskReviewCard({ step, plan, onReview }: { step: Step; plan?: Plan; onReview: () => void }) {
  return <button type="button" className="task-review-card" onClick={onReview}>
    <span className="task-review-body">
      <span className="task-review-head">
        <span className="task-review-kicker"><ShieldCheck size={13} aria-hidden="true" />待你审核</span>
        {step.artifactVersion != null && <span className="version-tag">v{step.artifactVersion}</span>}
      </span>
      <strong className="task-review-title">{step.title}</strong>
      {plan && <small className="task-review-plan">所属任务 · {plan.title}</small>}
    </span>
    <span className="task-review-cta">
      <span>去审核</span>
      <ChevronRight size={14} aria-hidden="true" />
    </span>
  </button>;
}

function TaskProgressCard({ plan, onSelectPlan }: { plan: Plan; onSelectPlan: () => void }) {
  return <button type="button" className={`task-progress-card task-progress-${plan.status}`} onClick={onSelectPlan}>
    <span className="task-progress-icon" aria-hidden="true"><ListChecks size={12} /></span>
    <span className="task-progress-title">{plan.title}</span>
    <Status plan={plan.status} />
    <span className="task-progress-cta">
      <span>查看详情</span>
      <ChevronRight size={12} aria-hidden="true" />
    </span>
  </button>;
}

function TaskSystemNotice({ message, plan, onSelectPlan }: {
  message: Message; plan?: Plan; onSelectPlan?: () => void;
}) {
  const marker = '\n\n已生成的草稿\n';
  const markerIndex = message.text.indexOf(marker);
  const summary = markerIndex >= 0 ? message.text.slice(0, markerIndex) : message.text;
  const draftPreview = markerIndex >= 0 ? message.text.slice(markerIndex + marker.length) : '';
  const tone = summary.includes('所有步骤已完成') ? 'complete'
    : summary.includes('未完成') ? 'failed'
      : summary.includes('已取消') ? 'cancelled'
        : summary.includes('删除了草稿') || !plan ? 'deleted' : 'info';
  const badge = tone === 'complete' ? '任务完成'
    : tone === 'failed' ? '执行失败'
      : tone === 'cancelled' ? '已取消'
        : tone === 'deleted' ? '草稿已删' : message.authorName;
  const Icon = tone === 'complete' ? CheckCircle2
    : tone === 'failed' ? AlertCircle
      : tone === 'cancelled' ? XCircle
        : tone === 'deleted' ? Trash2 : ListChecks;
  return <div className={`task-system-banner task-system-${tone}`}>
    <div className="task-system-main">
      <span className="task-system-body">
        <span className="task-system-head">
          <span className="task-system-badge"><Icon size={12} aria-hidden="true" />{badge}</span>
          <strong className="task-system-text">{summary}</strong>
        </span>
        <span className="task-system-sub">
          {plan && <>
            <span className="task-abstract-track" aria-hidden="true">
              <i className="task-abstract-seg task-abstract-seg-1" />
              <i className="task-abstract-seg task-abstract-seg-2" />
              <i className="task-abstract-seg task-abstract-seg-3" />
            </span>
            <small className="task-system-steps">{plan.steps.length} 个步骤</small>
          </>}
          <time className="task-system-time" dateTime={message.createdAt}>{time(message.createdAt)}</time>
        </span>
      </span>
      {plan && onSelectPlan && <span className="task-system-right">
        <Status plan={plan.status} />
        <button type="button" className="task-system-cta" onClick={onSelectPlan}>
          <span>查看详情</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </span>}
    </div>
    {draftPreview && <details className="task-system-draft">
      <summary>查看已生成的草稿</summary>
      <pre>{draftPreview}</pre>
    </details>}
  </div>;
}

function RecentExecution({ reply }: { reply?: LiveReply }) {
  if (!reply?.lastTool && reply?.modelStopReason !== 'max_tokens') return null;
  const tool = reply?.lastTool;
  return <div className="muted">
    {tool && <small>最近一次工具调用 · {tool.name} · {tool.status === 'succeeded' ? '已成功' : '已失败'}
      {tool.error && ` · ${tool.error}`}</small>}
    {reply?.modelStopReason === 'max_tokens' && <div><small>上一轮达到模型输出上限</small></div>}
  </div>;
}

export function RoomChat({ snapshot, actor, membership, token, live, unreadMention, onMarkRead, open, selectPlan, changed, error: saveError }: {
  snapshot: RoomSnapshot; actor: Person; membership: string; token: string; live: Record<string, LiveReply>; changed: () => Promise<void>;
  unreadMention?: { messageId: string; count: number } | null; onMarkRead?: (seq?: number) => void;
  open: (action: RoomAction) => void; selectPlan: (planId: string) => void; error: (error: string) => void;
}) {
  const { room, agents, chatJobs, plans } = snapshot;
  const [reply, setReply] = useState<Message | null>(null);
  const [targetId, setTargetId] = useState<string | null>(null);
  const target = agents.find((agent) => agent.id === targetId) ?? null;
  const setTarget = (agent: RoomAgent | null) => setTargetId(agent?.id ?? null);
  const [older, setOlder] = useState<Message[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [away, setAway] = useState(false);
  const [cancellingStep, setCancellingStep] = useState<string | null>(null);
  const [expandedReplies, setExpandedReplies] = useState<Set<string>>(() => new Set());
  const [mentionJump, setMentionJump] = useState<{ messageId: string; count: number } | null>(() => (
    unreadMention ? { messageId: unreadMention.messageId, count: unreadMention.count } : null
  ));
  const [flashMessageId, setFlashMessageId] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLTextAreaElement>(null);
  const shouldScroll = useRef(true);
  const restore = useRef<{ top: number; height: number } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMarkedSeq = useRef(0);
  const lastSeenSeq = useRef(snapshot.messages.at(-1)?.seq ?? 0);
  const initialMentionChecked = useRef(false);
  const messages = useMemo(() => {
    const all = new Map<number, Message>();
    for (const message of [...older, ...snapshot.messages]) all.set(message.seq, message);
    return [...all.values()].sort((a, b) => a.seq - b.seq);
  }, [older, snapshot.messages]);
  const timeline = useMemo(() => chatTimeline(messages, chatJobs), [messages, chatJobs]);
  const jobStatuses = chatJobs.map(({ id, status }) => `${id}:${status}`).join(',');
  const runningSteps = plans.flatMap((plan) => plan.steps.filter((step) => step.status === 'running').map((step) => ({ plan, step })));
  const stepReplies = new Map(Object.values(live).filter((reply) => reply.stepId)
    .map((reply) => [`${reply.stepId}:${reply.attempt}`, reply]));
  const running = chatJobs.some((job) => job.status === 'running');
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
  }, []);
  const visibleProgress = Object.values(live).map((item) =>
    [item.stepId ? Boolean(item.text) : item.text.length, item.activity, item.lastTool?.status, item.modelStopReason].join(':')).join(',');
  const lastMessage = messages.at(-1)?.seq;
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    if (restore.current) {
      element.scrollTop = restore.current.top + element.scrollHeight - restore.current.height;
      restore.current = null;
      return;
    }
    if (shouldScroll.current) element.scrollTop = element.scrollHeight;
  }, [lastMessage, visibleProgress, jobStatuses, older.length, runningSteps.length]);

  function triggerFlash(messageId: string) {
    setFlashMessageId(messageId);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => {
      setFlashMessageId((current) => (current === messageId ? null : current));
      flashTimer.current = null;
    }, 2200);
  }

  useEffect(() => {
    if (!lastMessage || away) return;
    if (lastMessage <= lastMarkedSeq.current) return;
    lastMarkedSeq.current = lastMessage;
    onMarkRead?.(lastMessage);
  }, [lastMessage, away, onMarkRead]);

  useEffect(() => {
    if (initialMentionChecked.current || !mentionJump) return;
    initialMentionChecked.current = true;
    const container = scroll.current;
    const targetElement = document.getElementById(`message-${mentionJump.messageId}`);
    if (container && targetElement) {
      const containerRect = container.getBoundingClientRect();
      const targetRect = targetElement.getBoundingClientRect();
      const inView = targetRect.top >= containerRect.top && targetRect.bottom <= containerRect.bottom + 24;
      if (inView) {
        triggerFlash(mentionJump.messageId);
        setMentionJump(null);
      }
    }
  }, [mentionJump, messages.length]);

  useEffect(() => {
    if (!lastMessage || lastMessage <= lastSeenSeq.current) return;
    const newlyMentioned = messages.filter((message) => (
      message.seq > lastSeenSeq.current
      && !(message.authorType === 'person' && message.authorId === actor.id)
      && (message.mentionIds?.includes(actor.id) || message.reviewRequest?.reviewerIds.includes(actor.id))
    ));
    lastSeenSeq.current = lastMessage;
    if (newlyMentioned.length && away) {
      const latest = newlyMentioned[newlyMentioned.length - 1];
      setMentionJump((current) => ({ messageId: latest.id, count: (current?.count ?? 0) + newlyMentioned.length }));
    }
  }, [lastMessage, messages, actor.id, away]);

  function jumpToMention() {
    if (!mentionJump) return;
    const targetId = mentionJump.messageId;
    const element = document.getElementById(`message-${targetId}`);
    if (element) {
      shouldScroll.current = false;
      element.scrollIntoView({ block: 'center', behavior: 'smooth' });
      triggerFlash(targetId);
    } else if (scroll.current) {
      scroll.current.scrollTop = 0;
    }
    setMentionJump(null);
    if (lastMessage && lastMessage > lastMarkedSeq.current) {
      lastMarkedSeq.current = lastMessage;
      onMarkRead?.(lastMessage);
    }
  }

  function updateScroll() {
    const element = scroll.current;
    if (!element) return;
    shouldScroll.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100;
    setAway(!shouldScroll.current);
  }

  async function fetchOlder() {
    if (!messages[0] || loading) return;
    setLoading(true);
    try {
      const previous = await request<Message[]>(`/rooms/${room.id}/messages?before=${messages[0].seq}`, token);
      if (previous.length && scroll.current) restore.current = { top: scroll.current.scrollTop, height: scroll.current.scrollHeight };
      setOlder((current) => [...previous, ...current]);
      setHasMore(previous.length === 120);
    } catch (error) {
      saveError(error instanceof Error ? error.message : '历史消息读取失败');
    } finally {
      setLoading(false);
    }
  }

  async function send(input: OutgoingMessage) {
    await request(`/rooms/${room.id}/messages`, token, {
      method: 'POST', value: { ...input, replyId: reply?.id ?? null },
    });
    shouldScroll.current = true;
    setReply(null);
    setTarget(null);
    void changed().catch(() => {});
  }

  async function cancelStep(stepId: string, attempt: number) {
    setCancellingStep(stepId);
    try {
      await request(`/rooms/${room.id}/steps/${stepId}/cancel`, token, { method: 'POST', value: { attempt } });
      await changed();
    } catch (error) {
      saveError(error instanceof Error ? error.message : '取消执行失败');
    } finally {
      setCancellingStep(null);
    }
  }

  function renderReply(key: string, text: string) {
    const expanded = expandedReplies.has(key);
    return <AgentReply text={text} expanded={expanded} onToggle={() => {
      if (!expanded) {
        shouldScroll.current = false;
        setAway(true);
      }
      setExpandedReplies((current) => {
        const next = new Set(current);
        if (expanded) next.delete(key);
        else next.add(key);
        return next;
      });
    }} />;
  }

  function renderChatJob(job: ChatJob, key: string) {
    const agent = agents.find((item) => item.id === job.agentId);
    const failed = job.status === 'failed';
    const partial = live[job.id]?.text;
    const elapsed = job.startedAt ? runDuration(clock - Date.parse(job.startedAt)) : null;
    const reading = job.phase === 'tool_started';
    const retrying = job.phase === 'api_retry';
    const initializing = job.phase === 'started' || job.phase === 'request';
    const betweenTurns = job.phase === 'tool_complete' || job.phase === 'tool_failed' || job.phase === 'tool_result_received';
    const replying = Boolean(partial) && !reading && !retrying && !betweenTurns;
    const phase = job.status === 'queued' ? (job.runnerId ? '等待本地设备 ' + job.runnerId : '排队中') : retrying ? '正在重试模型请求' : reading ? '正在调用工具'
      : replying ? '正在回复' : initializing ? '正在初始化运行时' : '等待模型响应';
    return <div key={key}><article className={`message live-message message-agent ${agent ? `message-agent-${agent.role}` : ''}`}>
      <Avatar name={agent?.name ?? ''} agent role={agent?.role} /><div className="message-content">
        <div className="message-meta"><strong>{agent?.name}</strong>
          {failed ? <small className="reply-failure-tag" role="status">{job.runStatus === 'timeout' || job.error?.includes('超时') ? '回复超时' : '回复失败'}</small>
            : job.status === 'queued' && job.runnerId ? <RunnerBadge id={job.runnerId} queued />
            : <AgentActivity label={phase} loading={job.status === 'running' && !reading && !replying} />}
          {!failed && elapsed && <small className="muted">已用 {elapsed}{job.timeoutMs != null && ` / ${runDuration(job.timeoutMs)}`}</small>}
          {job.runId && <button className="icon-button agent-log-button" title="查看日志" aria-label="查看日志" onClick={() => open({ kind: 'logs', runId: job.runId! })}><Activity size={14} /></button>}
        </div>
        {failed ? <>
          <div className="reply-failure-bubble">
            <AlertCircle size={15} className="reply-failure-icon" aria-hidden="true" />
            <p className="reply-failure-text">{job.error || (job.runStatus === 'timeout' ? '模型响应超时，请稍后重试。' : '本次回复未能完成，请重试。')}</p>
          </div>
          <div className="message-actions">
            <button className="icon-button reply-retry-button" title="重试" aria-label="重试" onClick={() => void request(`/rooms/${room.id}/chat-jobs/${job.id}/retry`, token, { method: 'POST' })
              .then(changed).catch((error: Error) => saveError(error.message))}><RotateCcw size={14} /></button>
          </div>
        </> : <>
          <RecentExecution reply={live[job.id]} />
          {partial && renderReply(key, partial)}
        </>}
      </div>
    </article></div>;
  }

  return <>
    <div className="chat-scroll" ref={scroll} onScroll={updateScroll}>
      <div className="chat-content">
        {snapshot.messages.length === 120 && hasMore && <div className="history">
          <button className="text-button" onClick={() => void fetchOlder()} disabled={loading}>{loading ? '读取中…' : '加载更早的消息'}</button>
        </div>}
        {messages.length === 0 && <div className="room-empty">
          <div className="empty-symbol"><MessageSquare size={25} strokeWidth={1.5} /></div>
          <h2>{room.name}</h2><p>发送第一条消息，或 @ Agent 开始协作。</p>
          <div className="room-empty-actions">
            {agents.filter((agent) => agent.role === 'lead').map((agent) => <button className="button secondary" key={agent.id}
              onClick={() => { setTarget(agent); content.current?.focus(); }}><AtSign size={16} />{agent.name}</button>)}
          </div>
        </div>}
        <div className="timeline" aria-label="群聊消息">
          {timeline.map((row) => {
            if (row.job) return renderChatJob(row.job, row.key);
            const { key, message, index } = row;
            const targetAgent = agents.find((agent) => agent.id === message.targetId);
            const reference = messages.find((item) => item.id === message.replyId);
            const plan = plans.find((item) => item.id === message.planId);
            const review = message.reviewRequest;
            const reviewStep = review && plan?.steps.find((step) =>
              step.id === review.stepId && step.attempt === review.attempt && step.artifactVersion === review.artifactVersion);
            const canReview = review?.reviewerIds.includes(actor.id) && reviewStep && pendingReviewers(reviewStep).includes(actor.id);
            const isSelf = message.authorType === 'person' && message.authorId === actor.id;
            const isAgent = message.authorType === 'agent';
            const isSystem = message.authorType === 'system';
            const isTaskSystem = isSystem && (message.authorName === '任务进度' || Boolean(message.planId));
            const authorAgent = isAgent ? agents.find((agent) => agent.id === message.authorId) : undefined;
            const mentionsMe = !isSelf && Boolean(message.mentionIds?.includes(actor.id) || review?.reviewerIds.includes(actor.id));
            const newDay = index === 0 || day(messages[index - 1].createdAt) !== day(message.createdAt);
            return <div key={key}>
              {newDay && <div className="day-divider"><span />{day(message.createdAt)}<span /></div>}
              <article id={`message-${message.id}`} className={`message ${isSystem ? 'message-system' : ''} ${isTaskSystem ? 'message-system-task' : ''} ${isSelf ? 'message-self' : ''} ${isAgent ? 'message-agent' : ''} ${authorAgent ? `message-agent-${authorAgent.role}` : ''} ${mentionsMe ? 'message-mentions-me' : ''} ${flashMessageId === message.id ? 'message-mention-flash' : ''}`}>
                {isTaskSystem ? <TaskSystemNotice message={message} plan={plan} onSelectPlan={plan ? () => selectPlan(plan.id) : undefined} /> : <>
                  {!isSystem && <Avatar name={message.authorName} agent={isAgent} role={authorAgent?.role} />}
                  <div className="message-content">
                    <div className="message-meta">
                      <strong>{message.authorName}</strong>
                      {isSelf && <small className="role-tag role-tag-self">你</small>}
                      {isAgent && <small className={`role-tag ${authorAgent ? `role-tag-${authorAgent.role}` : ''}`}>{authorAgent?.role === 'lead' ? '主 Agent' : authorAgent?.role === 'worker' ? '子 Agent' : 'Agent'}</small>}
                      <time dateTime={message.createdAt}>{time(message.createdAt)}</time>
                    </div>
                    {message.replyId && <button className="quote" onClick={() => {
                      document.getElementById(`message-${message.replyId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    }}>{reference ? <>{reference.authorName} · {reference.text || reference.attachments?.[0]?.name}</> : '引用了一条历史消息'}</button>}
                    {targetAgent && <span className="mention-chip">@{targetAgent.name}</span>}
                    {review && <div className="review-mentions">
                      {review.reviewerIds.map((id) => <span className="mention-chip" key={id}>
                        @{snapshot.members.find((person) => person.id === id)?.name ?? reviewStep?.reviews.find((entry) => entry.reviewerId === id)?.reviewerName ?? '已离群成员'}
                      </span>)}
                    </div>}
                    {isAgent ? renderReply(key, message.text) : message.text && <div className="message-text">{message.text}</div>}
                    {message.attachments?.map((file) => {
                      const available = snapshot.resources.some((item) => item.id === file.id);
                      return <button className="chat-file" key={file.id} disabled={!available}
                        onClick={() => open({ kind: 'resource', resourceId: file.id, version: file.version })}>
                        <Paperclip size={15} /><span>{file.name}</span><small>{available ? `v${file.version}` : '已删除'}</small>
                      </button>;
                    })}
                    {message.planId && !plan && !message.reviewRequest && <small className="muted">任务已删除</small>}
                    {canReview ? <TaskReviewCard step={reviewStep} plan={plan} onReview={() => open({ kind: 'review', step: reviewStep })} />
                      : plan && <TaskProgressCard plan={plan} onSelectPlan={() => selectPlan(plan.id)} />}
                    {!isSystem && <div className="message-actions">
                      <button className="icon-button reply-button" title="回复消息" aria-label={`回复 ${message.authorName}`}
                        onClick={() => {
                          setReply(message);
                          if (plan?.status === 'draft') setTarget(agents.find((agent) => agent.role === 'lead') ?? null);
                          content.current?.focus();
                        }}><Reply size={14} /></button>
                    </div>}
                  </div>
                </>}
              </article>
            </div>;
          })}
        </div>
        {runningSteps.map(({ plan, step }) => {
          const agent = agents.find(({ id }) => id === step.agentId);
          const reply = stepReplies.get(`${step.id}:${step.attempt}`);
          const activity = reply?.activity ?? 'waiting';
          const writingArtifact = activity === 'writing' || Boolean(reply?.text);
          return <article className={`message live-message message-agent ${agent ? `message-agent-${agent.role}` : ''}`} key={step.id}>
            <Avatar name={agent?.name ?? ''} agent role={agent?.role} /><div className="message-content">
              <div className="message-meta"><strong>{agent?.name}</strong>
                {activity !== 'writing' && <AgentActivity label={stepActivityLabels[activity]} loading={activity !== 'reading'} />}
                <button className="icon-button agent-log-button" title="查看日志" aria-label="查看日志" onClick={() => open({ kind: 'logs', stepId: step.id })}><Activity size={14} /></button>
                <button className="text-button" disabled={cancellingStep !== null}
                  onClick={() => void cancelStep(step.id, step.attempt)}>{cancellingStep === step.id ? '正在取消…' : '取消执行'}</button>
              </div>
              <LiveStepCard plan={plan} step={step} writingArtifact={writingArtifact} showTask={() => selectPlan(plan.id)} />
              <RecentExecution reply={reply} />
            </div>
          </article>;
        })}
      </div>
    </div>
    <div className="composer-wrap">
      {(mentionJump || away) && <div className="chat-floating-actions">
        {mentionJump && <button type="button" className="button mention-jump-button" onClick={jumpToMention}>
          <AtSign size={14} />{mentionJump.count > 1 ? `有人@我 (${mentionJump.count})` : '有人@我'}
        </button>}
        {away && <button type="button" className="button secondary latest-button" onClick={() => {
          if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
        }}><ArrowDown size={15} />最新消息</button>}
      </div>}
      <Composer membership={membership} agents={agents} members={snapshot.members} actorId={actor.id} target={target} setTarget={setTarget} reply={reply} clearReply={() => setReply(null)}
        content={content} send={send} token={token} room={room} addResource={() => open({ kind: 'resource-edit' })} />
    </div>
  </>;
}

type OutgoingMessage = { text: string; targetId: string | null; mentionIds: string[]; clientKey: string; attachments: AttachmentInput[] };

function Composer({ token, room, membership, agents, members, actorId, target, setTarget, reply, clearReply, content, send, addResource }: {
  agents: RoomAgent[]; members: Person[]; actorId: string; target: RoomAgent | null; setTarget: (target: RoomAgent | null) => void;
  reply: Message | null; clearReply: () => void; content: React.RefObject<HTMLTextAreaElement>;
  token: string; room: Room; membership: string; send: (input: OutgoingMessage) => Promise<void>; addResource: () => void;
}) {
  const [text, setText] = useState('');
  const [mentionedIds, setMentionedIds] = useState<string[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionsTyped, setMentionsTyped] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [picking, setPicking] = useState(false);
  const [attachments, setAttachments] = useState<{ file: AttachmentInput; name: string; localBytes: number }[]>([]);
  function attach(file: AttachmentInput, name: string, localBytes = 0) {
    setPicking(false);
    if ('id' in file && attachments.some((item) => 'id' in item.file && item.file.id === file.id)) {
      setError('已添加该文件，请先移除再选择其他版本');
      return;
    }
    const localSize = attachments.reduce((size, item) => size + item.localBytes, localBytes);
    if (localSize > 5 * 1024 * 1024) {
      setError('单条消息的本地附件合计不能超过 5 MB');
      return;
    }
    clientKey.current = null;
    setError('');
    setAttachments((items) => [...items, { file, name, localBytes }]);
  }
  const clientKey = useRef<string | null>(null);
  const at = /(?:^|\s)@([^\s@]*)$/.exec(text);
  const query = mentionsTyped ? (at?.[1] ?? '').toLocaleLowerCase() : '';
  const matchingAgents = agents.filter((agent) => agent.name.toLocaleLowerCase().includes(query));
  const matchingMembers = members.filter((member) => member.id !== actorId && member.name.toLocaleLowerCase().includes(query));
  const options: Array<{ kind: 'agent'; item: RoomAgent } | { kind: 'member'; item: Person }> = [
    ...matchingAgents.map((item) => ({ kind: 'agent' as const, item })),
    ...matchingMembers.map((item) => ({ kind: 'member' as const, item })),
  ];
  function chooseAgent(agent: RoomAgent) {
    setTarget(agent);
    if (mentionsTyped && at) setText(text.slice(0, at.index).trimEnd());
    setMentionsTyped(false);
    setMentionOpen(false);
    content.current?.focus();
  }
  function chooseMember(member: Person) {
    if (mentionsTyped && at) {
      const prefix = text.slice(0, at.index);
      const separator = prefix && !/\s$/.test(prefix) ? ' ' : '';
      setText(`${prefix}${separator}@${member.name} `);
    } else {
      const separator = text && !/\s$/.test(text) ? ' ' : '';
      setText(`${text}${separator}@${member.name} `);
    }
    setMentionedIds((current) => (current.includes(member.id) ? current : [...current, member.id]));
    setMentionsTyped(false);
    setMentionOpen(false);
    content.current?.focus();
  }
  function chooseOption(option: { kind: 'agent'; item: RoomAgent } | { kind: 'member'; item: Person }) {
    if (option.kind === 'agent') chooseAgent(option.item);
    else chooseMember(option.item);
  }
  useEffect(() => {
    if (!mentionOpen) return;
    setHighlight(0);
  }, [mentionOpen, query]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    let outgoing = text.trim();
    if ((!outgoing && !attachments.length) || busy) return;
    let agent = target;
    if (!agent) {
      const candidates = agents.filter((item) => outgoing.startsWith(`@${item.name} `));
      if (candidates.length === 1) {
        agent = candidates[0];
        outgoing = outgoing.slice(agent.name.length + 1).trimStart();
      }
    }
    if (!outgoing && !attachments.length) return;
    const activeMentionIds = mentionedIds.filter((personId) => {
      const member = members.find((item) => item.id === personId);
      return member ? outgoing.includes(`@${member.name}`) : false;
    });
    setBusy(true);
    setError('');
    try {
      clientKey.current ??= Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
      await send({ attachments: attachments.map(({ file }) => file), text: outgoing, targetId: agent?.id ?? null, mentionIds: activeMentionIds, clientKey: clientKey.current });
      clientKey.current = null;
      setText('');
      setAttachments([]);
      setMentionedIds([]);
      setMentionOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发送失败');
    } finally {
      setBusy(false);
      content.current?.focus();
    }
  }
  return <>
    {picking && <LibraryDrawer key={membership} token={token} room={room} attach={attach} close={() => setPicking(false)} />}
    <form className="composer" onSubmit={(event) => void submit(event)}>
    {reply && <div className="compose-context"><Reply size={15} /><span>回复 {reply.authorName} · {reply.text || reply.attachments?.[0]?.name}</span>
      <button type="button" className="icon-button" aria-label="取消引用" onClick={clearReply}><X size={15} /></button></div>}
    {target && <div className="compose-context target-context"><span className="mention-chip">@{target.name}</span>
      <button className="icon-button" type="button" aria-label="取消提及" onClick={() => setTarget(null)}><X size={15} /></button></div>}
    {attachments.length > 0 && <div className="compose-files">
      {attachments.map(({ file, name }, index) => <div className="compose-context" key={index}>
        <Paperclip size={14} /><span>{name}{'version' in file && ` · v${file.version}`} · 全群可见</span>
        <button className="icon-button" disabled={busy} type="button" aria-label={`移除附件 ${name}`} onClick={() => {
          clientKey.current = null; setError(''); setAttachments((items) => items.filter((_, i) => i !== index));
        }}><X size={14} /></button>
      </div>)}
    </div>}
    <textarea ref={content} aria-label="群聊消息" placeholder="发消息，输入 @ 提及成员或 Agent" rows={2}
      value={text} maxLength={12000} onChange={(event) => {
        const input = event.target.value;
        setText(input);
        clientKey.current = null;
        const typed = /(?:^|\s)@([^\s@]*)$/.test(input);
        setMentionsTyped(typed);
        setMentionOpen(typed);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') setMentionOpen(false);
        if (mentionOpen && options.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          setHighlight((current) => (current + delta + options.length) % options.length);
        } else if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          if (mentionOpen && options.length) chooseOption(options[highlight % options.length]);
          else void submit();
        }
      }} />
    {mentionOpen && <div className="mention-popover" aria-label="提及成员或 Agent">
      {!options.length && <small>未找到匹配的成员或 Agent</small>}
      {matchingAgents.length > 0 && <>
        <p>提及 Agent</p>
        {matchingAgents.map((agent, index) => <button key={agent.id} type="button" className={index === highlight ? 'selected' : ''}
          onMouseDown={(event) => event.preventDefault()} onClick={() => chooseAgent(agent)}>
          <Avatar name={agent.name} agent role={agent.role} /><span>{agent.name}</span><small className={`role-tag role-tag-${agent.role}`}>{agent.role === 'lead' ? '主 Agent' : '子 Agent'}</small>
        </button>)}
      </>}
      {matchingMembers.length > 0 && <>
        <p className={matchingAgents.length > 0 ? 'mention-popover-group' : undefined}>提及群成员</p>
        {matchingMembers.map((member, idx) => {
          const index = matchingAgents.length + idx;
          return <button key={member.id} type="button" className={index === highlight ? 'selected' : ''}
            onMouseDown={(event) => event.preventDefault()} onClick={() => chooseMember(member)}>
            <Avatar name={member.name} /><span>{member.name}</span><small className="role-tag">{roleName(member.role)}</small>
          </button>;
        })}
      </>}
    </div>}
    <div className="compose-tools">
      <button type="button" className="icon-button" title="提及成员或 Agent" aria-label="提及成员或 Agent" onClick={() => { setMentionsTyped(false); setMentionOpen(!mentionOpen); }}><AtSign size={18} /></button>
      <button type="button" className="icon-button" title="添加附件" aria-label="添加附件" disabled={busy || attachments.length >= 10}
        onClick={() => { setMentionOpen(false); setPicking(true); }}><Paperclip size={18} /></button>
      <button type="button" className="icon-button" title="添加群资料" aria-label="添加群资料" onClick={addResource}><FolderOpen size={18} /></button>
      <span className="compose-hint">Enter 发送 · Shift + Enter 换行</span>
      <button type="submit" className="send-button" title="发送消息" aria-label="发送消息" disabled={(!text.trim() && !attachments.length) || busy}><ArrowUp size={20} /></button>
    </div>
    <FormError error={error} />
    </form>
  </>;
}

export function RoomSidebar({ snapshot, person, token, changed, tab, selectTab, planId, selectPlan, open, invite, manageRoles, retry, close, openAgent, canOpenAgent }: {
  snapshot: RoomSnapshot; person: Person; token: string; changed: () => Promise<void>; tab: SideTab; selectTab: (tab: SideTab) => void; planId: string | null;
  selectPlan: (id: string | null) => void; open: (action: RoomAction) => void; invite: () => void; manageRoles: () => void; retry: (stepId: string) => void;
  close: () => void; openAgent: (definitionId: string) => void; canOpenAgent: (definitionId: string) => boolean;
}) {
  const [anchor, setHovered] = useState<{ agentId: string; top: number; right: number } | null>(null);
  const currentAgent = snapshot.agents.find((agent) => agent.id === anchor?.agentId);
  const hovered = anchor && currentAgent ? { ...anchor, agent: currentAgent } : null;
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reviewCount = snapshot.plans.flatMap((plan) => plan.steps).filter((step) => step.status === 'review').length;
  const tabs = [{ id: 'members', label: '成员', Icon: Users }, { id: 'tasks', label: '任务', Icon: ClipboardList },
    { id: 'resources', label: '资料', Icon: FolderOpen }] as const;

  const cancelClose = () => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => { setHovered(null); closeTimer.current = null; }, 140);
  };
  const showCard = (agent: RoomAgent, element: HTMLElement) => {
    cancelClose();
    const rect = element.getBoundingClientRect();
    const top = Math.min(Math.max(12, rect.top - 8), Math.max(12, window.innerHeight - 260));
    const right = Math.max(12, window.innerWidth - rect.left + 10);
    setHovered({ agentId: agent.id, top, right });
  };

  useEffect(() => () => cancelClose(), []);
  useEffect(() => { setHovered(null); }, [tab, snapshot.room.id]);

  return <aside className="room-sidebar" aria-label="群聊详情">
    <div className="mobile-side-heading"><button className="icon-button" onClick={close} aria-label="返回群聊"><ArrowLeft size={19} /></button>群聊详情</div>
    <nav className="panel-tabs" aria-label="群聊详情导航">
      {tabs.map(({ id, label, Icon }) => <button key={id} className={tab === id ? 'active' : ''} aria-pressed={tab === id} onClick={() => selectTab(id)}>
        <Icon size={15} />{label}{id === 'tasks' && reviewCount > 0 && <small>{reviewCount}</small>}
      </button>)}
    </nav>
    <div className="panel-content" onScroll={() => setHovered(null)}>
      {tab === 'members' && <>
        <div className="section-header"><h3>群成员 <small>{snapshot.members.length}</small></h3>
          <button className="icon-button" onClick={invite} aria-label="添加群成员"><Plus size={17} /></button></div>
        {snapshot.members.map((member) => {
          const roles = snapshot.roles.filter((role) => role.id !== ALL_MEMBERS && role.memberIds.includes(member.id))
            .map((role) => role.name).join(' · ');
          return <div className="member-row" key={member.id}>
            <Avatar name={member.name} /><span>{member.name}{person.id === member.id && '（你）'}
              {roles && <small title={roles}>{roles}</small>}</span><small>{member.id === snapshot.room.ownerId ? '群主' : roleName(member.role)}</small>
          </div>;
        })}
        <div className="section-header team-heading"><h3>群角色 <small>{snapshot.roles.length}</small></h3>
          <button className="text-button" onClick={manageRoles}>{snapshot.canManageRoles ? '管理' : '查看'}<ChevronRight size={14} /></button>
        </div>
        {snapshot.roles.map((role) => <button key={role.id} type="button" className="room-role-row" onClick={manageRoles}
          title={role.description || role.name}>
          <span>{role.name}</span><small>{role.memberIds.length ? role.memberIds.length + ' 人' : '待分配'}</small>
        </button>)}
        <div className="section-header team-heading"><h3>智能团队 <small>{snapshot.agents.length}</small></h3></div>
        <p className="team-version">{snapshot.room.teamName} · v{snapshot.room.teamVersion}</p>
        {snapshot.agents.map((agent) => <div
          className={`member-row agent-member agent-member-${agent.role}`}
          key={agent.id}
          tabIndex={0}
          onMouseEnter={(event) => showCard(agent, event.currentTarget)}
          onMouseLeave={scheduleClose}
          onFocus={(event) => showCard(agent, event.currentTarget)}
          onBlur={scheduleClose}
        >
          <Avatar name={agent.name} agent role={agent.role} />
          <span><span>{agent.name} <small className="muted">v{agent.version}</small></span>
            {agent.description && <small>{agent.description}</small>}
            {agent.execution?.mode === 'runner' ? <RunnerBadge id={agent.execution.runnerId} /> : <PlatformBadge />}</span>
          <small className={`role-tag role-tag-${agent.role}`}>{agent.role === 'lead' ? '主 Agent' : '子 Agent'}</small>
        </div>)}
      </>}
      {tab === 'tasks' && <TaskPanel key={planId ?? 'list'} snapshot={snapshot} actor={person} token={token} changed={changed}
        plan={snapshot.plans.find((plan) => plan.id === planId)}
        open={open} openAgent={openAgent} canOpenAgent={canOpenAgent} retry={retry} onSelect={selectPlan} />}
      {tab === 'resources' && <ResourcePanel snapshot={snapshot} open={open} />}
    </div>
    {hovered && <div
      className="agent-hover-card"
      style={{ top: hovered.top, right: hovered.right }}
      role="tooltip"
      onMouseEnter={cancelClose}
      onMouseLeave={scheduleClose}
    >
      <div className="agent-hover-head">
        <Avatar name={hovered.agent.name} agent role={hovered.agent.role} />
        <div className="agent-hover-title">
          <strong>{hovered.agent.name}</strong>
          <div className="agent-hover-badges">
            <span className={`role-tag role-tag-${hovered.agent.role}`}>{hovered.agent.role === 'lead' ? '主 Agent' : '子 Agent'}</span>
            <span className="version-tag">v{hovered.agent.version}</span>
          </div>
        </div>
      </div>
      <p className="agent-hover-desc">{hovered.agent.description || '暂未填写职责说明。'}</p>
      {hovered.agent.capabilities.length > 0 && <div className="agent-hover-tags">
        {hovered.agent.capabilities.map((tag) => <span className="agent-hover-tag" key={tag}>{tag}</span>)}
      </div>}
      <div className="agent-hover-meta">
        <span>模型 · {hovered.agent.model || '本机默认模型'}</span>
        {hovered.agent.execution?.mode === 'runner' ? <RunnerBadge id={hovered.agent.execution.runnerId} /> : <PlatformBadge label="平台云端" />}
      </div>
      {canOpenAgent(hovered.agent.definitionId) && <button type="button" className="agent-hover-link" onClick={() => {
        const id = hovered.agent.definitionId;
        setHovered(null);
        openAgent(id);
      }}>
        <span>前往 Agent 详情</span>
        <ArrowUpRight size={13} aria-hidden="true" />
      </button>}
    </div>}
    <footer className="side-note"><Hash size={13} />{snapshot.room.name}</footer>
  </aside>;
}
