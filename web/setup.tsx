import { useContext, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, BookOpen, Bot, Brain, ChevronRight, FolderOpen, Lock, Plus, Users, Wrench, X } from 'lucide-react';
import type { Agent, AgentInput, Person, Room, RoomRole, McpTool, RoomSnapshot, Skill, SkillRef, Team, TeamInput, Tool } from '../shared/contracts.js';
import { deviceState, MyRunners, runnerLabels } from './runner-status.js';
import { request } from './client.js';
import { MemoryPanel } from './memory.js';
import { TeamLibrary } from './team-library.js';
import { ALL_MEMBERS, READ_MATERIAL_TOOL } from '../shared/contracts.js';
import { Avatar, Drawer, FormError, roleName } from './ui.js';

export type SetupAction =
  | { kind: 'tools'; tool?: McpTool }
  | { kind: 'skills'; skill?: Skill }
  | { kind: 'agents' }
  | { kind: 'agent-memory'; agent: Agent }
  | { kind: 'agent'; agent?: Agent }
  | { kind: 'team'; team?: Team }
  | { kind: 'team-memory'; team: Team }
  | { kind: 'team-library'; team: Team }
  | { kind: 'teams' }
  | { kind: 'room' }
  | { kind: 'people' }
  | { kind: 'roles' }
  | { kind: 'invite' };

export function Form({ action, children, label }: {
  action: (data: FormData) => Promise<void>; children: ReactNode; label: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try { await action(new FormData(event.currentTarget)); }
    catch (error) { setError(error instanceof Error ? error.message : '保存失败'); }
    finally { setBusy(false); }
  }
  return <form onSubmit={submit} className="editor-form">
    <fieldset disabled={busy} className="form-fields">{children}</fieldset>
    <FormError error={error} />
    <footer className="form-actions"><button type="submit" className="button primary" disabled={busy}>{busy ? '处理中…' : label}</button></footer>
  </form>;
}

export function Field({ label, children, note }: { label: string; children: ReactNode; note?: string }) {
  return <label className="field"><span>{label}</span>{children}{note && <small>{note}</small>}</label>;
}

export function value(form: FormData, name: string) {
  return String(form.get(name) ?? '');
}

export function Setup({
  action, token, person, agents, teams, skills, tools, people, snapshot, open, close, refresh, onRoom,
}: {
  action: SetupAction; token: string; person: Person; agents: Agent[]; teams: Team[]; skills: Skill[]; tools: Tool[]; people: Person[];
  snapshot: RoomSnapshot | null; open: (action: SetupAction) => void;
  close: () => void; refresh: () => Promise<void>; onRoom: (roomId: string | null) => void;
}) {
  const [newTool, setNewTool] = useState(false);
  const [showSkillEditor, setShowSkillEditor] = useState(false);
  const save = async (path: string, method: string, payload: unknown) => {
    await request(path, token, { method, value: payload });
    await refresh();
  };

  if (action.kind === 'tools') return <Drawer title="工具库" onClose={close}>
    <div className="list-intro"><p>管理可分配给 Agent 的工具。MCP 工具在 Claude SDK 模式使用。</p>
      {person.role === 'admin' && <button className="button primary" onClick={() => { open({ kind: 'tools' }); setNewTool(true); }}><Plus size={16} />新增 MCP 工具</button>}
    </div>
    {(newTool || action.tool) && <ToolEditor key={action.tool?.id ?? 'new'} tool={action.tool} token={token}
      done={async () => { setNewTool(false); open({ kind: 'tools' }); await refresh(); }} />}
    {tools.map((tool) => {
      const content = <><Wrench size={17} /><span className="listing-main"><strong>{tool.name}</strong>
        <small>{tool.kind === 'builtin' ? '平台内置' : tool.toolName + ' · ' + tool.url}</small></span><span className="muted">v{tool.version}</span></>;
      return tool.kind === 'mcp' && person.role === 'admin'
        ? <button className="listing" key={tool.id} onClick={() => { setNewTool(false); open({ kind: 'tools', tool }); }}>{content}<ChevronRight size={16} /></button>
        : <div className="listing" key={tool.id}>{content}</div>;
    })}
  </Drawer>;

  if (action.kind === 'skills') return <Drawer title="Skill 库" onClose={close}>
    <div className="list-intro"><p>上传、复用和更新 Agent 的领域 Skill。</p>
      <button className="button primary" onClick={() => { open({ kind: 'skills' }); setShowSkillEditor(true); }}><Plus size={16} />新增 Skill</button>
    </div>
    {(showSkillEditor || action.skill) && <SkillPoolEditor key={action.skill?.id ?? 'new'} skill={action.skill} token={token}
      done={async () => { setShowSkillEditor(false); open({ kind: 'skills' }); await refresh(); }} />}
    {!skills.length && !showSkillEditor && <div className="empty-list">还没有 Skill</div>}
    {skills.map((skill) => <button className="listing" key={skill.id} onClick={() => { setShowSkillEditor(false); open({ kind: 'skills', skill }); }}>
      <BookOpen size={17} /><span className="listing-main"><strong>{skill.name}</strong>{skill.workflow && <small>领域流程</small>}</span>
      <span className="muted">v{skill.version}</span><ChevronRight size={16} />
    </button>)}
  </Drawer>;

  if (action.kind === 'agents') return <Drawer title="Agent 库" onClose={close}>
    <div className="list-intro"><p>创建可加入智能团队的 Agent。配置变更会发布为新版本。</p>
      <button className="button primary" onClick={() => open({ kind: 'agent' })}><Plus size={16} />新建 Agent</button></div>
    {!agents.length && <div className="empty-list">还没有 Agent</div>}
    {agents.map((agent) => <button className="listing" key={agent.id} onClick={() => open({ kind: 'agent', agent })}>
      <Avatar name={agent.name} agent /><span className="listing-main"><strong>{agent.name}</strong>
        <small>{agent.description || (agent.capabilities.length ? agent.capabilities.join(' · ') : 'Agent 配置')}</small></span>
      <span className="muted">v{agent.version}</span><ChevronRight size={16} />
    </button>)}
  </Drawer>;

  if (action.kind === 'agent-memory') return <Drawer title={action.agent.name + ' · Agent 记忆'}
    onClose={() => open({ kind: 'agent', agent: action.agent })}>
    <div className="space-drawer">
      <div className="drawer-subbar">
        <button type="button" className="nav-back" onClick={() => open({ kind: 'agent', agent: action.agent })}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回 Agent 详情</span>
        </button>
      </div>
      <MemoryPanel path={`/agents/${action.agent.id}/memories`} token={token} suggestions legacyAgent />
    </div>
  </Drawer>;

  if (action.kind === 'agent') {
    const { agent } = action;
    const isLead = Boolean(agent && teams.some((team) => team.leadId === agent.id));
    const skillCount = agent?.skillRefs?.length ?? 0;
    const toolCount = agent?.toolRefs?.length ?? 0;
    return <Drawer title={agent ? '编辑 Agent' : '新建 Agent'} onClose={close}>
      <div className="agent-editor">
        <div className="drawer-subbar">
          <button type="button" className="nav-back" onClick={() => open({ kind: 'agents' })}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回 Agent 库</span>
          </button>
          {agent && <button type="button" className="button secondary small" onClick={() => open({ kind: 'agent-memory', agent })}>
            <Brain size={14} />Agent 记忆
          </button>}
        </div>
        {agent && <section className="agent-profile-card" aria-label="Agent 概览">
          <Avatar name={agent.name} agent role={isLead ? 'lead' : 'worker'} />
          <div className="agent-profile-main">
            <div className="agent-profile-title">
              <strong>{agent.name}</strong>
              <span className="version-tag">v{agent.version}</span>
              {isLead && <span className="role-tag role-tag-lead">主 Agent</span>}
            </div>
            <p className="agent-profile-meta">
              <span>{skillCount} 个 Skill</span>
              <span>{toolCount} 个工具</span>
              <span>{agent.model ? `模型 ${agent.model}` : '本机默认模型'}</span>
            </p>
          </div>
          <span className="agent-profile-next">保存后发布 v{agent.version + 1}</span>
        </section>}
        <Form label={agent ? '发布新版本' : '创建 Agent'} action={async (form) => {
          const payload: AgentInput = {
            name: value(form, 'name'), description: value(form, 'description'),
            capabilities: value(form, 'capabilities').split(/[,，\n]/).map((item) => item.trim()).filter(Boolean),
            execution: value(form, 'executionMode') === 'runner'
              ? { mode: 'runner', runnerId: value(form, 'runnerId') } : { mode: 'server' },
            instructions: value(form, 'instructions'), skill: '', skillRefs: selection(form, 'skillRef'), toolRefs: selection(form, 'toolRef'), model: value(form, 'model'),
          };
          await save(agent ? `/agents/${agent.id}` : '/agents', agent ? 'PUT' : 'POST', { ...payload, version: agent?.version });
          open({ kind: 'agents' });
        }}>
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>基本设定</h3>
              <small>名称、模型偏好与职责定位</small>
            </div>
            <div className="agent-section-body">
              <div className="field-grid">
                <Field label="名称"><input name="name" defaultValue={agent?.name} required maxLength={100} autoFocus /></Field>
                <Field label="模型"><input name="model" defaultValue={agent?.model} maxLength={100} placeholder="留空使用本机默认模型" /></Field>
              </div>
              <Field label="职责"><textarea name="description" defaultValue={agent?.description} rows={2} maxLength={1000} placeholder="例如，整理需求并明确范围和验收条件" /></Field>
              <div className="field">
                <span>能力标签</span>
                <TagInput key={agent?.id ?? 'new'} name="capabilities" initial={agent?.capabilities ?? []} placeholder="输入标签后按回车，如：需求分析" />
                <small>按回车或逗号添加，主 Agent 会根据这些标签建议执行者。</small>
              </div>
            </div>
          </section>
          <AgentExecutionFields key={agent?.id ?? 'new'} agent={agent} />
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>角色指令</h3>
              <small>约束工作方式、输出风格与思考步骤</small>
            </div>
            <div className="agent-section-body">
              <Field label="系统提示词"><textarea name="instructions" defaultValue={agent?.instructions} rows={5} maxLength={16000} placeholder="描述该 Agent 的专业背景、工作原则和交付要求…" /></Field>
            </div>
          </section>
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>能力配置</h3>
              <small>挂载可复用的领域 Skill 与外部工具</small>
            </div>
            <div className="agent-section-body agent-section-capabilities">
              <SkillOptions available={skills} selected={agent?.skillRefs} token={token} refresh={refresh} label="Skill"
                builtinSkills={isLead ? [{ name: '任务规划', tag: '主 Agent 内置' }] : undefined} />
              <ToolOptions available={tools} selected={agent?.toolRefs} token={token} refresh={refresh} canAdd={person.role === 'admin'} />
            </div>
          </section>
        </Form>
      </div>
    </Drawer>;
  }

  if (action.kind === 'teams') return <Drawer title="智能团队" onClose={close}>
    <div className="list-intro"><p>每个群聊会从同一份团队版本创建独立运行实例。</p>
      <button className="button primary" onClick={() => open({ kind: 'team' })}><Plus size={16} />新建智能团队</button></div>
    {!teams.length && <div className="empty-list">还没有智能团队</div>}
    {teams.map((team) => <button className="listing" key={team.id} onClick={() => open({ kind: 'team', team })}>
      <span className="avatar agent-avatar"><Users size={16} /></span><span className="listing-main"><strong>{team.name}</strong>
        <small>{team.agents.length} 个 Agent{team.description ? ' · ' + team.description : ''}</small></span>
      <span className="muted">v{team.version}</span><ChevronRight size={16} />
    </button>)}
  </Drawer>;

  if (action.kind === 'team-library') return <TeamLibrary key={action.team.id} team={action.team} token={token}
    close={() => open({ kind: 'team', team: action.team })} />;

  if (action.kind === 'team-memory') return <Drawer title={action.team.name + ' · 团队记忆'} onClose={() => open({ kind: 'team', team: action.team })}>
    <div className="space-drawer">
      <div className="drawer-subbar">
        <button type="button" className="nav-back" onClick={() => open({ kind: 'team', team: action.team })}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回团队详情</span>
        </button>
      </div>
      <MemoryPanel path={'/teams/' + action.team.id + '/memories'} token={token} suggestions />
    </div>
  </Drawer>;

  if (action.kind === 'team') return <TeamEditor key={action.team?.id ?? 'new'} team={action.team}
    agents={agents} skills={skills} tools={tools} token={token} refresh={refresh} canAddTool={person.role === 'admin'} close={close} open={open} onSave={async (input) => {
      await save(action.team ? `/teams/${action.team.id}` : '/teams', action.team ? 'PUT' : 'POST',
        { ...input, version: action.team?.version });
      open({ kind: 'teams' });
    }} />;

  if (action.kind === 'room') return <Drawer title="新建群聊" onClose={close}>
    {teams.length === 0 ? <div className="drawer-empty"><h3>先创建智能团队</h3>
      <p>群聊由你选中的人员和一个智能团队组成。</p>
      <button className="button primary" onClick={() => open({ kind: 'team' })}><Plus size={16} />新建智能团队</button></div>
      : <Form label="创建群聊" action={async (form) => {
        const created = await request<Room>('/rooms', token, { method: 'POST', value: {
          name: value(form, 'name'), teamId: value(form, 'team'), people: form.getAll('people').map(String),
        } });
        close();
        onRoom(created.id);
        await refresh();
      }}>
        <Field label="群聊名称"><input name="name" placeholder="例如，产品需求评审" required maxLength={100} autoFocus /></Field>
        <Field label="智能团队"><select name="team" required defaultValue={teams.length === 1 ? teams[0].id : ''}>
          <option value="" disabled>请选择</option>
          {teams.map((team) => <option key={team.id} value={team.id}>{team.name} · v{team.version}</option>)}
        </select></Field>
        <PeopleOptions people={people} excluded={[person.id]} />
      </Form>}
  </Drawer>;

  if (action.kind === 'roles') return snapshot && <RoleManager key={snapshot.room.id} snapshot={snapshot} person={person}
    token={token} refresh={refresh} close={close} leave={() => { close(); onRoom(null); }} />;

  if (action.kind === 'invite' && snapshot) {
    const included = snapshot.members.map((member) => member.id);
    const others = people.filter((member) => !included.includes(member.id));
    return <Drawer title="添加群成员" onClose={close}>
      {!others.length ? <p className="empty-list">人员列表中的用户都已在群内。</p> : <Form label="添加成员" action={async (form) => {
        const selected = form.getAll('people').map(String);
        if (!selected.length) throw new Error('请至少选择一位成员');
        await save(`/rooms/${snapshot.room.id}/members`, 'POST', { people: selected });
        close();
      }}><PeopleOptions people={others} excluded={[]} /></Form>}
    </Drawer>;
  }

  return <Drawer title="人员管理" onClose={close}>
    <div className="form-section"><h3>本机人员</h3>
      {people.map((item) => <div className="listing" key={item.id}><Avatar name={item.name} />
        <span className="listing-main"><strong>{item.name}</strong></span><small>{roleName(item.role)}</small>
      </div>)}
    </div>
    {person.role === 'admin' && <Form label="添加人员" action={async (form) => {
      await save('/people', 'POST', { name: value(form, 'name'), role: value(form, 'role') });
    }}>
      <h3>添加人员</h3>
      <Field label="姓名"><input name="name" required maxLength={100} /></Field>
      <Field label="身份"><select name="role"><option value="member">普通成员</option><option value="admin">管理员</option></select></Field>
    </Form>}
  </Drawer>;
}

function PeopleOptions({ people, excluded }: { people: Person[]; excluded: string[] }) {
  return <div className="form-section"><div className="field-label">群成员</div>
    <div className="check-group">{people.filter((item) => !excluded.includes(item.id)).map((item) =>
      <label className="check-row" key={item.id}><input type="checkbox" name="people" value={item.id} />
        <Avatar name={item.name} /><span>{item.name}</span><small>{roleName(item.role)}</small></label>)}</div>
  </div>;
}

const runnerIdPattern = '[a-z][a-z0-9\\-]{0,47}';

function AgentExecutionFields({ agent }: { agent?: Agent }) {
  const [mode, setMode] = useState(agent?.execution?.mode ?? 'server');
  const devices = useContext(MyRunners);
  const [runnerId, setRunnerId] = useState(agent?.execution?.mode === 'runner' ? agent.execution.runnerId : '');
  const valid = devices?.data?.filter((d) => deviceState(d) !== 'invalid') ?? [];
  const selected = valid.find((d) => d.id === runnerId);
  return <section className="agent-section">
    <div className="agent-section-head">
      <h3>运行位置</h3>
    </div>
    <div className="agent-section-body">
      <Field label="运行方式">
        <select name="executionMode" value={mode}
          onChange={(event) => setMode(event.target.value === 'runner' ? 'runner' : 'server')}>
          <option value="server">平台进程</option>
          <option value="runner">指定本地设备</option>
        </select>
      </Field>
      {mode === 'runner' && <>
        {devices ? <Field label="本地设备" note={devices.error || (selected
          ? `${selected.id} · 已授权 ${selected.roomIds.length} 个群聊`
          : '在「我的 Runner」登记设备并授权群聊。设备名称和执行器 ID 不同。')}>
          <select name="runnerId" required value={selected?.id ?? ''} onChange={(event) => setRunnerId(event.target.value)}>
            <option disabled value="">{!devices.data ? '暂未获取设备' : runnerId ? `原 ID ${runnerId} 不可用，请重新选择` : '请选择设备'}</option>
            {valid.map((device) => <option key={device.id} value={device.id}>
              {device.name} · {runnerLabels[device.state]} · {device.id.slice(-6)}
            </option>)}
          </select>
        </Field> : <Field label="执行器 ID" note="填写该设备在平台登记的 ID。该 Agent 的群聊回复和任务步骤都会发到这台设备。">
          <input name="runnerId" pattern={runnerIdPattern} required maxLength={48} placeholder="例如 workspace-mac"
            defaultValue={runnerId} />
        </Field>}
        {agent && <p className="muted">本机配置使用 Agent ID <code>{agent.id}</code></p>}
      </>}
      {agent && <small className="muted">发布后同步到所有引用该 Agent 的群聊，排队任务跟随新配置，已开始的执行保持原配置。</small>}
    </div>
  </section>;
}

function TeamEditor({ team, agents, skills, tools, token, refresh, canAddTool, close, open, onSave }: {
  team?: Team; agents: Agent[]; skills: Skill[]; tools: Tool[]; token: string; refresh: () => Promise<void>; canAddTool: boolean; close: () => void; open: (action: SetupAction) => void;
  onSave: (input: TeamInput) => Promise<void>;
}) {
  const [lead, setLead] = useState(team?.leadId ?? '');
  const [workers, setWorkers] = useState<string[]>(team?.workerIds ?? []);
  const sharedTools = team?.toolRefs ?? [READ_MATERIAL_TOOL];
  const allowsRoomMaterials = team?.shareMaterials !== false && sharedTools.some(({ id }) => id === READ_MATERIAL_TOOL.id);
  const customToolCount = sharedTools.filter(({ id }) => id !== READ_MATERIAL_TOOL.id).length;
  const skillCount = team?.skillRefs?.length ?? 0;
  const workerCandidates = agents.filter((item) => item.id !== lead);
  const selectLead = (agentId: string) => {
    setLead(agentId);
    setWorkers((current) => current.filter((worker) => worker !== agentId));
  };
  return <Drawer title={team ? '编辑智能团队' : '新建智能团队'} onClose={close}>
    <div className="agent-editor">
      <div className="drawer-subbar">
        <button type="button" className="nav-back" onClick={() => open({ kind: 'teams' })}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回智能团队</span>
        </button>
      </div>
      {team && <>
        <section className="agent-profile-card" aria-label="团队概览">
          <span className="avatar agent-avatar"><Users size={17} /></span>
          <div className="agent-profile-main">
            <div className="agent-profile-title">
              <strong>{team.name}</strong>
              <span className="version-tag">v{team.version}</span>
            </div>
            <p className="agent-profile-meta">
              <span>{team.agents.length} 个成员</span>
              <span>{skillCount} 个共享 Skill</span>
              <span>{customToolCount} 个共享工具</span>
            </p>
          </div>
          <span className="agent-profile-next">保存后发布 v{team.version + 1}</span>
        </section>
        <div className="team-space-grid" role="navigation" aria-label="团队知识与记忆空间">
          <button type="button" className="team-space-card" onClick={() => open({ kind: 'team-library', team })}>
            <span className="team-space-icon"><FolderOpen size={17} aria-hidden="true" /></span>
            <span className="team-space-body">
              <strong>团队资料库</strong>
              <small>背景规范、模板与参考文件</small>
            </span>
            <ChevronRight size={15} className="team-space-arrow" aria-hidden="true" />
          </button>
          <button type="button" className="team-space-card" onClick={() => open({ kind: 'team-memory', team })}>
            <span className="team-space-icon team-space-icon-memory"><Brain size={17} aria-hidden="true" /></span>
            <span className="team-space-body">
              <strong>团队记忆</strong>
              <small>跨任务沉淀的经验与协作约定</small>
            </span>
            <ChevronRight size={15} className="team-space-arrow" aria-hidden="true" />
          </button>
        </div>
      </>}
      {agents.length === 0 ? <div className="space-empty">
        <span className="space-empty-icon"><Bot size={20} aria-hidden="true" /></span>
        <h3>先准备一个主 Agent</h3>
        <p>一个智能团队需要一位主 Agent 负责统筹规划，再按需加入多位子 Agent 协作执行。</p>
        <button type="button" className="button primary" onClick={() => open({ kind: 'agent' })}><Plus size={15} />新建 Agent</button>
      </div>
        : <Form label={team ? '发布团队新版本' : '创建智能团队'} action={async (form) => {
          const shareMaterials = form.has('shareMaterials');
          const toolRefs = selection(form, 'toolRef');
          await onSave({
            name: value(form, 'name'), description: value(form, 'description'), leadId: lead, workerIds: workers,
            instructions: value(form, 'instructions'), skill: '', skillRefs: selection(form, 'skillRef'), knowledge: '',
            toolRefs: shareMaterials ? [...toolRefs, { id: READ_MATERIAL_TOOL.id, version: READ_MATERIAL_TOOL.version }] : toolRefs,
            shareMaterials,
          });
        }}>
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>基本设定</h3>
              <small>团队名称与职责简介</small>
            </div>
            <div className="agent-section-body">
              <Field label="团队名称"><input name="name" defaultValue={team?.name} required maxLength={100} autoFocus placeholder="例如，合同审查专项组" /></Field>
              <Field label="团队说明"><textarea name="description" rows={2} defaultValue={team?.description} maxLength={1000} placeholder="简要描述团队适用的业务场景与协作方式" /></Field>
            </div>
          </section>
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>团队成员</h3>
              <small>指定统筹的主 Agent 与协作执行的子 Agent</small>
            </div>
            <div className="agent-section-body">
              <Field label="主 Agent" note="负责群聊响应、任务拆解与进度统筹，自动启用内置任务规划能力。">
                <select required value={lead} onChange={(event) => selectLead(event.target.value)}>
                  <option value="" disabled>请选择主 Agent</option>
                  {agents.map((item) => <option key={item.id} value={item.id}>{item.name} · v{item.version}</option>)}
                </select>
              </Field>
              <div className="form-section catalog-section">
                <div className="catalog-heading">
                  <div className="catalog-heading-title">
                    <strong>子 Agent</strong>
                    <small className="muted">已选 {workers.length} 位</small>
                  </div>
                </div>
                {workerCandidates.length > 0 ? <div className="check-group">{workerCandidates.map((item) => (
                  <label className="check-row" key={item.id}><input type="checkbox" checked={workers.includes(item.id)}
                    onChange={(event) => setWorkers((current) => event.target.checked ? [...current, item.id] : current.filter((worker) => worker !== item.id))} />
                    <Avatar name={item.name} agent /><span>{item.name}</span><small>v{item.version}</small>
                  </label>
                ))}</div> : <small className="muted catalog-empty-note">暂无其他可选子 Agent，可前往 Agent 库新建。</small>}
              </div>
            </div>
          </section>
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>共享指令与能力</h3>
              <small>团队内所有 Agent 共同继承的规范、Skill 与工具</small>
            </div>
            <div className="agent-section-body agent-section-capabilities">
              <Field label="团队共享指令">
                <textarea name="instructions" defaultValue={team?.instructions} rows={4} maxLength={16000} placeholder="填写适用于整个团队的协作规范、输出格式或合规要求…" />
              </Field>
              <SkillOptions available={skills} selected={team?.skillRefs} token={token} refresh={refresh} label="团队共享 Skill" />
              <ToolOptions available={tools.filter(({ id }) => id !== READ_MATERIAL_TOOL.id)}
                selected={sharedTools.filter(({ id }) => id !== READ_MATERIAL_TOOL.id)} token={token}
                refresh={refresh} canAdd={canAddTool} shared />
            </div>
          </section>
          <section className="agent-section">
            <div className="agent-section-head">
              <h3>资料与协作权限</h3>
              <small>控制团队 Agent 对群聊共享资料的访问范围</small>
            </div>
            <div className="agent-section-body">
              <label className="setting-toggle-card">
                <input type="checkbox" name="shareMaterials" defaultChecked={allowsRoomMaterials} />
                <span className="setting-toggle-body">
                  <strong>允许 Agent 读取群聊资料</strong>
                  <small>开启后，团队成员在群聊中可按需读取群共享资料及历史任务产物。</small>
                </span>
              </label>
            </div>
          </section>
        </Form>}
    </div>
  </Drawer>;
}

function selection(form: FormData, name: string): SkillRef[] {
  return form.getAll(name).map((entry) => JSON.parse(String(entry)) as SkillRef);
}

async function skillFile(file: File) {
  if (!/\.(md|markdown)$/i.test(file.name) || file.size > 96_000) throw new Error('请选择不超过 96 KB 的 Markdown 文件');
  const content = await file.text();
  if (!content.trim() || content.trim().length > 24_000) throw new Error('Skill 内容需在 1 至 24000 个字符之间');
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
  const name = /^name:\s*["']?([^\r\n"']+)/m.exec(header)?.[1].trim() ?? file.name.replace(/\.[^.]+$/, '');
  return { name: name.slice(0, 100), content };
}

const exampleWorkflow = {
  keywords: ['合同审查'], applyToAll: false,
  steps: [
    { key: 'terms', title: '审查合同条款', dependsOn: [], requiresReview: false },
    { key: 'background', title: '核验背景资料', dependsOn: [], requiresReview: false },
    { key: 'opinion', title: '出具审查意见', dependsOn: ['terms', 'background'], requiresReview: true, reviewerRoles: ['法务负责人'] },
  ],
};

function SkillPoolEditor({ skill, token, done }: { skill?: Skill; token: string; done: () => Promise<void> }) {
  const [name, setName] = useState(skill?.name ?? '');
  const [content, setContent] = useState(skill?.content ?? '');
  const [workflow, setWorkflow] = useState(skill?.workflow ? JSON.stringify(skill.workflow, null, 2) : '');
  const [error, setError] = useState('');
  return <Form label={skill ? '发布新版本' : '保存 Skill'} action={async () => {
    await request(skill ? '/skills/' + skill.id : '/skills', token, {
      method: skill ? 'PUT' : 'POST', value: { name, content, version: skill?.version,
        workflow: workflow.trim() ? JSON.parse(workflow) : undefined },
    });
    await done();
  }}>
    <Field label="导入 Markdown"><input type="file" accept=".md,.markdown" onChange={(event) => {
      const file = event.currentTarget.files?.[0];
      if (!file) return;
      setError('');
      void skillFile(file).then((entry) => { setName(entry.name); setContent(entry.content); }).catch((cause) => setError(cause.message));
    }} /></Field>
    <FormError error={error} />
    <Field label="名称"><input value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required /></Field>
    <Field label="内容"><textarea value={content} onChange={(event) => setContent(event.target.value)} maxLength={24_000} rows={10} required /></Field>
    <details open={skill?.workflow ? true : undefined}>
      <summary>领域流程规则</summary>
      <Field label="流程 JSON" note="配置必需步骤和依赖。reviewerRoles 填群角色名称，缺失时会创建待分配角色。keywords 设置触发词，applyToAll 为 true 时用于该主 Agent 或团队的所有任务。">
        <textarea value={workflow} onChange={(event) => setWorkflow(event.target.value)} rows={9} spellCheck={false} />
      </Field>
      {!workflow && <button type="button" className="text-button" onClick={() => setWorkflow(JSON.stringify(exampleWorkflow, null, 2))}>载入合同审查示例</button>}
    </details>
  </Form>;
}

function SkillOptions({ available, selected, token, refresh, label, builtinSkills }: {
  available: Skill[]; selected?: SkillRef[]; token: string; refresh: () => Promise<void>; label: string;
  builtinSkills?: { name: string; tag: string }[];
}) {
  const [refs, setRefs] = useState(new Map((selected ?? []).map(({ id, version }) => [id, version])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const upload = useRef<HTMLInputElement>(null);
  function choose(id: string, version?: number) {
    setRefs((previous) => {
      const next = new Map(previous);
      if (version) next.set(id, version);
      else next.delete(id);
      return next;
    });
  }
  return <div className="form-section catalog-section">
    <div className="catalog-heading">
      <div className="catalog-heading-title"><strong>{label}</strong></div>
      <button className="button secondary small" type="button" disabled={busy}
        onClick={() => upload.current?.click()}><Plus size={14} />{busy ? '正在上传…' : '新增 Skill'}</button>
    </div>
    <input ref={upload} type="file" accept=".md,.markdown" hidden onChange={(event) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (!file) return;
      setBusy(true);
      setError('');
      void skillFile(file).then((entry) => request<Skill>('/skills', token, { method: 'POST', value: entry }))
        .then(async (skill) => { choose(skill.id, skill.version); await refresh(); })
        .catch((cause) => setError(cause.message)).finally(() => setBusy(false));
    }} />
    <FormError error={error} />
    {!available.length && !builtinSkills?.length && <small className="muted catalog-empty-note">上传 Markdown 后可选用</small>}
    <RefChoices available={available} refs={refs} choose={choose} field="skillRef" builtin={builtinSkills} />
  </div>;
}

function RefChoices({ available, refs, choose, field, builtin }: {
  available: (SkillRef & { name: string })[]; refs: Map<string, number>; choose: (id: string, version?: number) => void; field: string;
  builtin?: { name: string; tag: string }[];
}) {
  return <>
    <div className="check-group">
      {builtin?.map((item) => <div className="check-row check-row-builtin" key={`builtin-${item.name}`} aria-disabled="true" title="主 Agent 自动内置，无需手动配置">
        <Lock size={13} className="check-row-lock" aria-hidden="true" />
        <span>{item.name}</span>
        <small className="check-row-builtin-tag">{item.tag}</small>
      </div>)}
      {available.map((entry) => {
        const version = refs.get(entry.id);
        return <div className="catalog-choice" key={entry.id}>
          <label className="check-row"><input type="checkbox" checked={version !== undefined}
            onChange={(event) => choose(entry.id, event.target.checked ? entry.version : undefined)} />
            <span>{entry.name}</span><small>v{version ?? entry.version}</small></label>
          {version !== undefined && version < entry.version && <button className="text-button" type="button"
            onClick={() => choose(entry.id, entry.version)}>更新到 v{entry.version}</button>}
        </div>;
      })}
    </div>
    {[...refs].map(([id, version]) => <input key={id} type="hidden" name={field} value={JSON.stringify({ id, version })} />)}
  </>;
}

function ToolEditor({ tool, token, done, embedded = false }: {
  tool?: McpTool; token: string; done: (tool: McpTool) => Promise<void>; embedded?: boolean;
}) {
  const [config, setConfig] = useState({ name: tool?.name ?? '', url: tool?.url ?? '', toolName: tool?.toolName ?? '', tokenEnv: tool?.tokenEnv ?? '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function saveTool() {
    setBusy(true);
    setError('');
    try {
      await done(await request<McpTool>(tool ? '/tools/' + tool.id : '/tools', token, {
        method: tool ? 'PUT' : 'POST', value: { ...config, tokenEnv: config.tokenEnv || undefined, version: tool?.version },
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '工具保存失败');
    } finally { setBusy(false); }
  }
  const fields = <>
    <Field label="导入工具 JSON" note="支持 name、url、toolName 和可选的 tokenEnv。">
      <input type="file" accept=".json,application/json" onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        if (!file) return;
        setError('');
        if (file.size > 16_384) { setError('工具配置文件过大'); return; }
        void file.text().then((text) => {
          const input = JSON.parse(text);
          if (typeof input?.name !== 'string' || typeof input.url !== 'string' || typeof input.toolName !== 'string') {
            throw new Error('工具 JSON 缺少 name、url 或 toolName');
          }
          setConfig({ name: input.name, url: input.url, toolName: input.toolName, tokenEnv: typeof input.tokenEnv === 'string' ? input.tokenEnv : '' });
        }).catch((cause) => setError(cause instanceof Error ? cause.message : '读取配置失败'));
      }} />
    </Field>
    <Field label="工具名称"><input value={config.name} maxLength={100} onChange={(event) => setConfig({ ...config, name: event.target.value })} /></Field>
    <Field label="MCP 地址"><input type="url" placeholder="http://localhost:8000/mcp" value={config.url}
      onChange={(event) => setConfig({ ...config, url: event.target.value })} /></Field>
    <Field label="MCP 工具名"><input value={config.toolName} onChange={(event) => setConfig({ ...config, toolName: event.target.value })} /></Field>
    <Field label="令牌环境变量" note="可选，填写 COWORK_MCP_TOKEN_ 开头的变量名。">
      <input value={config.tokenEnv} onChange={(event) => setConfig({ ...config, tokenEnv: event.target.value })} />
    </Field>
    <FormError error={error} />
  </>;
  return embedded ? <div className="catalog-inline form-fields">{fields}<button type="button" className="button secondary"
    disabled={busy} onClick={() => void saveTool()}>{busy ? '正在保存…' : '保存并选中工具'}</button></div>
    : <Form action={saveTool} label={tool ? '发布工具新版本' : '保存工具'}>{fields}</Form>;
}

function ToolOptions({ available, selected, token, refresh, canAdd, shared = false }: {
  available: Tool[]; selected?: SkillRef[]; token: string; refresh: () => Promise<void>; canAdd: boolean; shared?: boolean;
}) {
  const [refs, setRefs] = useState(new Map((selected ?? []).map(({ id, version }) => [id, version])));
  const [adding, setAdding] = useState(false);
  function choose(id: string, version?: number) {
    setRefs((previous) => {
      const next = new Map(previous);
      if (version) next.set(id, version);
      else next.delete(id);
      return next;
    });
  }
  return <div className="form-section catalog-section">
    <div className="catalog-heading">
      <div className="catalog-heading-title">
        <strong>{shared ? '团队共享工具' : '工具'}</strong>
        {!shared && <small className="muted">同时继承团队共享工具</small>}
      </div>
      {canAdd && <button type="button" className="button secondary small" onClick={() => setAdding(!adding)}><Plus size={14} />{adding ? '收起配置' : '新增工具'}</button>}
    </div>
    {adding && <ToolEditor token={token} embedded done={async (tool) => { choose(tool.id, tool.version); setAdding(false); await refresh(); }} />}
    <RefChoices available={available} refs={refs} choose={choose} field="toolRef" />
  </div>;
}

function parseTagText(text: string) {
  return text.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
}

function TagInput({ name, initial, placeholder }: { name: string; initial: string[]; placeholder: string }) {
  const [tags, setTags] = useState<string[]>(initial);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  function addFromText(text: string) {
    const incoming = parseTagText(text);
    if (!incoming.length) return;
    setTags((current) => {
      const next = [...current];
      for (const item of incoming) {
        if (!next.includes(item)) next.push(item);
      }
      return next;
    });
  }

  function commitDraft() {
    if (!draft.trim()) { setDraft(''); return; }
    addFromText(draft);
    setDraft('');
  }

  const serialized = [...tags, ...parseTagText(draft).filter((item) => !tags.includes(item))].join(',');

  return <div className="tag-input" onClick={() => inputRef.current?.focus()}>
    {tags.map((tag) => <span className="tag-chip" key={tag}>
      <span>{tag}</span>
      <button type="button" className="tag-chip-remove" aria-label={`移除 ${tag}`}
        onClick={(event) => { event.stopPropagation(); setTags((current) => current.filter((item) => item !== tag)); }}>
        <X size={11} aria-hidden="true" />
      </button>
    </span>)}
    <input ref={inputRef} type="text" className="tag-input-field" value={draft}
      placeholder={tags.length ? '继续添加…' : placeholder}
      onChange={(event) => {
        const next = event.target.value;
        if (/[,，\n]/.test(next)) {
          addFromText(next);
          setDraft('');
        } else {
          setDraft(next);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commitDraft();
        } else if (event.key === 'Backspace' && !draft && tags.length > 0) {
          setTags((current) => current.slice(0, -1));
        }
      }}
      onBlur={commitDraft} />
    <input type="hidden" name={name} value={serialized} />
  </div>;
}

function RoleManager({ snapshot, person, token, refresh, close, leave }: {
  snapshot: RoomSnapshot; person: Person; token: string; refresh: () => Promise<void>; close: () => void; leave: () => void;
}) {
  const { members, roles, canManageRoles } = snapshot;
  const [editing, setEditing] = useState<RoomRole | 'new' | null>(null);
  const [removing, setRemoving] = useState<Person | null>(null);
  const [deleting, setDeleting] = useState(false);
  const base = '/rooms/' + snapshot.room.id;
  const back = () => { setEditing(null); setDeleting(false); setRemoving(null); };
  const goBack = <button type="button" className="nav-back" onClick={back}><ArrowLeft size={14} />返回群角色</button>;
  if (removing) {
    const self = removing.id === person.id;
    return <Drawer title={self ? '退出群聊' : '移除成员'} onClose={close}>
      {goBack}
      <Form label={self ? '确认退出' : '确认移除'} action={async () => {
        await request(base + '/members/' + removing.id, token, { method: 'DELETE' });
        if (self) leave();
        else back();
        await refresh();
      }}>
        <p>「{removing.name}」离开后将失去本群访问权，所有角色绑定都会解除。未完成的审核将按剩余成员重新计算，已提交的审核记录保留。</p>
        {snapshot.room.ownerId === removing.id && <small>群主将自动转交给最早加入的剩余成员。</small>}
      </Form>
    </Drawer>;
  }

  if (editing && canManageRoles) {
    const role = editing === 'new' ? undefined : editing;
    const path = base + '/roles' + (role ? '/' + role.id : '');
    const affected = snapshot.plans.flatMap((plan) => plan.steps.filter((step) =>
      role && step.reviewerRoleIds?.includes(role.id) && step.status !== 'complete'));
    return <Drawer title={role ? '编辑群角色' : '新建群角色'} onClose={close}>
      {goBack}
      {deleting && role ? <Form key="delete" label="确认删除" action={async () => {
        await request(path, token, { method: 'DELETE', value: { version: role.version } });
        back();
        await refresh();
      }}><p>确认删除「{role.name}」及其成员绑定？已完成的审核记录将保留。</p>
        <button type="button" className="button secondary" onClick={() => setDeleting(false)}>取消</button>
      </Form> : <Form key="edit" label={role ? '保存角色' : '创建角色'} action={async (form) => {
        await request(path, token, { method: role ? 'PUT' : 'POST', value: {
          name: value(form, 'name'), description: value(form, 'description'),
          memberIds: form.getAll('members').map(String), version: role?.version,
        } });
        await refresh();
        back();
      }}>
        <Field label="角色名称"><input required name="name" maxLength={100} defaultValue={role?.name}
          placeholder="例如，产品负责人" autoFocus /></Field>
        <Field label="职责说明" note="主 Agent 会根据名称和职责选择审核角色。">
          <textarea name="description" rows={3} maxLength={500} defaultValue={role?.description} placeholder="例如，确认需求范围和验收标准" />
        </Field>
        <div><div className="field-label">绑定成员 · 可多选</div>
          <div className="check-group">{members.map((member) => <label className="check-row" key={member.id}>
            <input type="checkbox" name="members" value={member.id} defaultChecked={role?.memberIds.includes(member.id)} />
            <Avatar name={member.name} /><span>{member.name}</span>
          </label>)}</div>
        </div>
        <small>角色空缺时，相关草稿无法启动，进行中的任务会停在对应审核点。</small>
        {affected.length > 0 && <p className="role-impact">将影响 {affected.length} 个未完成步骤，包括「{affected[0].title}」。
          如果剩余成员均已确认，流程会自动继续。</p>}
        {role && !affected.length && <div><button type="button" className="text-button" onClick={() => setDeleting(true)}>删除角色</button></div>}
      </Form>}
    </Drawer>;
  }

  return <Drawer title="群角色与成员" onClose={close}>
    <div className="list-intro">
      <p>同一个人可以担任多个角色。每个审核点需要所选角色的全部成员确认，每人只需确认一次。</p>
      {canManageRoles && <button className="button primary small" onClick={() => setEditing('new')}><Plus size={15} />新建角色</button>}
    </div>
    {roles.map((role) => {
      const names = members.filter((member) => role.memberIds.includes(member.id)).map((member) => member.name);
      return <div className="listing" key={role.id}>
        <Users size={16} /><span className="listing-main"><strong>{role.name}</strong>
          {role.description && <small>{role.description}</small>}
          <span className="room-role-names">{names.join('、') || '待分配'}</span>
        </span>
        {role.id === ALL_MEMBERS ? <small>内置</small> : canManageRoles &&
          <button className="button secondary small" aria-label={'编辑' + role.name} onClick={() => setEditing(role)}>编辑</button>}
      </div>;
    })}
    <div className="form-section"><h3>群成员</h3>
      {members.map((member) => <div key={member.id} className="listing"><Avatar name={member.name} />
        <span className="listing-main"><strong>{member.name}{snapshot.room.ownerId === member.id && '（群主）'}</strong><small>{roles.filter((role) =>
          role.id !== ALL_MEMBERS && role.memberIds.includes(member.id)).map((role) => role.name).join('、') || '未分配角色'}</small></span>
        {members.length > 1 && (canManageRoles || person.id === member.id) &&
          <button type="button" className="text-button" onClick={() => setRemoving(member)}>{person.id === member.id ? '退出群聊' : '移除'}</button>}
      </div>)}
    </div>
    {!canManageRoles && <small>群主和管理员可编辑角色与成员绑定。</small>}
  </Drawer>;
}
