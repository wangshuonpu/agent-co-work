import { createContext, useContext, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ClipboardList, Maximize2, Minimize2 } from 'lucide-react';
import type { Person, Plan, RoomAgent, Step } from '../shared/contracts.js';
import { reviewMembers } from '../shared/contracts.js';
import { planDepths } from '../shared/plan-graph.js';
import { Status } from './ui.js';
import './task-dag.css';

type TaskDagDockValue = {
  isBannerActive: (planId: string) => boolean;
  dockToPanel: (planId: string) => void;
  expandToBanner: (planId: string) => void;
};

export const TaskDagDockContext = createContext<TaskDagDockValue>({
  isBannerActive: () => false,
  dockToPanel: () => {},
  expandToBanner: () => {},
});

export function useTaskDagDock() {
  return useContext(TaskDagDockContext);
}

type ReviewPopoverState = {
  x: number;
  y: number;
  below: boolean;
  approved: boolean;
  reviewers: string[];
};

export function reviewLabels(step: Step, members: Person[]): string[] {
  const labels = reviewMembers(step).map((id) => {
    const name = members.find((member) => member.id === id)?.name
      ?? step.reviews.find((review) => review.reviewerId === id)?.reviewerName ?? '已离群成员';
    const roles = step.reviewRoles?.filter((role) => role.memberIds.includes(id)).map((role) => role.name);
    return roles?.length ? name + '（' + roles.join('、') + '）' : name;
  });
  for (const role of step.reviewRoles ?? []) if (!role.memberIds.length) labels.push(role.name + '（待分配）');
  return labels;
}

function groupByDepth(steps: Step[]): Step[][] {
  const depths = planDepths(steps);
  const byDepth = new Map<number, Step[]>();
  for (const step of steps) {
    const column = depths.get(step.key)!;
    const layer = byDepth.get(column) ?? [];
    layer.push(step);
    byDepth.set(column, layer);
  }
  return [...byDepth.entries()].sort(([a], [b]) => a - b).map(([, layer]) => layer);
}

function TaskDagTrack({ steps, agents, members, onStep, variant }: {
  steps: Step[]; agents: RoomAgent[]; members: Person[]; onStep: (step: Step) => void; variant: 'panel' | 'banner';
}) {
  const [popover, setPopover] = useState<ReviewPopoverState | null>(null);
  const agentMap = new Map(agents.map((agent) => [agent.id, agent]));
  const stepTitles = new Map(steps.map((step) => [step.key, step.title]));
  const columns = groupByDepth(steps);
  const stepOrder = new Map(steps.map((step, index) => [step.key, index + 1]));

  function showReviewPopover(element: HTMLElement, approved: boolean, reviewers: string[]) {
    const rect = element.getBoundingClientRect();
    const below = rect.top < 110;
    const x = Math.min(Math.max(rect.left + rect.width / 2, 92), window.innerWidth - 92);
    const y = below ? rect.bottom + 8 : rect.top - 8;
    setPopover({ x, y, below, approved, reviewers });
  }

  return <>
    <div className="task-dag-scroll" role="region" aria-label="流程图，可横向滚动" tabIndex={0} onScroll={() => setPopover(null)}>
      <div className={`task-dag-columns task-dag-columns-${variant}`}>
        {columns.map((layer, columnIndex) => (
          <div className="task-dag-column" key={columnIndex}>
            {layer.map((step) => {
              const approved = step.status === 'complete';
              const reviewers = reviewLabels(step, members);
              const reviewState = `${approved ? '审核已通过' : '待审核'}，确认人 ${reviewers.join('、') || '待指定'}`;
              const predecessors = step.dependsOn.map((key) => stepTitles.get(key) ?? key);
              const agent = step.agentId ? agentMap.get(step.agentId) : undefined;
              const assignee = agent?.name || '待分配';
              const order = String(stepOrder.get(step.key) ?? columnIndex + 1).padStart(2, '0');
              const label = [step.title, `执行 Agent ${assignee}`, step.requiresReview ? reviewState : '',
                predecessors.length ? `依赖${predecessors.join('、')}` : ''].filter(Boolean).join('，');
              const agentNode = <span className="task-dag-agent">
                <span className={`task-dag-agent-badge${agent ? ` task-dag-agent-${agent.role}` : ''}`} aria-hidden="true">
                  <Bot size={10} />
                </span>
                <span className="task-dag-agent-name">{assignee}</span>
              </span>;
              return <button type="button" key={step.key}
                className={`task-dag-stage task-dag-stage-${step.status}`}
                aria-label={label}
                title={popover ? undefined : label}
                onClick={() => onStep(step)}>
                <span className="task-dag-stage-head">
                  <span className="task-dag-index" aria-hidden="true">{order}</span>
                  <span className="task-dag-title">{step.title}</span>
                  {variant === 'banner' && agentNode}
                </span>
                <span className="task-dag-bar" aria-hidden="true">
                  <span className="task-dag-bar-fill" />
                  {step.requiresReview && <i
                    className={`task-dag-dot task-dag-review${approved ? ' approved' : ''}`}
                    onMouseEnter={(event) => showReviewPopover(event.currentTarget, approved, reviewers)}
                    onMouseLeave={() => setPopover(null)} />}
                </span>
                {variant === 'panel' && agentNode}
              </button>;
            })}
          </div>
        ))}
      </div>
    </div>
    {popover && createPortal(
      <div className={`task-dag-popover${popover.below ? ' task-dag-popover-below' : ''}`}
        role="tooltip" style={{ left: popover.x, top: popover.y }}>
        <div className="task-dag-popover-head">
          <i className={`task-dag-dot${popover.approved ? ' approved' : ''}`} aria-hidden="true" />
          <strong>{popover.approved ? '审核已通过' : '待审核'}</strong>
          <span>确认人</span>
        </div>
        <div className="task-dag-popover-list">
          {popover.reviewers.length ? popover.reviewers.map((name) => (
            <div className="task-dag-popover-member" key={name}>
              <span className="task-dag-popover-avatar" aria-hidden="true">{name.slice(0, 1)}</span>
              <span>{name}</span>
            </div>
          )) : <span className="task-dag-popover-empty">待指定</span>}
        </div>
      </div>,
      document.body,
    )}
  </>;
}

export function TaskDag({ steps, agents, members, onStep, onExpand }: {
  steps: Step[]; agents: RoomAgent[]; members: Person[]; onStep: (step: Step) => void; onExpand?: () => void;
}) {
  const hasReview = steps.some(({ requiresReview }) => requiresReview);

  return <section className="task-dag" aria-label="任务流程">
    <div className="task-dag-header">
      <h4>任务流程</h4>
      <div className="task-dag-header-right">
        {hasReview && <div className="task-dag-legend">
          <span><i className="task-dag-dot" />待审核</span>
          <span><i className="task-dag-dot approved" />已通过</span>
        </div>}
        {onExpand && <button type="button" className="task-dag-toggle" title="展开到聊天上方" aria-label="展开到聊天上方"
          onClick={onExpand}><Maximize2 size={11} /><span>置顶</span></button>}
      </div>
    </div>
    <TaskDagTrack steps={steps} agents={agents} members={members} onStep={onStep} variant="panel" />
  </section>;
}

export function TaskDagBanner({ plan, plans, agents, members, onSelectPlan, onStep, onMinimize }: {
  plan: Plan; plans: Plan[]; agents: RoomAgent[]; members: Person[];
  onSelectPlan: (planId: string) => void; onStep: (planId: string, step: Step) => void; onMinimize: (planId: string) => void;
}) {
  const hasReview = plan.steps.some(({ requiresReview }) => requiresReview);
  const completed = plan.steps.filter((step) => step.status === 'complete').length;

  return <section className="task-dag-banner" aria-label={`正在执行的任务：${plan.title}`}>
    <div className="task-dag-banner-bar">
      <div className="task-dag-banner-main">
        <button type="button" className="task-dag-banner-title" title="在右侧查看任务详情"
          onClick={() => onSelectPlan(plan.id)}>
          <ClipboardList size={14} className="task-dag-banner-icon" aria-hidden="true" />
          <span>{plan.title}</span>
        </button>
        <Status plan={plan.status} />
        <span className="task-dag-banner-progress" aria-label={`已完成 ${completed} / ${plan.steps.length} 个步骤`}>
          {completed}/{plan.steps.length}
        </span>
        {plans.length > 1 && <div className="task-dag-banner-switcher" role="tablist" aria-label="切换进行中的任务">
          {plans.map((item) => <button key={item.id} type="button" role="tab" aria-selected={item.id === plan.id}
            className={`task-dag-banner-chip ${item.id === plan.id ? 'active' : ''}`}
            onClick={() => onSelectPlan(item.id)}>{item.title}</button>)}
        </div>}
      </div>
      <div className="task-dag-banner-tools">
        {hasReview && <div className="task-dag-legend">
          <span><i className="task-dag-dot" />待审核</span>
          <span><i className="task-dag-dot approved" />已通过</span>
        </div>}
        <button type="button" className="task-dag-toggle" title="缩小并收回到右侧面板" aria-label="缩小并收回到右侧面板"
          onClick={() => onMinimize(plan.id)}>
          <Minimize2 size={12} /><span>收起</span>
        </button>
      </div>
    </div>
    <TaskDagTrack steps={plan.steps} agents={agents} members={members}
      onStep={(step) => onStep(plan.id, step)} variant="banner" />
  </section>;
}
