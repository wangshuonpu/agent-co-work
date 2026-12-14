import type { RunnerConnection, RoomRunnerStatus } from '../shared/contracts.js';
import type { Store } from './store.js';

// Idle devices poll every 2 s, active devices renew their lease every 10 s.
// Only authenticated requests to this server count as contact.
const offlineAfter = 30_000;

export class RunnerPresence {
  private readonly contacts = new Map<string, number>();
  private readonly staticDevices = new Set<string>();

  constructor(private readonly store: Store) {}

  registerStatic(ids: string[]) {
    for (const id of ids) this.staticDevices.add(id);
  }

  seen(id: string) { this.contacts.set(id, Date.now()); }
  reset(id: string) { this.contacts.delete(id); }

  connection(id: string): RunnerConnection {
    const at = this.contacts.get(id);
    if (at === undefined) return { state: 'unseen', lastSeenAt: null };
    const lastSeenAt = new Date(at).toISOString();
    if (Date.now() - at >= offlineAfter) return { state: 'offline', lastSeenAt };
    const running = this.store.one("SELECT 1 FROM jobs WHERE runner_id = ? AND status = 'running' LIMIT 1", id);
    return { state: running ? 'busy' : 'online', lastSeenAt };
  }

  forRoom(roomId: string, invite: boolean): Record<string, RoomRunnerStatus> {
    // Only expose bindings in this room, never the owner's identity or other grants.
    const bindings = this.store.all<{ id: string }>(`SELECT json_extract(av.config, '$.execution.runnerId') AS id
      FROM room_agents ra JOIN agents a ON a.id = ra.definition_id
      JOIN agent_versions av ON av.agent_id = a.id AND av.version = a.current_version
      WHERE ra.room_id = ? AND json_extract(av.config, '$.execution.mode') = 'runner'
      UNION SELECT runner_id FROM jobs WHERE room_id = ? AND runner_id IS NOT NULL AND status IN ('running', 'queued')`,
    roomId, roomId);
    return Object.fromEntries(bindings.map(({ id }) => [id, this.roomStatus(roomId, id, invite)]));
  }

  private roomStatus(roomId: string, id: string, invite: boolean): RoomRunnerStatus {
    if (!invite) return { state: this.staticDevices.has(id) ? this.connection(id).state : 'missing' };
    const device = this.store.one<{ revoked: number; expires: string; allowed: number }>(`SELECT
      (d.revoked_at IS NOT NULL OR a.disabled_at IS NOT NULL) AS revoked, d.expires_at AS expires,
      EXISTS (SELECT 1 FROM runner_device_rooms dr JOIN room_people p ON p.room_id = dr.room_id
        WHERE dr.device_id = d.id AND dr.room_id = ? AND p.person_id = d.person_id) AS allowed
      FROM runner_devices d JOIN accounts a ON a.person_id = d.person_id WHERE d.id = ?`, roomId, id);
    if (!device) return { state: 'missing' };
    if (device.revoked || Date.parse(device.expires) <= Date.now()) return { state: 'invalid' };
    if (!device.allowed) return { state: 'unauthorized' };
    return { state: this.connection(id).state };
  }
}
