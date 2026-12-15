import type { LiveReply } from '../shared/contracts.js';

export const playground = false;

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function request<T>(path: string, token = '', options: {
  method?: string; value?: unknown; signal?: AbortSignal; blob?: boolean;
} = {}): Promise<T> {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.value !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, {
    method: options.method, headers, signal: options.signal,
    body: options.value === undefined ? undefined : JSON.stringify(options.value),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: string };
    throw new ApiError(response.status, error.error || '请求失败');
  }
  return (options.blob ? response.blob() : response.json()) as Promise<T>;
}

export async function readEvents(roomId: string, token: string, signal: AbortSignal, handlers: {
  cursor: () => number;
  refresh: (seq: number) => void;
  stream: (update: LiveReply) => void;
  connection: (available: boolean) => void;
}) {
  while (!signal.aborted) {
    try {
      const response = await fetch(`/api/rooms/${roomId}/events?after=${handlers.cursor()}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined, signal,
      });
      if (!response.ok || !response.body) throw new Error('群事件连接失败');
      handlers.connection(true);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      try {
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += value;
          let end = pending.indexOf('\n\n');
          while (end >= 0) {
            const event = pending.slice(0, end);
            pending = pending.slice(end + 2);
            const parts = Object.fromEntries(event.split('\n').filter((line) => /^[a-z]+: /.test(line)).map((line) => {
              const split = line.indexOf(': ');
              return [line.slice(0, split), line.slice(split + 2)];
            }));
            if (parts.event === 'refresh') handlers.refresh(Number(parts.data));
            if (parts.event === 'stream') handlers.stream(JSON.parse(parts.data) as LiveReply);
            end = pending.indexOf('\n\n');
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch {
      if (signal.aborted) return;
    }
    handlers.connection(false);
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}

export function fileData(file: File): Promise<string> {
  if (file.size > 5 * 1024 * 1024) return Promise.reject(new Error('文件大小不能超过 5 MB'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('无法读取文件'));
    reader.readAsDataURL(file);
  });
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
