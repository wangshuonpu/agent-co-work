import { createContext, useContext, useEffect, useState } from 'react';
import { Cloud, Monitor } from 'lucide-react';
import type { RoomRunnerStatus, RunnerDevice } from '../shared/contracts.js';
import { request } from './client.js';

export const runnerLabels = {
  online: '在线', busy: '执行中', offline: '离线', unseen: '尚未连接',
  missing: '设备 ID 未登记', unauthorized: '未授权本群', invalid: '设备令牌已失效',
};

export function deviceState(device: RunnerDevice) {
  if (device.revokedAt || Date.parse(device.expiresAt) <= Date.now()) return 'invalid';
  return device.state;
}

export function useRunnerPoll<T>(path: string | null, token: string, identity: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  const key = identity + ':' + path;
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const data = await request<T>(path, token, { signal: controller.signal });
        if (!controller.signal.aborted) setResult({ key, data });
      } catch (cause) {
        if (!controller.signal.aborted) setResult({ key, error: (cause as Error).message });
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, key, token, revision]);
  return { ...(result?.key === key ? result : {}), refresh: () => setRevision((n) => n + 1) };
}

type Devices = { data?: RunnerDevice[]; error?: string; refresh: () => void };
export const MyRunners = createContext<Devices | null>(null);
export const RoomRunners = createContext<Record<string, RoomRunnerStatus>>({});

export function PlatformBadge({ label }: { label?: string }) {
  return <span className="platform-state" title="平台云端运行" aria-label="平台云端运行">
    <Cloud size={13} className="platform-host-icon" aria-hidden="true" />
    {label && <span>{label}</span>}
  </span>;
}

export function RunnerBadge({ id, queued }: { id: string; queued?: boolean }) {
  const state = useContext(RoomRunners)[id]?.state;
  const label = !state ? '状态待确认' : queued && state === 'busy' ? '设备忙碌，等待领取'
    : queued && state === 'online' ? '在线，等待领取' : runnerLabels[state];
  return <span className={'runner-state runner-' + (state ?? 'unknown')} title={`本机运行 · ${id}`}>
    <Monitor size={12} className="runner-host-icon" aria-hidden="true" />
    <i className="runner-state-dot" aria-hidden="true" />
    <span>{label}</span>
  </span>;
}
