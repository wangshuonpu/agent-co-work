import type { AttachmentInput, FileRef, LibraryItem, MessageAttachment, Person, ResourceVersion } from '../shared/contracts.js';
import type { Project } from './project.js';
import { id, now, Problem } from './store.js';
import { decodeResourceFile, type ResourceFileInput } from './team-resources.js';

const personal = `SELECT f.id AS id, v.name, 'file' AS kind, v.mime, v.version, v.created_at AS updatedAt,
  p.name AS authorName, length(v.content) AS size, 'private' AS visibility, NULL AS roomId, NULL AS roomName
  FROM personal_files f JOIN people p ON p.id = f.owner_id
  JOIN personal_file_versions v ON v.file_id = f.id AND v.version = f.current_version
  WHERE f.owner_id = ?`;

export class FileLibrary {
  constructor(private readonly project: Project) {}
  private get store() { return this.project.store; }

  list(actor: Person): LibraryItem[] {
    return this.store.all(`${personal}
      UNION ALL
      SELECT r.id, r.name, r.kind, v.mime, v.version, r.updated_at, v.author_name, length(v.content),
        'room', g.id, g.name
      FROM room_people m JOIN rooms g ON g.id = m.room_id
      JOIN resources r ON r.room_id = g.id
      JOIN resource_versions v ON v.resource_id = r.id AND v.version = r.current_version
      WHERE m.person_id = ? AND g.deleted_at IS NULL AND r.deleted_at IS NULL AND r.kind IN ('file', 'artifact')
      ORDER BY updatedAt DESC, id`, actor.id, actor.id);
  }

  private owned(actor: Person, fileId: string) {
    const file = this.store.one<LibraryItem>(personal + ' AND f.id = ?', actor.id, fileId);
    if (!file) throw new Problem(404, '个人文件不存在');
    return file;
  }

  versions(actor: Person, fileId: string): ResourceVersion[] {
    const file = this.owned(actor, fileId);
    return this.store.all(`SELECT version, name, mime, length(content) AS size, created_at AS createdAt, ? AS authorName
      FROM personal_file_versions WHERE file_id = ? ORDER BY version DESC`, file.authorName, fileId);
  }

  content(actor: Person, fileId: string, version?: number) {
    const file = this.owned(actor, fileId);
    const row = this.store.one<{ name: string; mime: string; content: Uint8Array }>(
      'SELECT name, mime, content FROM personal_file_versions WHERE file_id = ? AND version = ?', fileId, version ?? file.version);
    if (!row) throw new Problem(404, '文件版本不存在');
    return { name: row.name, mime: row.mime, content: Buffer.from(row.content) };
  }

  save(actor: Person, input: ResourceFileInput, fileId?: string) {
    const file = decodeResourceFile(input);
    return this.store.transaction(() => {
      const key = fileId ?? id();
      const current = fileId ? this.owned(actor, key) : undefined;
      const version = (current?.version ?? 0) + 1;
      if (current) {
        if (current.version !== input.expectedVersion) throw new Problem(409, '文件已更新，请刷新后重试');
        this.store.run('UPDATE personal_files SET current_version = ? WHERE id = ?', version, key);
      } else {
        this.store.run('INSERT INTO personal_files VALUES (?, ?, ?)', key, actor.id, version);
      }
      this.store.run('INSERT INTO personal_file_versions VALUES (?, ?, ?, ?, ?, ?)',
        key, version, input.name, file.mime, file.content, now());
      return this.owned(actor, key);
    });
  }

  remove(actor: Person, fileId: string, version: number) {
    return this.store.transaction(() => {
      if (this.owned(actor, fileId).version !== version) throw new Problem(409, '文件已更新，请刷新后重试');
      this.store.run('DELETE FROM personal_files WHERE id = ?', fileId);
      return { ok: true };
    });
  }

  private source(actor: Person, ref: FileRef) {
    if (ref.roomId === null) return this.content(actor, ref.id, ref.version);
    this.project.room(ref.roomId, actor.id);
    const file = this.project.resource(ref.roomId, ref.id);
    if (file.kind === 'memory') throw new Problem(400, '群记忆不属于可转发文件');
    return this.project.resourceContent(ref.roomId, ref.id, ref.version);
  }

  // Caller owns the transaction. Never store the source reference on the destination.
  attach(actor: Person, roomId: string, input: AttachmentInput): MessageAttachment {
    this.project.room(roomId, actor.id);
    const file = 'id' in input ? this.source(actor, input) : { name: input.name, ...decodeResourceFile(input) };
    if ('roomId' in input && input.roomId === roomId) {
      return { id: input.id, version: input.version, name: file.name };
    }
    const copy = this.project.writeResource(roomId, {
      kind: 'file', name: file.name, mime: file.mime, content: file.content, authorName: actor.name,
    });
    return { id: copy.id, version: copy.version, name: copy.name };
  }

  import(actor: Person, roomId: string, ref: FileRef) {
    return this.store.transaction(() => {
      if (roomId === ref.roomId) throw new Problem(409, '文件已在当前群');
      const copy = this.attach(actor, roomId, ref);
      this.project.event(roomId);
      return this.project.resource(roomId, copy.id);
    });
  }
}
