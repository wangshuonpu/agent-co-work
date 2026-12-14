import type { Skill, SkillRef, StepInput } from '../shared/contracts.js';
import type { Project } from './project.js';
import { Problem } from './store.js';

export function availableWorkflows(project: Project, roomId: string) {
  const team = project.roomTeam(roomId);
  const lead = project.roomAgents(roomId).find((agent) => agent.role === 'lead');
  return project.skills.resolve([...(team.skillRefs ?? []), ...(lead?.skillRefs ?? [])]).filter(
    (skill): skill is Skill & Required<Pick<Skill, 'workflow'>> => Boolean(skill.workflow),
  );
}

export function selectWorkflows(project: Project, roomId: string, text: string, requested: string[] = [], previous: SkillRef[] = []) {
  const available = new Map(availableWorkflows(project, roomId).map((skill) => [skill.id, skill]));
  for (const id of requested) {
    if (!available.has(id)) throw new Problem(400, '指定的领域流程未配置给当前团队或主 Agent');
  }
  const normalized = text.toLowerCase();
  const selected = [...available.values()].filter((skill) =>
    requested.includes(skill.id) || skill.workflow.applyToAll || skill.workflow.keywords.some((word) => normalized.includes(word.toLowerCase())),
  );
  return [...new Map([...selected, ...previous].map(({ id, version }) => [id, { id, version }])).values()];
}

type DomainStep = StepInput & { workflowRoleIds?: Record<string, string[]> };

export function applyWorkflowRules(project: Project, roomId: string, planSteps: StepInput[], refs: SkillRef[], draftId?: string) {
  const steps = new Map<string, DomainStep>(planSteps.map((step) => [step.key, { ...step }]));
  const previous = new Map<string, DomainStep>();
  if (draftId && refs.length) {
    for (const { config } of project.store.all<{ config: string }>('SELECT config FROM steps WHERE plan_id = ?', draftId)) {
      const step = JSON.parse(config) as DomainStep;
      previous.set(step.key, step);
    }
  }
  for (const { id, version, name, workflow } of project.skills.resolve(refs)) {
    if (!workflow) throw new Problem(409, `领域流程「${name}」不可用`);
    for (const rule of workflow.steps) {
      const step = steps.get(rule.key);
      if (!step) throw new Problem(400, `领域流程「${name}」要求包含步骤「${rule.title}」（${rule.key}）`);
      if (rule.dependsOn.some((key) => !step.dependsOn.includes(key))) {
        throw new Problem(400, `领域流程「${name}」中「${rule.title}」必须依赖 ${rule.dependsOn.join('、')}`);
      }
      if (!rule.requiresReview) continue;
      step.requiresReview = true;
      // Resolve each skill's mandatory roles once. Draft edits cannot drop them or undo a reassignment.
      const source = id + ':' + version;
      const pinned = previous.get(step.key)?.workflowRoleIds?.[source];
      const required = pinned ?? (rule.reviewerRoles ?? []).map((name) => project.roles.named(roomId, name).id);
      if (!pinned && rule.reviewerNames?.length) {
        const members = project.members(roomId);
        const ids = rule.reviewerNames.map((name) => {
          const member = members.find((person) => person.name.toLowerCase() === name.toLowerCase());
          if (!member) throw new Problem(400, `「${rule.title}」要求的审核人 ${name} 尚未加入群聊`);
          return member.id;
        });
        required.push(project.roles.assigned(roomId, rule.title, [...new Set(ids)]).id);
      }
      if (required.length) (step.workflowRoleIds ??= {})[source] = required;
    }
  }
  return [...steps.values()];
}
