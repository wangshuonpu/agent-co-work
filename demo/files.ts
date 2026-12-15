import type { FileRef, Resource, ResourceKind, TeamResource } from '../shared/contracts.js';

type Upload = { name: string; mime: string; kind?: ResourceKind; text?: string; base64?: string; description?: string };
type Revision = { info: TeamResource; content: Blob };

// Only metadata goes into room snapshots. File bytes live in this tab, including old versions.
export class Files {
  private history = new Map<string, Revision[]>();
  list(): TeamResource[] {
    return Array.from(this.history.values(), versions => versions[0].info).reverse();
  }
  revision(id: string, version?: number) {
    const entry = this.history.get(id)?.find(item => !version || item.info.version === version);
    if (!entry) throw new Error('找不到此文件版本');
    return entry;
  }
  save(input: Upload, author: string, id?: string) {
    const bytes = input.base64 ? Uint8Array.from(atob(input.base64), char => char.charCodeAt(0)) : input.text ?? '';
    return this.write(input, new Blob([bytes], { type: input.mime }), author, id);
  }
  copy(source: Files, ref: FileRef, author: string) {
    const { info, content } = source.revision(ref.id, ref.version);
    return this.write({ ...info, kind: 'file' }, content, author);
  }
  private write(input: Upload, content: Blob, author: string, id: string = crypto.randomUUID()) {
    const versions = this.history.get(id) ?? [];
    const info: TeamResource = {
      id, name: input.name, authorName: author, description: input.description ?? '',
      version: versions.length + 1, mime: input.mime, size: content.size,
      kind: input.kind ?? 'file', updatedAt: new Date().toISOString(),
    };
    this.history.set(id, [{ info, content }, ...versions]);
    return info;
  }
  route(method: string, author: string, input: unknown, id: string, action: string, query: URLSearchParams) {
    if (method === 'DELETE') {
      this.history.delete(id);
      return;
    }
    if (method !== 'GET') return this.save(input as Upload, author, id);
    if (!id) return this.list();
    if (action === 'content') return this.revision(id, Number(query.get('version'))).content;
    return this.history.get(id)?.map(({ info }) => ({ ...info, createdAt: info.updatedAt })) ?? [];
  }
}

export function attachment({ id, name, version }: Resource) {
  return { id, name, version };
}
