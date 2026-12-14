import { useContext, useEffect, useState } from 'react';
import type { InvitePerson, Person, Room, RunnerDevice } from '../shared/contracts.js';
import { deviceState, MyRunners, runnerLabels } from './runner-status.js';
import { request } from './client.js';
import { Field, Form, value } from './setup.js';
import { Drawer, FormError, Logo, roleName } from './ui.js';

type IssuedToken = { token: string; expiresAt: string; id?: string };

export function InviteLogin({ onLogin }: { onLogin: (person: Person) => void }) {
  const [activate, setActivate] = useState(false);
  return <div className="identity-page">
    <header className="identity-header"><Logo /></header>
    <main className="identity-main">
      <section className="identity-intro">
        <div className="identity-rule" />
        <h1>群聊协作</h1>
        <p>和团队成员、Agent 一起推进任务，在同一个群聊里交流、交付和审核。</p>
      </section>
      <section className="identity-selector" aria-labelledby="account-heading">
        <h2 id="account-heading">{activate ? '邀请注册' : '账号登录'}</h2>
        <Form key={String(activate)} label={activate ? '注册并登录' : '登录'} action={async (form) => {
          const username = value(form, 'username');
          const password = value(form, 'password');
          const person = await request<Person>(activate ? '/invitations/accept' : '/login', '', {
            method: 'POST', value: activate ? { username, password, token: value(form, 'token') } : { name: username, password },
          });
          onLogin(person);
        }}>
          <Field label="用户名"><input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={100} required /></Field>
          <Field label={activate ? '密码（至少 12 个字符）' : '密码'}>
            <input name="password" type="password" autoComplete={activate ? 'new-password' : 'current-password'}
              minLength={activate ? 12 : undefined} maxLength={128} required />
          </Field>
          {activate && <Field label="邀请码"><input name="token" autoComplete="off" spellCheck={false} required /></Field>}
        </Form>
        <button className="text-button access-switch" onClick={() => setActivate(!activate)}>{activate ? '返回登录' : '已有邀请码'}</button>
      </section>
    </main>
  </div>;
}

export function AccessDrawer({ kind, person, rooms, onClose, onPeople }: {
  kind: 'accounts' | 'devices'; person: Person; rooms: Room[]; onClose: () => void; onPeople: () => void;
}) {
  const devices = useContext(MyRunners);
  const [people, setPeople] = useState<InvitePerson[]>([]);
  const items: (InvitePerson | RunnerDevice)[] = kind === 'accounts' ? people : devices?.data ?? [];
  const [issued, setIssued] = useState<IssuedToken>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingDevice, setEditingDevice] = useState<string>();
  const accounts = kind === 'accounts';
  const root = '/' + kind;
  useEffect(() => {
    if (!accounts) return;
    const controller = new AbortController();
    void request<InvitePerson[]>(root, '', { signal: controller.signal }).then(setPeople)
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [root, accounts]);

  async function change(path: string, method: 'POST' | 'DELETE' | 'PUT', data?: { name: string } | { roomIds: string[] }) {
    setBusy(true);
    setError('');
    if (method !== 'PUT') setIssued(undefined);
    try {
      const result = await request<IssuedToken | { ok: true }>(path, '', { method, value: data });
      if ('token' in result) setIssued(result);
      if (accounts) setPeople(await request<InvitePerson[]>(root));
      else devices?.refresh();
      if (method === 'PUT') setEditingDevice(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  return <Drawer title={accounts ? '账号邀请' : '我的 Runner'} onClose={onClose}>
    <div className="list-intro">
      <p>{accounts ? '邀请码可注册一个新成员，有效期 24 小时。' : '状态每 5 秒刷新。服务启动后未收到设备请求时显示尚未连接，连续 30 秒未收到请求时显示离线。'}</p>
      {accounts && <>
        <button className="button primary small" disabled={busy} onClick={() => void change(root + '/invitations', 'POST')}>生成邀请码</button>
        <button className="button secondary small" onClick={onPeople}>添加人员</button>
      </>}
    </div>
    {!accounts && <Form label="生成设备令牌" action={async (form) => { if (!busy) await change(root, 'POST', { name: value(form, 'name') }); }}>
      <Field label="设备名称"><input name="name" placeholder="例如 varsha-mac" maxLength={100} required /></Field>
    </Form>}
    <FormError error={error} />
    {issued && <section className="access-issued" aria-live="polite">
      {issued.id && <p>设备 ID <code>{issued.id}</code></p>}
      <Field label={accounts ? '邀请码（仅展示一次）' : 'COWORK_RUNNER_TOKEN（仅展示一次）'}>
        <input readOnly value={issued.token} onFocus={(event) => event.currentTarget.select()} />
      </Field>
      <small>有效期至 {new Date(issued.expiresAt).toLocaleString()}</small>
    </section>}
    {!accounts && devices?.error && <FormError error={'设备状态获取失败 · ' + devices.error} />}
    {items.map((item) => {
      const path = `${root}/${item.id}`;
      return <div key={item.id}><div className="listing access-listing">
        <span className="listing-main"><strong>{item.name}</strong>
          {'account' in item ? <small>{roleName(item.role)} · {{ active: '已激活', disabled: '已停用', unregistered: '待激活' }[item.account]}
            {item.username && item.username !== item.name && ` · 用户名 ${item.username}`}</small>
            : <>
              <span className={'runner-state runner-' + deviceState(item)}>
                {item.revokedAt ? '已撤销' : deviceState(item) === 'invalid' ? '令牌已过期' : runnerLabels[item.state]}
              </span>
              {item.lastSeenAt && <small>最近联系 {new Date(item.lastSeenAt).toLocaleString()}</small>}
              <small>{item.id} · 有效至 {new Date(item.expiresAt).toLocaleDateString()}</small>
              {!item.roomIds.length && deviceState(item) !== 'invalid' && <small className="runner-unauthorized">尚未授权群聊，无法领取任务</small>}
            </>}
        </span>
        {'account' in item ? (item.account === 'active'
          ? item.id !== person.id && <button className="button secondary small" disabled={busy} onClick={() => {
            if (window.confirm(`停用「${item.name}」及其设备令牌？`)) void change(path, 'DELETE');
          }}>停用</button>
          : <button className="button secondary small" disabled={busy} onClick={() => void change(path + '/invitation', 'POST')}>生成邀请</button>)
          : <><button className="button secondary small" disabled={busy} onClick={() => setEditingDevice(editingDevice === item.id ? undefined : item.id)}>
            授权群聊（{rooms.filter(({ id }) => item.roomIds.includes(id)).length}）
          </button><button className="button secondary small" disabled={busy} onClick={() => {
            if (window.confirm('生成新令牌后，旧令牌将失效。继续？')) void change(path + '/rotate', 'POST');
          }}>换发令牌</button>
          {!item.revokedAt && <button className="button secondary small" disabled={busy} onClick={() => {
            if (window.confirm(`撤销设备「${item.name}」的令牌？`)) void change(path, 'DELETE');
          }}>撤销</button>}</>}
      </div>
        {'roomIds' in item && editingDevice === item.id && <Form label="保存授权" action={async (form) => {
          if (!busy) await change(path + '/rooms', 'PUT', { roomIds: form.getAll('rooms').map(String) });
        }}>
          <small className="muted">设备只领取你授权的群聊任务。群成员可以调用绑定该设备的 Agent。</small>
          {rooms.length ? <div className="access-room-options">{rooms.map(({ id, name }) => <label key={id}>
            <input name="rooms" type="checkbox" value={id} defaultChecked={item.roomIds.includes(id)} /> {name}
          </label>)}</div> : <small className="muted">你还没有加入群聊</small>}
        </Form>}
      </div>;
    })}
  </Drawer>;
}
