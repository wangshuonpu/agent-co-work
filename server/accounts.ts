import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent, AgentExecution, InvitePerson, Person, RunnerDevice } from '../shared/contracts.js';
import type { Project } from './project.js';
import { id, now, Problem } from './store.js';

const secret = () => randomBytes(32).toString('hex');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const tokenPattern = /^[a-f0-9]{64}$/;
const SESSION_MS = 24 * 60 * 60 * 1000;
const INVITE_MS = SESSION_MS;
const scryptParams = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const loopback = (address?: string) => ['127.0.0.1', '::1'].includes(address?.replace(/^::ffff:/, '') ?? '');

export function inviteOrigin(raw: string | undefined) {
  let url: URL;
  try { url = new URL(raw ?? ''); }
  catch { throw new Error('邀请登录需要设置 COWORK_PUBLIC_ORIGIN'); }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('COWORK_PUBLIC_ORIGIN 须为 HTTPS 源地址，本机或 SSH 隧道可使用回环 HTTP 地址');
  }
  return url;
}

export class Accounts {
  private readonly limits = new Map<string, { until: number; count: number }>();
  private hashing = 0;

  constructor(private readonly project: Project, readonly origin: URL) {}
  private get store() { return this.project.store; }
  private get secure() { return this.origin.protocol === 'https:'; }
  private get cookieName() { return this.secure ? '__Host-cowork-session' : 'cowork-local-session'; }

  checkConnection(request: IncomingMessage) {
    if (!loopback(request.socket?.remoteAddress) || request.headers.host !== this.origin.host
        || (this.secure && request.headers['x-forwarded-proto'] !== 'https')) {
      throw new Problem(403, '请使用配置的入口地址访问');
    }
  }

  checkWebRequest(request: IncomingMessage) {
    this.checkConnection(request);
    const origin = request.headers.origin;
    if ((origin || !['GET', 'HEAD'].includes(request.method ?? '')) && origin !== this.origin.origin) {
      throw new Problem(403, '此服务仅接受同源请求');
    }
  }

  limitAuthentication(request: IncomingMessage) {
    const supplied = this.secure ? request.headers['x-real-ip'] : request.socket?.remoteAddress;
    const ip = typeof supplied === 'string' && /^[0-9a-f.:]{1,64}$/i.test(supplied) ? supplied : 'unknown';
    const time = Date.now();
    for (const [key, entry] of this.limits) if (entry.until <= time) this.limits.delete(key);
    const current = this.limits.get(ip);
    if (current) {
      if (current.count >= 12) throw new Problem(429, '尝试过多，请稍后再试');
      current.count++;
    } else {
      if (this.limits.size >= 1000) throw new Problem(429, '尝试过多，请稍后再试');
      this.limits.set(ip, { count: 1, until: time + 60_000 });
    }
  }

  private async passwordHash(password: string, salt: string) {
    if (this.hashing >= 4) throw new Problem(429, '尝试过多，请稍后再试');
    this.hashing++;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        scrypt(password, salt, 64, scryptParams, (error, hash) => error ? reject(error) : resolve(hash));
      });
    } finally {
      this.hashing--;
    }
  }

  private cookieToken(request: IncomingMessage) {
    const prefix = this.cookieName + '=';
    const token = request.headers.cookie?.split(';').map((item) => item.trim())
      .find((item) => item.startsWith(prefix))?.slice(prefix.length);
    return token && tokenPattern.test(token) ? token : undefined;
  }

  actor(request: IncomingMessage): Person {
    const token = this.cookieToken(request);
    const account = token && this.store.one<{ id: string }>(`SELECT a.person_id AS id FROM account_sessions s
      JOIN accounts a ON a.person_id = s.person_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND a.disabled_at IS NULL`, digest(token), now());
    if (!account) throw new Problem(401, '请先登录');
    return this.project.person(account.id);
  }

  signIn(response: ServerResponse, person: Person) {
    const token = secret();
    const expiresAt = new Date(Date.now() + SESSION_MS).toISOString();
    this.store.transaction(() => {
      if (!this.store.one('SELECT 1 FROM accounts WHERE person_id = ? AND disabled_at IS NULL', person.id)) {
        throw new Problem(401, '请先登录');
      }
      this.store.run('DELETE FROM account_sessions WHERE expires_at <= ?', now());
      this.store.run('INSERT INTO account_sessions (token_hash, person_id, expires_at) VALUES (?, ?, ?)', digest(token), person.id, expiresAt);
    });
    this.writeCookie(response, token, SESSION_MS / 1000);
    return person;
  }

  signOut(request: IncomingMessage, response: ServerResponse) {
    const token = this.cookieToken(request);
    if (token) this.store.run('DELETE FROM account_sessions WHERE token_hash = ?', digest(token));
    this.writeCookie(response, '', 0);
    return { ok: true };
  }

  private writeCookie(response: ServerResponse, token: string, maxAge: number) {
    response.setHeader('Set-Cookie', `${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.secure ? '; Secure' : ''}`);
  }

  async login(username: string, password: string) {
    const account = this.store.one<{ personId: string; salt: string; hash: string }>(`SELECT person_id AS personId,
      salt, password_hash AS hash FROM accounts WHERE username = ? AND disabled_at IS NULL`, username);
    const hash = await this.passwordHash(password, account?.salt ?? 'invalid-account-salt');
    if (!account || !timingSafeEqual(hash, Buffer.from(account.hash, 'hex'))) throw new Problem(401, '账号或密码错误');
    const valid = this.store.one('SELECT 1 FROM accounts WHERE person_id = ? AND password_hash = ? AND disabled_at IS NULL',
      account.personId, account.hash);
    if (!valid) throw new Problem(401, '账号或密码错误');
    return this.project.person(account.personId);
  }

  invitePeople(actor: Person): InvitePerson[] {
    this.requireAdmin(actor);
    return this.store.all(`SELECT p.id, p.name, p.role, a.username, CASE
      WHEN a.person_id IS NULL THEN 'unregistered' WHEN a.disabled_at IS NOT NULL THEN 'disabled' ELSE 'active' END AS account
      FROM people p LEFT JOIN accounts a ON a.person_id = p.id ORDER BY p.rowid`);
  }

  issueInvite(actor: Person, personId: string) {
    this.requireAdmin(actor);
    const person = this.project.person(personId);
    const token = secret();
    const expiresAt = new Date(Date.now() + INVITE_MS).toISOString();
    return this.store.transaction(() => {
      if (this.store.one('SELECT 1 FROM accounts WHERE person_id = ? AND disabled_at IS NULL', person.id)) {
        throw new Problem(409, '该账号已经激活');
      }
      this.store.run(`INSERT INTO account_invites (person_id, token_hash, expires_at) VALUES (?, ?, ?)
        ON CONFLICT(person_id) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at`, person.id, digest(token), expiresAt);
      return { token, expiresAt };
    });
  }

  issueRegistrationInvite(actor: Person) {
    this.requireAdmin(actor);
    const token = secret();
    const expiresAt = new Date(Date.now() + INVITE_MS).toISOString();
    return this.store.transaction(() => {
      this.store.run('DELETE FROM account_registration_invites WHERE expires_at <= ?', now());
      this.store.run('INSERT INTO account_registration_invites VALUES (?, ?)', digest(token), expiresAt);
      return { token, expiresAt };
    });
  }

  async acceptInvite(token: string, username: string, password: string) {
    const tokenHash = digest(token);
    const find = () => {
      const at = now();
      const pending = this.store.one<{ personId: string | null }>(`SELECT person_id AS personId
        FROM account_invites WHERE token_hash = ? AND expires_at > ?
        UNION ALL SELECT NULL FROM account_registration_invites WHERE token_hash = ? AND expires_at > ?`, tokenHash, at, tokenHash, at);
      if (!pending) throw new Problem(400, '邀请码无效或已过期');
      return pending;
    };
    find();
    const salt = randomBytes(16).toString('hex');
    const hash = (await this.passwordHash(password, salt)).toString('hex');
    return this.store.transaction(() => {
      const pending = find();
      const personId = pending.personId ?? id();
      if (this.store.one('SELECT 1 FROM accounts WHERE username = ? AND person_id <> ?', username, personId)
          || (!pending.personId && this.store.one('SELECT 1 FROM people WHERE name = ?', username))) {
        throw new Problem(409, '该用户名已被使用');
      }
      if (!pending.personId) {
        this.store.run("INSERT INTO people (id, name, role) VALUES (?, ?, 'member')", personId, username);
        this.store.run('DELETE FROM account_registration_invites WHERE token_hash = ?', tokenHash);
      } else {
        this.store.run('DELETE FROM account_invites WHERE token_hash = ?', tokenHash);
      }
      this.store.run(`INSERT INTO accounts (person_id, password_hash, salt, username) VALUES (?, ?, ?, ?)
        ON CONFLICT(person_id) DO UPDATE SET password_hash = excluded.password_hash, salt = excluded.salt,
        username = excluded.username, disabled_at = NULL`, personId, hash, salt, username);
      return this.project.person(personId);
    });
  }

  disable(actor: Person, personId: string) {
    this.requireAdmin(actor);
    if (actor.id === personId) throw new Problem(409, '请由其他管理员停用此账号');
    return this.store.transaction(() => {
      const at = now();
      const updated = this.store.run('UPDATE accounts SET disabled_at = ? WHERE person_id = ? AND disabled_at IS NULL', at, personId);
      if (!updated.changes) throw new Problem(404, '有效账号不存在');
      this.store.run('DELETE FROM account_sessions WHERE person_id = ?', personId);
      this.store.run('DELETE FROM account_invites WHERE person_id = ?', personId);
      this.store.run('UPDATE runner_devices SET revoked_at = ? WHERE person_id = ? AND revoked_at IS NULL', at, personId);
      return { ok: true };
    });
  }

  private requireAdmin(actor: Person) {
    if (actor.role !== 'admin') throw new Problem(403, '仅管理员可管理邀请和账号');
  }

  devices(actor: Person): RunnerDevice[] {
    return this.store.all<Pick<RunnerDevice, 'id' | 'name' | 'expiresAt' | 'revokedAt'>>(`SELECT id, name, expires_at AS expiresAt, revoked_at AS revokedAt
      FROM runner_devices WHERE person_id = ? ORDER BY rowid DESC`, actor.id).map((device) => ({
      ...device, ...this.project.runners.connection(device.id),
      roomIds: this.store.all<{ id: string }>('SELECT room_id AS id FROM runner_device_rooms WHERE device_id = ?', device.id)
        .map(({ id }) => id),
    }));
  }

  setDeviceRooms(actor: Person, deviceId: string, roomIds: string[]) {
    return this.store.transaction(() => {
      if (!this.store.one('SELECT 1 FROM runner_devices WHERE id = ? AND person_id = ?', deviceId, actor.id)) {
        throw new Problem(404, '设备不存在');
      }
      const rooms = [...new Set(roomIds)];
      for (const roomId of rooms) this.project.room(roomId, actor.id);
      this.store.run('DELETE FROM runner_device_rooms WHERE device_id = ?', deviceId);
      for (const roomId of rooms) this.store.run('INSERT INTO runner_device_rooms VALUES (?, ?)', deviceId, roomId);
      return { ok: true };
    });
  }

  checkDeviceRoom(deviceId: string, personId: string, roomId: string) {
    this.project.room(roomId, personId);
    if (!this.store.one('SELECT 1 FROM runner_device_rooms WHERE device_id = ? AND room_id = ?', deviceId, roomId)) {
      throw new Problem(403, '设备所有者未授权此群聊');
    }
  }

  issueDevice(actor: Person, name: string, deviceId?: string) {
    const id = deviceId ?? 'runner-' + randomBytes(12).toString('hex');
    const token = secret();
    const expiresAt = new Date(Date.now() + 90 * SESSION_MS).toISOString();
    return this.store.transaction(() => {
      if (deviceId) {
        const result = this.store.run(`UPDATE runner_devices SET token_hash = ?, revoked_at = NULL, expires_at = ?
          WHERE id = ? AND person_id = ?`, digest(token), expiresAt, id, actor.id);
        if (!result.changes) throw new Problem(404, '设备不存在');
      } else {
        this.store.run('INSERT INTO runner_devices (id, person_id, name, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)',
          id, actor.id, name, digest(token), expiresAt);
      }
      this.project.runners.reset(id);
      return { id, token, expiresAt };
    });
  }

  revokeDevice(actor: Person, id: string) {
    const result = this.store.run('UPDATE runner_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND person_id = ?',
      now(), id, actor.id);
    if (!result.changes) throw new Problem(404, '设备不存在');
    this.project.runners.reset(id);
    return { ok: true };
  }

  deviceForToken(token: string) {
    if (!tokenPattern.test(token)) return;
    return this.store.one<{ id: string; personId: string }>(`SELECT d.id, d.person_id AS personId FROM runner_devices d
      JOIN accounts a ON a.person_id = d.person_id WHERE d.token_hash = ? AND d.revoked_at IS NULL AND d.expires_at > ?
      AND a.disabled_at IS NULL`, digest(token), now());
  }

  checkAssignment(actor: Person, execution?: AgentExecution, previous?: Agent) {
    const current = previous?.execution;
    if (current?.mode === 'runner') {
      const device = this.store.one<{ ownerId: string }>('SELECT person_id AS ownerId FROM runner_devices WHERE id = ?', current.runnerId);
      const unbind = actor.role === 'admin' && execution?.mode !== 'runner';
      if (device && device.ownerId !== actor.id && !unbind) throw new Problem(403, '仅设备所有者可以修改绑定该设备的 Agent');
    }
    if (execution?.mode === 'runner' && !this.store.one(`SELECT 1 FROM runner_devices
      WHERE id = ? AND person_id = ? AND revoked_at IS NULL AND expires_at > ?`, execution.runnerId, actor.id, now())) {
      throw new Problem(403, '请选择自己名下的有效设备');
    }
  }
}
