import { ALL_MEMBERS, reviewMembers, type RoomRole, type StepInput } from '../shared/contracts.js';
import { id, Problem, type Store } from './store.js';

type RoleInput = Omit<RoomRole, 'id' | 'version'>;
const allName = '全体成员';

export class RoomRoles {
  constructor(private store: Store) {}

  canManage(roomId: string, personId: string) {
    return Boolean(this.store.one(`SELECT 1 FROM rooms r JOIN room_people m ON m.room_id = r.id
      JOIN people p ON p.id = m.person_id WHERE r.id = ? AND p.id = ? AND (p.role = 'admin' OR r.owner_id = p.id)`, roomId, personId));
  }

  private memberIds(roomId: string) {
    return this.store.all<{ id: string }>('SELECT person_id AS id FROM room_people WHERE room_id = ? ORDER BY rowid', roomId)
      .map(({ id }) => id);
  }

  list(roomId: string): RoomRole[] {
    const roles = this.store.all<Omit<RoomRole, 'memberIds'>>(
      'SELECT id, name, description, version FROM room_roles WHERE room_id = ? ORDER BY rowid', roomId);
    const members = this.store.all<{ roleId: string; personId: string }>(
      'SELECT role_id AS roleId, person_id AS personId FROM room_role_members WHERE room_id = ? ORDER BY rowid', roomId);
    const byRole = new Map<string, string[]>();
    for (const { roleId, personId } of members) {
      if (!byRole.has(roleId)) byRole.set(roleId, []);
      byRole.get(roleId)!.push(personId);
    }
    return [
      { id: ALL_MEMBERS, name: allName, description: '随群成员自动更新', version: 1, memberIds: this.memberIds(roomId) },
      ...roles.map((role) => ({ ...role, memberIds: byRole.get(role.id) ?? [] })),
    ];
  }

  // Called inside the transaction that also reconciles outstanding approvals.
  save(roomId: string, input: RoleInput, roleId?: string, version?: number): RoomRole {
    const roles = this.list(roomId);
    const members = new Set(roles.find((r) => r.id === ALL_MEMBERS)!.memberIds);
    const memberIds = [...new Set(input.memberIds)];
    if (memberIds.some((personId) => !members.has(personId))) throw new Problem(400, '只能绑定当前群成员');
    if (roleId === ALL_MEMBERS) throw new Problem(400, '全体成员由系统维护');
    if (roles.some((role) => role.id !== roleId && role.name.toLowerCase() === input.name.toLowerCase())) {
      throw new Problem(409, '群内已有同名角色');
    }
    if (roleId) {
      if (!this.store.run(`UPDATE room_roles SET name = ?, description = ?, version = version + 1
        WHERE room_id = ? AND id = ? AND version = ?`, input.name, input.description, roomId, roleId, version ?? 0).changes) {
        throw new Problem(409, '角色已更新，请重新打开后编辑');
      }
      this.store.run('DELETE FROM room_role_members WHERE room_id = ? AND role_id = ?', roomId, roleId);
    } else {
      roleId = id();
      this.store.run('INSERT INTO room_roles (id, room_id, name, description) VALUES (?, ?, ?, ?)',
        roleId, roomId, input.name, input.description);
    }
    for (const personId of memberIds) this.store.run('INSERT INTO room_role_members VALUES (?, ?, ?)', roomId, roleId, personId);
    return { ...input, memberIds, id: roleId, version: (version ?? 0) + 1 };
  }

  remove(roomId: string, roleId: string, version: number) {
    if (this.store.one(`SELECT 1 FROM steps s JOIN plans p ON s.plan_id = p.id, json_each(s.config, '$.reviewerRoleIds') ref
      WHERE p.room_id = ? AND p.deleted_at IS NULL AND s.status <> 'complete' AND ref.value = ?`, roomId, roleId)) {
      throw new Problem(409, '未完成的步骤仍在使用该角色，可更换成员');
    }
    if (!this.store.run('DELETE FROM room_roles WHERE room_id = ? AND id = ? AND version = ?', roomId, roleId, version).changes) {
      throw new Problem(409, '该角色已更新或无法删除');
    }
  }

  // Domain skills refer to reusable names, individual plans pin room-local IDs.
  named(roomId: string, name: string) {
    return this.list(roomId).find((role) => role.name.toLowerCase() === name.toLowerCase())
      ?? this.save(roomId, { name, description: '领域流程要求的审核角色', memberIds: [] });
  }

  // Convert old person-based requests to editable roles without changing any existing binding.
  assigned(roomId: string, title: string, memberIds: string[]) {
    const roles = this.list(roomId);
    const base = title.slice(0, 88) + '审核人';
    for (let i = 1; ; i++) {
      const name = i === 1 ? base : base + ' ' + i;
      const role = roles.find((r) => r.name.toLowerCase() === name.toLowerCase());
      if (!role) return this.save(roomId, { name, description: '', memberIds });
      if (role.memberIds.length === memberIds.length && role.memberIds.every((id) => memberIds.includes(id))) return role;
    }
  }

  normalize(roomId: string, input: StepInput, authorId?: string | null, required: string[] = []): StepInput {
    const { reviewerIds, reviewerId, reviewAll, reviewerRoleIds, ...step } = input;
    const ids = new Set(reviewerRoleIds);
    if (reviewAll) ids.add(ALL_MEMBERS);
    const requiresReview = Boolean(step.requiresReview || ids.size || reviewerIds?.length);
    const legacy = reviewMembers({ reviewerIds, reviewerId });
    if (requiresReview && !ids.size && legacy.length) ids.add(this.assigned(roomId, step.title, legacy).id);
    for (const roleId of required) ids.add(roleId);
    if (requiresReview && !ids.size) ids.add(this.assigned(roomId, step.title, authorId ? [authorId] : []).id);
    if (ids.size) {
      const valid = new Set(this.list(roomId).map((role) => role.id));
      for (const roleId of ids) if (!valid.has(roleId)) throw new Problem(400, `「${step.title}」引用的审核角色不在本群`);
    }
    return { ...step, requiresReview, reviewerRoleIds: [...ids] };
  }

  migrate() {
    this.store.transaction(() => {
      const rows = this.store.all<{ id: string; roomId: string; config: string }>(`SELECT s.id, p.room_id AS roomId, s.config
        FROM steps s JOIN plans p ON p.id = s.plan_id JOIN rooms r ON r.id = p.room_id
        WHERE r.deleted_at IS NULL AND p.deleted_at IS NULL AND p.status IN ('draft','active')
        AND s.status <> 'complete' AND json_extract(s.config,'$.requiresReview') = 1
        AND json_type(s.config,'$.reviewerRoleIds') IS NULL`);
      for (const row of rows) {
        const step = JSON.parse(row.config) as StepInput;
        const members = this.memberIds(row.roomId);
        const reviewerIds = reviewMembers(step).filter((id) => members.includes(id));
        const config = this.normalize(row.roomId, { ...step, reviewerIds });
        this.store.run('UPDATE steps SET config = ? WHERE id = ?', JSON.stringify(config), row.id);
      }
    });
  }
}
