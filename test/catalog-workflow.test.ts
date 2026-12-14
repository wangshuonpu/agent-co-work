import assert from 'node:assert/strict';
import test from 'node:test';
import { Project } from '../server/project.js';
import { runSdk } from '../server/runtime.js';
import { Store } from '../server/store.js';
import { planInput, skillInput, toolInput } from '../server/validation.js';
import { Workflow } from '../server/workflow.js';

function fixture() {
  const store = new Store(':memory:');
  const project = new Project(store);
  const lead = project.saveAgent({ name: 'Lead', description: '', instructions: '', skill: '', capabilities: [], model: '' });
  const worker = project.saveAgent({ name: 'Writer', description: '', instructions: '', skill: '', capabilities: [], model: '' });
  const actor = project.person('varsha');
  const teamInput = { name: 'Team', description: '', leadId: lead.id, workerIds: [worker.id], instructions: '', skill: '',
    knowledge: '', shareMaterials: true };
  const team = project.saveTeam(teamInput);
  const room = project.createRoom(actor, { name: 'Room', teamId: team.id, people: ['siena'] });
  const workflow = new Workflow(project);
  const roomWorker = project.roomAgents(room.id).find(({ role }) => role === 'worker')!;
  return { store, project, lead, worker, actor, teamInput, team, room, workflow, roomWorker };
}

test('Skill imports legacy text and tracks multiple selections by immutable version', () => {
  const store = new Store(':memory:');
  try {
    store.run("INSERT INTO agents VALUES ('existing', 1)");
    store.run("INSERT INTO agent_versions VALUES ('existing', 1, ?)", JSON.stringify({ name: 'Legacy', skill: 'legacy text' }));
    const project = new Project(store);
    const legacy = project.agents()[0].skillRefs![0];
    const newSkill = project.skills.save({ name: 'Research', content: 'original' });
    project.skills.save({ name: 'Research', content: 'updated' }, newSkill.id, newSkill.version);
    assert.deepEqual(project.skills.resolve([legacy, newSkill]).map(({ content }) => content), ['legacy text', 'original']);
    assert.equal(new Project(store).skills.list().length, 2);
  } finally {
    store.db.close();
  }
});

test('SDK permission gate grants exactly the selected tool from an MCP server', async () => {
  const selected = { ...toolInput.parse({ name: 'Lookup', url: 'https://mcp.example.test/tools', toolName: 'lookup' }), id: 'lookup', version: 1, kind: 'mcp' as const };
  type ToolGuard = (input: { tool_name: string }) => Promise<{ hookSpecificOutput?: { permissionDecision: string } }>;
  let granted = '';
  let guard: ToolGuard | undefined;
  const result = await runSdk({
    async *query({ options }) {
      [granted] = options.allowedTools as string[];
      guard = (options.hooks as { PreToolUse: { hooks: ToolGuard[] }[] }).PreToolUse[0].hooks[0];
      yield { type: 'result', subtype: 'success', result: 'ok' };
    },
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  }, { system: 'Test', prompt: 'Test', mcpTools: [selected] });
  assert.equal(result, 'ok');
  assert.match(granted, /__lookup$/);
  assert.deepEqual(await guard!({ tool_name: granted }), {});
  assert.equal((await guard!({ tool_name: granted.replace('lookup', 'write') })).hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal((await guard!({ tool_name: 'Bash' })).hookSpecificOutput?.permissionDecision, 'deny');
});

test('Agent memory follows the definition across teams; legacy memory keeps its history on consent', async () => {
  const { actor, store, project, team, teamInput, room, roomWorker, workflow } = fixture();
  try {
    const secondRoom = project.createRoom(actor, { name: 'Second', teamId: team.id, people: [] });
    const otherTeam = project.saveTeam({ ...teamInput, name: 'Other' });
    const otherRoom = project.createRoom(actor, { name: 'Other', teamId: otherTeam.id, people: [] });
    const workerId = (roomId: string) => project.roomAgents(roomId).find(({ role }) => role === 'worker')!.id;
    const agentTarget = project.memoryTarget(room.id, 'agent', roomWorker.id);
    const secondTarget = project.memoryTarget(secondRoom.id, 'agent', workerId(secondRoom.id));
    const otherTarget = project.memoryTarget(otherRoom.id, 'agent', workerId(otherRoom.id));
    const initial = project.memories.save(agentTarget, { title: 'Writing style', content: 'Concise v1' }, actor.name);
    const updated = project.memories.save(secondTarget, { title: initial.title, content: 'Concise v2', version: 1 }, actor.name, initial.id);
    assert.equal(updated.version, 2);
    assert.deepEqual(otherTarget, agentTarget);
    assert.equal(project.memories.list(otherTarget)[0].content, 'Concise v2');
    const lead = project.roomAgents(otherRoom.id).find(({ role }) => role === 'lead')!;
    assert.deepEqual(project.memories.list(project.memoryTarget(otherRoom.id, 'agent', lead.id)), []);
    assert.throws(() => project.memories.save(agentTarget, { title: initial.title, content: 'stale', version: 1 }, actor.name, initial.id), /新版本/);
    assert.equal(project.memories.versions(agentTarget, initial.id).length, 2);

    const legacyTarget = { scope: 'agent' as const, owner: JSON.stringify([otherTeam.id, roomWorker.definitionId]) };
    const legacy = project.memories.save(legacyTarget, { title: '旧团队经验', content: 'v1' }, actor.name);
    const latest = project.memories.save(legacyTarget, { title: legacy.title, content: 'v2', version: 1 }, actor.name, legacy.id);
    assert.deepEqual(project.memories.legacyAgentMemories(agentTarget, project.person('siena')), []);
    assert.throws(() => project.memories.importLegacyAgentMemory(agentTarget, project.person('siena'), latest.id, 2), /不存在/);
    assert.equal(project.memories.legacyAgentMemories(agentTarget, actor)[0].teamName, otherTeam.name);
    assert(!project.memories.list(otherTarget).some(({ id }) => id === legacy.id));
    assert.throws(() => project.memories.importLegacyAgentMemory(agentTarget, actor, latest.id, 1), /新版本/);
    assert.equal(project.memories.importLegacyAgentMemory(agentTarget, actor, latest.id, 2).id, legacy.id);
    assert.deepEqual(project.memories.versions(otherTarget, legacy.id).map(({ content }) => content), ['v2', 'v1']);
    assert.deepEqual(project.memories.legacyAgentMemories(agentTarget, actor), []);

    const plan = workflow.createManual(room.id, actor, planInput.parse({
      title: 'Plan', goal: 'Deliver', steps: [{ key: 'write', title: 'Write', instructions: 'Write', agentId: roomWorker.id }],
    }));
    assert.throws(() => project.memoryTarget(secondRoom.id, 'task', plan.id), /不存在/);
    workflow.start(room.id, plan.id, actor, plan.version);
    const job = workflow.claim(2)!;
    const task = project.memoryTarget(room.id, 'task', plan.id);
    const input = { title: 'Decision', content: 'Keep stable version references', suggestedScope: 'team' as const };
    const candidate = await project.memories.rememberTask(task, input, roomWorker.name, roomWorker.definitionId, job.runId);
    assert.equal((await project.memories.rememberTask(task, input, roomWorker.name, roomWorker.definitionId, job.runId)).id, candidate.id);
    const teamTarget = project.memoryTarget(room.id, 'team', team.id);
    assert.deepEqual(project.memories.list(teamTarget), []);
    const metadata = { sourcePlanId: plan.id, sourceMemoryId: candidate.id, sourceVersion: candidate.version };
    const promoted = project.memories.save(teamTarget, candidate, actor.name, undefined, metadata);
    assert.equal(project.memories.save(teamTarget, candidate, actor.name, undefined, metadata).id, promoted.id);
    assert.equal(project.memories.list(project.memoryTarget(secondRoom.id, 'team', team.id))[0].id, promoted.id);
    const context = project.memories.context([agentTarget, task], 'Writing decision');
    assert.equal(context.excerpts.length, 2);
    await assert.rejects(context.read(promoted.id), /未授权/);
  } finally {
    store.db.close();
  }
});

test('Domain workflow survives draft revisions, pins the version, and enforces named review before releasing dependencies', () => {
  const { store, project, actor, teamInput, workflow } = fixture();
  try {
    const domain = project.skills.save(skillInput.parse({
      name: '合同审查', content: '按业务标准审查合同。',
      workflow: {
        keywords: ['合同'], steps: [
          { key: 'review', title: '审查条款', requiresReview: true, reviewerNames: ['siena'] },
          { key: 'release', title: '交付意见', dependsOn: ['review'] },
        ],
      },
    }));
    const team = project.saveTeam({ ...teamInput, skillRefs: [domain] });
    const room = project.createRoom(actor, { name: '合同组', teamId: team.id, people: ['siena'] });
    const agent = project.roomAgents(room.id).find(({ role }) => role === 'worker')!;
    const input = planInput.parse({ title: '审查合同', goal: '交付意见', steps: [
      { key: 'review', title: '审查', instructions: '审查全部条款', agentId: agent.id },
      { key: 'release', title: '交付', instructions: '交付', agentId: agent.id, dependsOn: ['review'] },
    ] });
    assert.throws(() => workflow.createManual(room.id, actor, { ...input, steps: input.steps.slice(0, 1) }), /要求包含步骤/);
    const draft = workflow.createManual(room.id, actor, input);
    assert.deepEqual(draft.workflows, [{ id: domain.id, version: 1, name: '合同审查' }]);
    const changed = structuredClone(input);
    changed.steps[1].dependsOn = [];
    assert.throws(() => workflow.reviseDraft(room.id, draft, changed), /必须依赖/);
    project.skills.save({ name: domain.name, content: '新版普通 Skill' }, domain.id, domain.version);
    const revised = workflow.reviseDraft(room.id, draft, { ...input, title: '修改后的计划' })!;
    assert.deepEqual(revised.workflows, draft.workflows);
    assert.deepEqual(revised.steps[0].reviewerIds, ['siena']);
    assert.equal(revised.steps[0].requiresReview, true);
    workflow.start(room.id, revised.id, actor, revised.version);
    const job = workflow.claim(2)!;
    assert.equal(job.stepId, revised.steps[0].id);
    workflow.finishStep(job, agent, '# 审查意见');
    assert.equal(workflow.claim(2), undefined);
    workflow.review(room.id, job.stepId!, project.person('siena'), { decision: 'approve', attempt: 1, artifactVersion: 1, feedback: '' });
    assert.equal(workflow.claim(2)?.stepId, revised.steps[1].id);
  } finally {
    store.db.close();
  }
});

test('Legacy team knowledge imports into a single team file and preserves uploaded revisions', () => {
  const { store, actor, project, teamInput } = fixture();
  try {
    const team = project.saveTeam({ ...teamInput, name: '旧团队', knowledge: '原来的人传背景知识' });
    const firstBoot = new Project(store);
    const [legacy] = firstBoot.teamResources.list(team.id);
    assert.equal(legacy.name, '团队参考资料.md');
    assert.equal(firstBoot.teamResources.content(team.id, legacy.id).content.toString(), '原来的人传背景知识');
    firstBoot.teamResources.save(team.id, actor.name, {
      name: legacy.name, mime: 'text/markdown', description: '研发背景', text: '人工修订', expectedVersion: 1,
    }, legacy.id);
    const nextBoot = new Project(store);
    assert.equal(nextBoot.teamResources.list(team.id).length, 1);
    assert.equal(nextBoot.teamResources.content(team.id, legacy.id, 1).content.toString(), '原来的人传背景知识');
    assert.equal(nextBoot.teamResources.content(team.id, legacy.id, 2).content.toString(), '人工修订');
  } finally { store.db.close(); }
});

test('live role changes reassign only pending approvals and freeze the final roster', (t) => {
  const { store, project, actor, workflow, room, roomWorker } = fixture();
  t.after(() => store.db.close());
  const person = project.addPerson(actor, { name: 'new', role: 'member' });
  const siena = project.person('siena');
  const role = { name: '产品', description: '验收', memberIds: [actor.id, siena.id] };
  const product = workflow.saveRole(room.id, actor, role);
  const qa = workflow.saveRole(room.id, actor, { ...role, name: '测试', memberIds: [actor.id] });
  const draft = workflow.createManual(room.id, actor, planInput.parse({ title: '验收', goal: '交付', steps: [
    { key: 'a', title: '报告', instructions: '整理', agentId: roomWorker.id, reviewerRoleIds: [product.id, qa.id] },
    { key: 'b', title: '交付', instructions: '交付', agentId: roomWorker.id, dependsOn: ['a'] },
  ] }));
  const stepId = draft.steps[0].id;
  const read = () => workflow.plans(room.id)[0].steps[0];
  const approve = (who: typeof actor) => workflow.review(room.id, stepId, who, {
    decision: 'approve', feedback: '', attempt: 1, artifactVersion: 1,
  });
  assert.deepEqual(read().reviewerIds, [actor.id, siena.id]);
  assert.throws(() => workflow.deleteRole(room.id, actor, qa.id, qa.version), /未完成/);
  workflow.start(room.id, draft.id, actor, draft.version);
  const config = JSON.parse(store.one<{ config: string }>('SELECT config FROM steps WHERE id = ?', stepId)!.config);
  assert.deepEqual(config.reviewerRoleIds, [product.id, qa.id]);
  assert(!('reviewerId' in config || 'reviewerIds' in config || 'reviewRoles' in config));
  workflow.finishStep(workflow.claim(1)!, roomWorker, 'v1');
  approve(actor);
  const vacancy = workflow.saveRole(room.id, actor, { ...role, memberIds: [] }, product.id, product.version);
  assert.equal(read().status, 'review');
  assert.equal(workflow.claim(1), undefined);
  assert.match(project.messages(room.id).at(-1)!.text, /暂无成员/);
  assert.throws(() => approve(siena), /指定的审核人/);
  assert.throws(() => workflow.saveRole(room.id, actor, role, product.id, product.version), /已更新/);
  workflow.addMembers(room.id, [person.id]);
  const updated = workflow.saveRole(room.id, actor, { ...role, memberIds: [actor.id, person.id] }, product.id, vacancy.version);
  assert.deepEqual(project.messages(room.id).at(-1)?.reviewRequest?.reviewerIds, [person.id]);
  const count = project.messages(room.id).length;
  workflow.recover();
  assert.equal(project.messages(room.id).length, count);
  assert.throws(() => approve(actor), /已确认/);
  approve(person);
  assert.equal(workflow.claim(1)?.stepId, draft.steps[1].id);
  workflow.removeMember(room.id, person, person.id);
  workflow.deleteRole(room.id, actor, product.id, updated.version + 1);
  assert.deepEqual(read().reviewerIds, [actor.id, person.id]);
  assert.equal(read().reviewRoles?.[0].name, role.name);
  assert.deepEqual(read().reviews.map(({ reviewerName }) => reviewerName), ['varsha', 'new']);
});

test('all-members follows joins and exits, manual bindings are removed on exit', (t) => {
  const { store, project, actor, workflow, room, roomWorker } = fixture();
  t.after(() => store.db.close());
  const person = project.addPerson(actor, { name: 'guest', role: 'member' });
  const plan = workflow.createManual(room.id, actor, planInput.parse({ title: '发布', goal: '发布', steps: [
    { key: 'a', title: '发布', instructions: '发布', agentId: roomWorker.id, reviewAll: true },
  ] }));
  assert.deepEqual(plan.steps[0].reviewerRoleIds, ['all-members']);
  workflow.start(room.id, plan.id, actor, plan.version);
  workflow.finishStep(workflow.claim(1)!, roomWorker, 'v1');
  workflow.addMembers(room.id, [person.id]);
  assert.deepEqual(project.messages(room.id).at(-1)?.reviewRequest?.reviewerIds, [person.id]);
  const role = workflow.saveRole(room.id, actor, { name: '访客', description: '', memberIds: [person.id] });
  for (const who of [actor, project.person('siena')]) workflow.review(room.id, plan.steps[0].id, who,
    { decision: 'approve', feedback: '', attempt: 1, artifactVersion: 1 });
  assert.equal(workflow.plans(room.id)[0].status, 'active');
  workflow.removeMember(room.id, actor, person.id);
  assert.throws(() => workflow.snapshot(room.id, person.id), /未加入/);
  assert.equal(workflow.plans(room.id)[0].status, 'complete');
  workflow.addMembers(room.id, [person.id]);
  assert.deepEqual(project.roles.list(room.id).find((r) => r.id === role.id)?.memberIds, []);
  assert.deepEqual(workflow.plans(room.id)[0].steps[0].reviewerIds, [actor.id, 'siena']);
});

test('domain role names bind per room, unresolved roles block start and invalid plans leave no bindings', (t) => {
  const { store, project, actor, teamInput, workflow, room } = fixture();
  t.after(() => store.db.close());
  const domain = project.skills.save(skillInput.parse({
    name: '审核', content: '审核', workflow: { applyToAll: true, steps: [
      { key: 'a', title: '审批', requiresReview: true, reviewerRoles: ['法务'] },
    ] },
  }));
  const team = project.saveTeam({ ...teamInput, skillRefs: [domain] });
  const target = project.createRoom(actor, { name: '法务', teamId: team.id, people: ['siena'] });
  const agent = project.roomAgents(target.id).find(({ role }) => role === 'worker')!;
  const other = workflow.saveRole(room.id, actor, { name: '法务', description: '', memberIds: [actor.id] });
  const make = (reviewerRoleIds: string[]) => workflow.createManual(target.id, actor, planInput.parse({
    title: '交付', goal: '验收', steps: [{ key: 'a', title: '审批', instructions: '验收', agentId: agent.id, reviewerRoleIds }],
  }));
  assert.throws(() => make([other.id]), /不在本群/);
  assert.equal(project.roles.list(target.id).length, 1);
  const draft = make([]);
  const role = project.roles.list(target.id).find((r) => r.name === '法务')!;
  assert.notEqual(role.id, other.id);
  assert.deepEqual(draft.steps[0].reviewerRoleIds, [role.id]);
  assert.throws(() => workflow.start(target.id, draft.id, actor, draft.version), /绑定成员/);
  workflow.saveRole(target.id, actor, { name: '合同法务', description: '', memberIds: ['siena'] }, role.id, role.version);
  const revised = workflow.reviseDraft(target.id, draft, planInput.parse({ title: '修改交付', goal: '验收',
    steps: [{ key: 'a', title: '审批', instructions: '验收', agentId: agent.id, requiresReview: false }] }))!;
  assert.deepEqual(revised.steps[0].reviewerRoleIds, [role.id]);
  assert.equal(project.roles.list(target.id).length, 2);
  workflow.start(target.id, draft.id, actor, revised.version);
  assert.deepEqual(workflow.plans(target.id)[0].steps[0].reviewerIds, ['siena']);
});

test('legacy active reviewers migrate once without losing pinned execution data', (t) => {
  const { store, project, actor, workflow, room, roomWorker } = fixture();
  t.after(() => store.db.close());
  const draft = workflow.createManual(room.id, actor, planInput.parse({ title: '迁移', goal: '验收', steps: [
    { key: 'a', title: '检查', instructions: '验收', agentId: roomWorker.id },
  ] }));
  workflow.start(room.id, draft.id, actor, draft.version);
  store.run(`UPDATE steps SET config = json_set(json_remove(config, '$.reviewerRoleIds'),
    '$.requiresReview', json('true'), '$.reviewerIds', json('["siena"]')) WHERE id = ?`, draft.steps[0].id);
  project.roles.migrate();
  project.roles.migrate();
  assert.equal(project.roles.list(room.id).length, 2);
  const job = workflow.claim(1)!;
  const context = workflow.taskContext(job);
  assert.deepEqual(context.step.reviewerIds, ['siena']);
  assert.deepEqual(context.teamInputs, []);
  workflow.finishStep(job, roomWorker, 'v1');
  assert.deepEqual(project.messages(room.id).at(-1)?.reviewRequest?.reviewerIds, ['siena']);
});
