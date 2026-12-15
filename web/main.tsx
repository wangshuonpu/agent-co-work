import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowRight, BookOpen, Bot, ChevronRight, FolderOpen, Hash, Laptop, LogOut, Menu, MessagesSquare, PanelRight, Plus, Settings2, Trash2, UserRoundCheck, Users, Wrench,
} from 'lucide-react';
import type { Agent, AuthMode, LiveReply, Person, Room, RoomRunnerStatus, RoomSnapshot, RunnerDevice, Skill, Step, Team, Tool } from '../shared/contracts.js';
import { AccessDrawer, InviteLogin } from './access.js';
import { ApiError, playground, readEvents, request } from './client.js';
import { LibraryDrawer } from './file-library.js';
import { MyRunners, RoomRunners, deviceState, useRunnerPoll } from './runner-status.js';
import { RoomChat, RoomSidebar, type SideTab } from './room.js';
import { Setup, type SetupAction } from './setup.js';
import { TaskDagBanner, TaskDagDockContext } from './task-dag.js';
import { Avatar, FormError, Logo, roleName } from './ui.js';
import { highlightTaskStep, WorkspaceDrawer, type RoomAction } from './workspace.js';
import './style.css';

type Runtime = 'sdk' | 'cli' | 'demo';
type Identity = { token: string; person: Person };
type AppSetup = SetupAction | { kind: 'library' } | { kind: 'accounts' } | { kind: 'devices' };
const storage = playground ? null : window.sessionStorage;
const tokenKey = 'cowork-demo-token';

function Login({ people, onChoose, error, busy, runtime }: {
  people: Person[]; onChoose: (person: Person) => void; error: string; busy: boolean; runtime?: Runtime;
}) {
  return <div className="identity-page">
    <header className="identity-header"><Logo /><span>{playground ? '在线演示' : runtime === 'demo' ? '本机 · 演示模式' : '本机实例'}</span></header>
    <main className="identity-main">
      <section className="identity-intro">
        <div className="identity-rule" />
        <h1>群聊协作</h1>
        <p>和团队成员、Agent 一起推进任务，在同一个群聊里交流、交付和审核。</p>
      </section>
      <section className="identity-selector" aria-labelledby="choose-heading">
        <h2 id="choose-heading">选择身份</h2>
        <p>{playground ? '切换演示身份，继续当前协作。' : '本机试用，选择人员即可进入。'}</p>
        <FormError error={error} />
        {!people.length && !error && <p className="muted">正在读取人员…</p>}
        <div className="identity-options">
          {people.map((person) => <button className="identity-option" key={person.id} disabled={busy} onClick={() => onChoose(person)}>
            <Avatar name={person.name} /><span><strong>{person.name}</strong><small>{roleName(person.role)}</small></span><ArrowRight size={18} />
          </button>)}
        </div>
      </section>
    </main>
  </div>;
}

function App() {
  const [person, setPerson] = useState<Person | null>(null);
  const [token, setToken] = useState('');
  const [authMode, setAuthMode] = useState<AuthMode>();
  const [people, setPeople] = useState<Person[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tools, setTools] = useState<Tool[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [runtime, setRuntime] = useState<Runtime>();
  const [activeRoom, setActiveRoom] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [setup, setSetup] = useState<AppSetup | null>(null);
  const [roomAction, setRoomAction] = useState<RoomAction | null>(null);
  const [deletingRoom, setDeletingRoom] = useState(false);
  const [roomDeleteConfirm, setRoomDeleteConfirm] = useState<{ top: number; right: number } | null>(null);
  const roomDeleteTriggerRef = useRef<HTMLButtonElement>(null);
  const roomDeletePopoverRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<SideTab>('members');
  const [planId, setPlanId] = useState<string | null>(null);
  const [connection, setConnection] = useState(false);
  const [live, setLive] = useState<Record<string, LiveReply>>({});
  const [error, setError] = useState('');
  const [identityBusy, setIdentityBusy] = useState(false);
  const [showPanel, setShowPanel] = useState(false);
  const [showNavigation, setShowNavigation] = useState(false);
  const [hideDetails, setHideDetails] = useState(false);
  const [dockedBannerIds, setDockedBannerIds] = useState<Set<string>>(() => new Set());
  const [pendingMention, setPendingMention] = useState<{ roomId: string; messageId: string; count: number } | null>(null);
  const currentRoom = useRef<string | null>(null);
  const roomsRef = useRef<Room[]>([]);
  roomsRef.current = rooms;
  const cursor = useRef(0);
  const liveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const resetIdentity = useCallback(() => {
    storage?.removeItem(tokenKey);
    setToken('');
    setPerson(null);
    setActiveRoom(null);
    currentRoom.current = null;
    setSnapshot(null);
    setRooms([]);
    setAgents([]);
    setTeams([]);
    setSkills([]);
    setTools([]);
    setSetup(null);
    setRoomAction(null);
    setPendingMention(null);
    setLive({});
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function restore() {
      const health = await request<{ authMode: AuthMode; runtime: Runtime }>('/health', '', options);
      setRuntime(health.runtime);
      if (health.authMode === 'invite') {
        storage?.removeItem(tokenKey);
        try { setPerson(await request<Person>('/identity', '', options)); }
        catch (cause) { if (!(cause instanceof ApiError && cause.status === 401)) throw cause; }
        setAuthMode('invite');
        return;
      }
      setAuthMode('demo');
      const available = await request<Person[]>('/people', '', options);
      setPeople(available);
      const saved = playground ? available[0]?.id : storage?.getItem(tokenKey);
      if (!saved) return;
      try {
        const current = await request<Person>('/identity', saved, options);
        setToken(saved);
        setPerson(current);
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 401) storage?.removeItem(tokenKey);
        else throw cause;
      }
    }
    void restore().catch((cause: Error) => {
      if (controller.signal.aborted) return;
      setError(cause.message);
    });
    return () => controller.abort();
  }, []);

  const onRequestError = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) {
      resetIdentity();
      setError('');
    } else setError(cause instanceof Error ? cause.message : '请求失败');
  }, [resetIdentity]);

  const chooseRoom = useCallback((roomId: string | null) => {
    if (currentRoom.current === roomId) return;
    const targetRoom = roomId ? roomsRef.current.find((room) => room.id === roomId) : undefined;
    setPendingMention(
      roomId && targetRoom && (targetRoom.unreadMentions ?? 0) > 0 && targetRoom.latestMentionMessageId
        ? { roomId, messageId: targetRoom.latestMentionMessageId, count: targetRoom.unreadMentions ?? 0 }
        : null,
    );
    currentRoom.current = roomId;
    setActiveRoom(roomId);
    setSetup((current) => current?.kind === 'roles' || current?.kind === 'invite' ? null : current);
    setSnapshot(null);
    setPlanId(null);
    setTab('members');
    setRoomAction(null);
    setError('');
    setLive({});
    setConnection(false);
    setShowNavigation(false);
    setShowPanel(false);
    setDockedBannerIds(new Set());
    if (roomId && person) storage?.setItem(`cowork-room-${person.id}`, roomId);
  }, [person]);

  const markRoomRead = useCallback(async (roomId: string, seq?: number) => {
    if (!person) return;
    setRooms((current) => current.map((room) => (
      room.id === roomId
        ? { ...room, unreadMentions: 0, latestMentionMessageId: null, latestMentionSeq: null }
        : room
    )));
    setPendingMention((current) => (current?.roomId === roomId ? null : current));
    try {
      await request(`/rooms/${roomId}/read`, token, { method: 'POST', value: seq === undefined ? {} : { seq } });
    } catch {
      // ignore transient read-sync errors
    }
  }, [person, token]);

  const loadCatalog = useCallback(async () => {
    if (!person) return;
    const [allPeople, allAgents, allTeams, allRooms, allSkills, allTools] = await Promise.all([
      request<Person[]>('/people'), request<Agent[]>('/agents', token), request<Team[]>('/teams', token), request<Room[]>('/rooms', token), request<Skill[]>('/skills', token), request<Tool[]>('/tools', token),
    ]);
    setPeople(allPeople);
    setAgents(allAgents);
    setTeams(allTeams);
    setSkills(allSkills);
    setTools(allTools);
    setRooms(allRooms);
    if (!currentRoom.current && allRooms.length) {
      const last = storage?.getItem(`cowork-room-${person.id}`);
      chooseRoom(allRooms.find((room) => room.id === last)?.id ?? allRooms[0].id);
    }
  }, [person, token, chooseRoom]);

  useEffect(() => {
    void loadCatalog().catch(onRequestError);
  }, [loadCatalog, onRequestError]);

  useEffect(() => {
    if (!person) return;
    const stop = new AbortController();
    const timer = setInterval(() => {
      void request<Room[]>('/rooms', token, { signal: stop.signal }).then((next) => {
        if (stop.signal.aborted) return;
        setRooms(next);
        if (!next.some(({ id }) => id === currentRoom.current)) chooseRoom(next[0]?.id ?? null);
      }).catch((cause: unknown) => {
        if (!stop.signal.aborted && cause instanceof ApiError && cause.status === 401) onRequestError(cause);
      });
    }, 2500);
    return () => {
      stop.abort();
      clearInterval(timer);
    };
  }, [chooseRoom, onRequestError, person, token]);

  const refreshRoom = useCallback(async (roomId = currentRoom.current, signal?: AbortSignal) => {
    if (!roomId || !person) return;
    const result = await request<RoomSnapshot>(`/rooms/${roomId}`, token, { signal });
    if (currentRoom.current !== roomId || signal?.aborted) return;
    if (result.cursor < cursor.current) return;
    cursor.current = result.cursor;
    setSnapshot(result);
    // The room stream also carries Agent publications made by other members.
    setAgents((catalog) => {
      const latest = new Map(result.agents.map(({ id, role, definitionId, ...config }) =>
        [definitionId, { ...config, id: definitionId }]));
      if (!catalog.some((agent) => (latest.get(agent.id)?.version ?? 0) > agent.version)) return catalog;
      return catalog.map((agent) => {
        const update = latest.get(agent.id);
        return update && update.version > agent.version ? update : agent;
      });
    });
  }, [person, token]);

  useEffect(() => {
    if (!activeRoom || !person) return;
    const controller = new AbortController();
    currentRoom.current = activeRoom;
    cursor.current = 0;
    let fetching = false;
    let wanted = 0;
    const timers = liveTimers.current;
    async function refresh(seq: number) {
      wanted = Math.max(wanted, seq);
      if (fetching) return;
      fetching = true;
      try {
        do {
          const requested = wanted;
          await refreshRoom(activeRoom, controller.signal);
          if (wanted <= requested || wanted <= cursor.current) break;
        } while (!controller.signal.aborted);
      } catch (cause) {
        if (!controller.signal.aborted) onRequestError(cause);
      } finally {
        fetching = false;
      }
    }
    void refresh(0);
    void readEvents(activeRoom, token, controller.signal, {
      cursor: () => cursor.current, connection: (available) => {
        setConnection(available);
        if (!available) void refresh(cursor.current);
      }, refresh: (seq) => { void refresh(seq); },
      stream: (update) => {
        if (controller.signal.aborted) return;
        const old = timers.get(update.jobId);
        if (old) clearTimeout(old);
        if (!update.done) {
          setLive((current) => ({ ...current, [update.jobId]: update }));
        } else {
          timers.set(update.jobId, setTimeout(() => {
            setLive((current) => {
              const next = { ...current };
              delete next[update.jobId];
              return next;
            });
            timers.delete(update.jobId);
          }, 230));
        }
      },
    });
    return () => {
      controller.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [activeRoom, onRequestError, person, refreshRoom, token]);

  async function chooseIdentity(item: Person) {
    setIdentityBusy(true);
    setError('');
    try {
      const identity = await request<Identity>('/identity', '', { method: 'POST', value: { personId: item.id } });
      storage?.setItem(tokenKey, identity.token);
      setToken(identity.token);
      setPerson(identity.person);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法选择身份');
    } finally {
      setIdentityBusy(false);
    }
  }
  async function signOut() {
    try {
      await request('/sign-out', token, { method: 'POST' });
      setError('');
      resetIdentity();
    } catch (cause) { onRequestError(cause); }
  }
  const showPlan = (id: string | null) => {
    setPlanId(id);
    setTab('tasks');
    setHideDetails(false);
    setShowPanel(true);
  };
  const openSetup = (action: AppSetup) => {
    setRoomAction(null);
    setSetup(action);
  };
  const openRoom = (action: RoomAction) => {
    setSetup(null);
    setRoomAction(action);
  };
  async function refreshAll() {
    await Promise.all([loadCatalog(), refreshRoom()]);
  }

  useEffect(() => {
    if (!roomDeleteConfirm) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (roomDeletePopoverRef.current?.contains(target) || roomDeleteTriggerRef.current?.contains(target)) return;
      setRoomDeleteConfirm(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setRoomDeleteConfirm(null);
    };
    const onDismiss = () => setRoomDeleteConfirm(null);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onDismiss);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onDismiss);
    };
  }, [roomDeleteConfirm]);

  useEffect(() => { setRoomDeleteConfirm(null); }, [activeRoom]);

  function openRoomDeleteConfirm() {
    if (roomDeleteConfirm) { setRoomDeleteConfirm(null); return; }
    const rect = roomDeleteTriggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const top = Math.min(rect.bottom + 8, window.innerHeight - 160);
    const right = Math.min(Math.max(12, window.innerWidth - rect.right), window.innerWidth - 284);
    setRoomDeleteConfirm({ top, right });
  }

  async function deleteRoom(room: Room) {
    if (deletingRoom) return;
    setDeletingRoom(true);
    setError('');
    setRoomDeleteConfirm(null);
    try {
      await request(`/rooms/${room.id}`, token, { method: 'DELETE' });
      setRooms((current) => current.filter(({ id }) => id !== room.id));
      if (currentRoom.current === room.id) chooseRoom(rooms.find(({ id }) => id !== room.id)?.id ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除群聊失败');
    } finally {
      setDeletingRoom(false);
    }
  }

  const invite = authMode === 'invite' && Boolean(person);
  const devices = useRunnerPoll<RunnerDevice[]>(invite ? '/devices' : null, token, person?.id ?? '');
  const connected = devices.data?.filter((d) => ['online', 'busy'].includes(deviceState(d))).length;
  const hasRunner = snapshot?.agents.some((a) => a.execution?.mode === 'runner')
    || snapshot?.chatJobs.some((j) => j.runnerId)
    || snapshot?.plans.some((plan) => plan.steps.some((step) => step.runnerId && ['queued', 'running'].includes(step.status)));
  const roomRunners = useRunnerPoll<Record<string, RoomRunnerStatus>>(
    hasRunner && activeRoom ? `/rooms/${activeRoom}/runner-status` : null, token, person?.id ?? '');

  if (!authMode) return <div className="identity-page"><header className="identity-header"><Logo /></header>
    <main className="identity-selector">{error ? <><FormError error={error} />
      <button className="button secondary" onClick={() => window.location.reload()}>重新连接</button></> : '正在连接工作台…'}</main>
  </div>;
  if (!person && authMode === 'invite') return <InviteLogin onLogin={setPerson} />;
  if (!person) return <Login people={people} onChoose={(item) => void chooseIdentity(item)} error={error}
    busy={identityBusy || Boolean(token)} runtime={runtime} />;

  const membership = rooms.map((room) => room.id).join(',');
  const hasRoom = Boolean(snapshot);
  const showSide = hasRoom && !hideDetails;
  const pendingTitle = rooms.find((room) => room.id === activeRoom)?.name;
  const closeSetup = () => setSetup(null);
  const closeRoomAction = () => setRoomAction(null);
  const retry = (stepId: string) => void request(`/rooms/${activeRoom}/steps/${stepId}/retry`, token, { method: 'POST' })
    .then(() => refreshRoom()).catch((cause: Error) => setError(cause.message));
  const activeBannerPlans = snapshot ? snapshot.plans.filter((item) => item.status === 'active' && item.steps.length > 0 && !dockedBannerIds.has(item.id)) : [];
  const bannerPlan = activeBannerPlans.find((item) => item.id === planId) ?? activeBannerPlans[0] ?? null;
  const dockToPanel = (id: string) => {
    setDockedBannerIds((current) => { const next = new Set(current); next.add(id); return next; });
    showPlan(id);
  };
  const expandToBanner = (id: string) => {
    setDockedBannerIds((current) => { const next = new Set(current); next.delete(id); return next; });
    setPlanId(id);
  };
  const focusBannerStep = (targetPlanId: string, step: Step) => {
    showPlan(targetPlanId);
    requestAnimationFrame(() => {
      setTimeout(() => highlightTaskStep(step.id), 40);
    });
  };
  const dockContext = {
    isBannerActive: (id: string) => bannerPlan?.id === id,
    dockToPanel,
    expandToBanner,
  };

  return <MyRunners.Provider value={invite ? devices : null}>
    <RoomRunners.Provider value={roomRunners.data ?? {}}>
    <TaskDagDockContext.Provider value={dockContext}><div className={`workspace ${showSide ? 'with-details' : ''} ${showPanel ? 'mobile-panel-open' : ''} ${showNavigation ? 'navigation-open' : ''}`}>
    <aside className="navigation">
      <div className="nav-top"><Logo /><button className="icon-button mobile-nav-close" aria-label="关闭菜单" onClick={() => setShowNavigation(false)}><Menu size={20} /></button></div>
      <div className="nav-actions">
        <button className="button primary full" onClick={() => openSetup({ kind: 'room' })}><Plus size={17} />新建群聊</button>
        <button className="button secondary full" onClick={() => openSetup({ kind: 'team' })}><Users size={17} />新建智能团队</button>
      </div>
      <div className="nav-scroll">
        <section className="nav-section">
          <button className="nav-item" onClick={() => openSetup({ kind: 'library' })}>
            <FolderOpen size={17} /><span>我的资料库</span><ChevronRight size={14} />
          </button>
          {invite && <button className="nav-item" onClick={() => openSetup({ kind: 'devices' })}>
            <Laptop size={17} /><span>我的 Runner</span>
            <small className={connected ? 'runner-online' : 'muted'}>{devices.error ? '状态未知' : connected == null ? '…' : connected + ' 在线'}</small>
          </button>}
        </section>
        <section className="nav-section">
          <h2>
            <span className="nav-section-title">
              群聊
              {rooms.some((room) => (room.unreadMentions ?? 0) > 0) && <i className="nav-section-dot" aria-hidden="true" />}
            </span>
            <small>{rooms.length}</small>
          </h2>
          {rooms.length ? rooms.map((room) => {
            const unreadMentions = room.unreadMentions ?? 0;
            return <button key={room.id} className={`nav-item ${room.id === activeRoom ? 'active' : ''} ${unreadMentions > 0 ? 'has-mention' : ''}`}
              aria-current={room.id === activeRoom ? 'page' : undefined}
              aria-label={unreadMentions > 0 ? `${room.name}，有人@我（${unreadMentions} 条）` : room.name}
              onClick={() => chooseRoom(room.id)}>
              <span className="nav-room-icon">
                <Hash size={16} />
                {unreadMentions > 0 && <i className="nav-unread-dot" aria-hidden="true" />}
              </span>
              <span className="nav-room-name">{room.name}</span>
              {unreadMentions > 0 && <span className="nav-mention-tag">{unreadMentions > 1 ? `有人@我 ${unreadMentions}` : '有人@我'}</span>}
            </button>;
          })
            : <p>还没有群聊</p>}
        </section>
        <section className="nav-section nav-settings">
          <h2>智能体</h2>
          <button className="nav-item" onClick={() => openSetup({ kind: 'teams' })}><Users size={17} /><span>智能团队</span><ChevronRight size={14} /></button>
          <button className="nav-item" onClick={() => openSetup({ kind: 'agents' })}><Bot size={17} /><span>Agent 库</span><ChevronRight size={14} /></button>
        </section>
      </div>
      <section className="nav-toolbox" aria-label="工具箱">
        <div className="nav-toolbox-head"><h2>工具箱</h2></div>
        <div className="nav-toolbox-grid">
          <button className="nav-toolbox-item" onClick={() => openSetup({ kind: 'tools' })}>
            <Wrench size={14} aria-hidden="true" />
            <span>工具库</span>
            {tools.length > 0 && <small>{tools.length}</small>}
          </button>
          <button className="nav-toolbox-item" onClick={() => openSetup({ kind: 'skills' })}>
            <BookOpen size={14} aria-hidden="true" />
            <span>Skill 库</span>
            {skills.length > 0 && <small>{skills.length}</small>}
          </button>
        </div>
      </section>
      <div className="account">
        <Avatar name={person.name} /><span><strong>{person.name}</strong><small>{roleName(person.role)}</small></span>
        <div className="account-actions">
          {authMode === 'invite' && <button className="icon-button" aria-label="我的 Runner" title="我的 Runner"
            onClick={() => openSetup({ kind: 'devices' })}><Laptop size={16} /></button>}
          {person.role === 'admin' && (authMode === 'invite'
            ? <button className="icon-button" aria-label="账号邀请" title="账号邀请" onClick={() => openSetup({ kind: 'accounts' })}><UserRoundCheck size={16} /></button>
            : <button className="icon-button account-admin-button" aria-label="人员管理" title="人员管理"
              onClick={() => openSetup({ kind: 'people' })}><Settings2 size={16} /></button>)}
          <button className="icon-button" aria-label={authMode === 'invite' ? '退出登录' : '切换身份'}
            title={authMode === 'invite' ? '退出登录' : '切换身份'} onClick={() => void signOut()}><LogOut size={17} /></button>
        </div>
      </div>
    </aside>
    <main className="conversation">
      <header className="conversation-header">
        <button className="icon-button mobile-menu" aria-label="打开菜单" onClick={() => setShowNavigation(true)}><Menu size={20} /></button>
        <div className="header-main">
          {activeRoom ? <><span className="header-hash"><Hash size={21} /></span><div><h1>{snapshot?.room.name || pendingTitle || '群聊'}</h1>
            {snapshot && <p>{snapshot.members.length} 位成员 · {snapshot.room.teamName}</p>}</div></>
            : <h1>工作台</h1>}
        </div>
        {!playground && runtime === 'demo' && <span className="connect-status demo-status">演示模式</span>}
        {!playground && activeRoom && <span className="connect-status"><i className={connection ? 'online' : ''} />{connection ? '已连接' : '连接中'}</span>}
        {hasRoom && <button className="button secondary small" onClick={() => openRoom({ kind: 'logs' })}>
          <Activity size={15} />Agent 日志</button>}
        {snapshot && person.role === 'admin' && <button ref={roomDeleteTriggerRef} type="button" className="icon-button room-delete-button" title="删除群聊" aria-label="删除群聊"
          aria-expanded={Boolean(roomDeleteConfirm)} disabled={deletingRoom} onClick={openRoomDeleteConfirm}><Trash2 size={17} /></button>}
        {snapshot && roomDeleteConfirm && createPortal(
          <div ref={roomDeletePopoverRef} className="task-confirm-popover task-confirm-popover-below" role="dialog" aria-label="确认删除群聊"
            style={{ top: roomDeleteConfirm.top, right: roomDeleteConfirm.right }}>
            <div className="task-confirm-head">
              <Trash2 size={14} aria-hidden="true" />
              <strong>删除群聊？</strong>
            </div>
            <p className="task-confirm-desc">将永久删除「{snapshot.room.name}」，成员将无法访问其中的消息、任务和资料。</p>
            <div className="review-confirm-actions">
              <button type="button" className="button secondary small" disabled={deletingRoom} onClick={() => setRoomDeleteConfirm(null)}>取消</button>
              <button type="button" className="button small review-btn-reject" disabled={deletingRoom} onClick={() => void deleteRoom(snapshot.room)}>
                {deletingRoom ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>,
          document.body,
        )}
        {hasRoom && <button className="icon-button detail-toggle" title="群聊详情" aria-label="群聊详情"
          onClick={() => { setHideDetails((current) => window.innerWidth > 760 ? !current : false); setShowPanel((current) => !current); }}><PanelRight size={19} /></button>}
      </header>
      {playground && <aside className="playground-bar">
        <strong>在线演示</strong>
        <span>模拟回复 · 数据仅在本页有效</span>
        <button onClick={() => { if (window.confirm('清空本页的演示数据，恢复初始场景？')) window.location.reload(); }}>重置</button>
      </aside>}
      {snapshot && bannerPlan && <TaskDagBanner plan={bannerPlan} plans={activeBannerPlans} agents={snapshot.agents} members={snapshot.members}
        onSelectPlan={showPlan} onStep={focusBannerStep} onMinimize={dockToPanel} />}
      <FormError error={error} />
      {snapshot && <RoomChat key={snapshot.room.id} membership={membership} snapshot={snapshot} actor={person} token={token} live={live}
        unreadMention={pendingMention?.roomId === snapshot.room.id ? pendingMention : null}
        onMarkRead={(seq) => void markRoomRead(snapshot.room.id, seq)}
        open={openRoom} changed={() => refreshRoom()} selectPlan={showPlan} error={setError} />}
      {!snapshot && (activeRoom ? <div className="workspace-empty"><p>正在读取群聊…</p></div> :
        <div className="workspace-empty"><div className="empty-symbol"><MessagesSquare size={28} strokeWidth={1.4} /></div>
          <h2>开始群聊协作</h2><p>创建群聊，邀请成员并选择一个智能团队。</p>
          <button className="button primary" onClick={() => openSetup({ kind: 'room' })}><Plus size={16} />新建群聊</button>
          {teams.length === 0 && <button className="text-button" onClick={() => openSetup({ kind: 'team' })}>先创建智能团队<ArrowRight size={15} /></button>}
        </div>)}
    </main>
    {showSide && snapshot && <RoomSidebar snapshot={snapshot} person={person} token={token} changed={() => refreshRoom()} tab={tab} selectTab={setTab} planId={planId}
      selectPlan={showPlan} open={openRoom} invite={() => openSetup({ kind: 'invite' })} manageRoles={() => openSetup({ kind: 'roles' })} retry={retry} close={() => setShowPanel(false)}
      openAgent={(definitionId) => {
        const found = agents.find((item) => item.id === definitionId);
        if (found) openSetup({ kind: 'agent', agent: found });
      }}
      canOpenAgent={(definitionId) => agents.some((item) => item.id === definitionId)} />}
    {showNavigation && <button className="mobile-backdrop" aria-label="关闭菜单" onClick={() => setShowNavigation(false)} />}
    {setup && (setup.kind === 'library'
      ? <LibraryDrawer token={token} close={closeSetup} rooms={rooms} />
      : setup.kind === 'accounts' || setup.kind === 'devices'
      ? <AccessDrawer key={setup.kind} kind={setup.kind} person={person} rooms={rooms} onClose={closeSetup} onPeople={() => openSetup({ kind: 'people' })} />
      : <Setup key={setup.kind} action={setup} token={token} person={person} people={people} agents={agents} teams={teams} skills={skills} tools={tools}
        snapshot={snapshot} open={openSetup} close={authMode === 'invite' && setup.kind === 'people' ? () => openSetup({ kind: 'accounts' }) : closeSetup}
        refresh={refreshAll} onRoom={chooseRoom} />)}
    {roomAction && snapshot && <WorkspaceDrawer membership={membership} rooms={rooms} actor={person} key={roomAction.kind} action={roomAction} snapshot={snapshot} token={token}
      close={closeRoomAction} open={openRoom} changed={() => refreshRoom()} />}
  </div></TaskDagDockContext.Provider>
    </RoomRunners.Provider>
  </MyRunners.Provider>;
}

createRoot(document.getElementById('root')!).render(<App />);
