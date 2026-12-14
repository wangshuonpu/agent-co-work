import { useEffect, useState } from 'react';
import { ArrowRight, FolderOpen, Forward, LockKeyhole, RefreshCw, Upload, Users } from 'lucide-react';
import type { AttachmentInput, FileRef, LibraryItem, Resource, Room } from '../shared/contracts.js';
import { fileData, request } from './client.js';
import { detectResourceFormat, formatShortTime, ResourceFormatIcon, ResourceViewer } from './resource-viewer.js';
import { Field, Form, value } from './setup.js';
import { bytes, Drawer, FormError } from './ui.js';

type Selection = FileRef & { name: string };
type Mode = { rooms: Room[] } | { room: Room; imported: (file: Resource) => void }
  | { room: Room; attach: (file: AttachmentInput, name: string, localBytes?: number) => void };
type Props = { token: string; close: () => void } & Mode;

async function upload(file: File) {
  if (!file.size) throw new Error('请选择非空文件');
  return { name: file.name, mime: file.type || 'application/octet-stream', base64: await fileData(file) };
}

function importFile(token: string, target: string, { roomId, id, version }: FileRef) {
  return request<Resource>(`/rooms/${target}/resources/import`, token,
    { method: 'POST', value: { roomId, id, version } });
}

export function ForwardFile({ token, file, close, done, rooms }: {
  token: string; file: Selection; close: () => void; done: (room: Room, saved: Resource) => void; rooms: Room[];
}) {
  const targets = rooms.filter((room) => room.id !== file.roomId);
  return <Drawer title="转发到群资料" onClose={close}>
    <p className="library-filename">{file.name} · v{file.version}</p>
    {!targets.length ? <p className="muted">暂无其他可转发的群聊。</p> :
      <Form label="确认转发" action={async (form) => {
        const room = targets.find((item) => item.id === value(form, 'roomId'));
        if (!room) throw new Error('请选择目标群聊');
        done(room, await importFile(token, room.id, file));
      }}>
        <Field label="目标群聊" note="全群可见。将以你的名义新建独立副本，只保留文件名和所选版本的内容。请检查正文是否包含敏感信息。">
          <select name="roomId" required defaultValue="">
            <option disabled value="">请选择群聊</option>
            {targets.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
          </select>
        </Field>
      </Form>}
  </Drawer>;
}

export function LibraryDrawer(props: Props) {
  const { token, close } = props;
  const [files, setFiles] = useState<LibraryItem[]>([]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<LibraryItem>();
  const [forward, setForward] = useState<Selection>();
  const [editing, setEditing] = useState<LibraryItem | 'new'>();
  const importing = 'imported' in props;
  const attaching = 'attach' in props;
  const excluded = importing ? props.room.id : undefined;
  const membership = 'rooms' in props ? props.rooms.map((room) => room.id).join(',') : '';
  useEffect(() => {
    const stop = new AbortController();
    setLoading(true);
    setError('');
    void request<LibraryItem[]>('/library/resources', token, { signal: stop.signal }).then((items) => {
      if (stop.signal.aborted) return;
      const next = items.filter((item) => item.roomId !== excluded);
      setFiles(next);
      setPreview((old) => old && next.find((item) => item.id === old.id));
      setForward((old) => old && next.some((item) => item.id === old.id) ? old : undefined);
    }).catch((e) => {
      if (!stop.signal.aborted) { setFiles([]); setError(e.message); setPreview(undefined); }
    }).finally(() => { if (!stop.signal.aborted) setLoading(false); });
    return () => stop.abort();
  }, [token, revision, excluded, membership]);

  const refresh = () => setRevision((n) => n + 1);
  const sources = new Map(files.flatMap((file) => file.roomId ? [[file.roomId, file.roomName] as const] : []));
  const visible = files.filter((file) => (!filter || file.visibility === filter || file.roomId === filter || file.kind === filter)
    && [file.name, file.roomName, file.authorName].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const action = importing ? '导入' : attaching ? '添加附件' : '转发';

  async function select({ roomId, id, version, name }: Selection) {
    if (busy) return;
    if (attaching) return props.attach({ roomId, id, version }, name);
    if (!importing) return setForward({ roomId, id, version, name });
    if (!window.confirm(`将「${name}」v${version} 的独立副本导入「${props.room.name}」？全群可见。`)) return;
    setPreview(undefined);
    setBusy(true);
    setError('');
    try { props.imported(await importFile(token, props.room.id, { roomId, id, version })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  if (forward && 'rooms' in props) return <ForwardFile rooms={props.rooms} file={forward} token={token}
    close={() => setForward(undefined)} done={(room) => {
      setForward(undefined); setPreview(undefined); setNotice(`已转发到「${room.name}」的群资料。`); refresh();
    }} />;

  if (editing) {
    const current = editing === 'new' ? undefined : editing;
    return <Drawer title={current ? '上传新版本' : '上传个人文件'} onClose={() => setEditing(undefined)}>
      <Form label="上传" action={async (form) => {
        const file = await upload(form.get('file') as File);
        const saved = await request<LibraryItem>(current ? `/library/resources/${current.id}` : '/library/resources', token,
          { method: current ? 'PUT' : 'POST', value: { ...file, expectedVersion: current?.version } });
        setQuery(''); setFilter('private'); setEditing(undefined); setPreview(undefined);
        setNotice(`已上传「${saved.name}」v${saved.version}，仅自己可见。`); refresh();
      }}>
        <Field label={current ? current.name : '选择本地文件'} note="仅自己可见，单个文件最大 5 MB。已分享的群副本不会同步更新。">
          <input type="file" name="file" required />
        </Field>
      </Form>
    </Drawer>;
  }

  if (preview) {
    const personal = preview.visibility === 'private';
    return <ResourceViewer resource={preview} token={token} close={() => setPreview(undefined)}
      base={personal ? '/library' : `/rooms/${preview.roomId}`}
      visibilityLabel={personal ? '仅自己可见' : undefined}
      action={{ label: action, run: (version, name) => void select({ ...preview, version, name }) }}
      edit={personal && !attaching && !importing ? () => setEditing(preview) : undefined}
      remove={personal && !attaching && !importing ? async () => {
        await request(`/library/resources/${preview.id}`, token, { method: 'DELETE', value: { version: preview.version } });
        setPreview(undefined); setNotice('已删除个人文件。'); refresh();
      } : undefined} />;
  }

  return <Drawer title={attaching ? '添加聊天附件' : importing ? '从我的资料库导入' : '我的资料库'} onClose={close}>
    <div className="list-intro">
      <p>{'room' in props ? `「${props.room.name}」全群可见。 ` : '个人上传仅自己可见，群文件随群成员身份开放。'}
        {attaching ? '发送时加入群资料，同群文件引用所选版本。最多 10 个附件，本地文件合计不超过 5 MB。' : importing ? '导入所选版本的独立副本。' : ''}</p>
      {attaching ? <label className="button secondary library-upload"><Upload size={15} />本地文件
        <input type="file" disabled={busy} aria-label="选择本地附件" onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          e.target.value = '';
          setBusy(true); setError('');
          try { props.attach(await upload(file), file.name, file.size); }
          catch (cause) { setError((cause as Error).message); }
          finally { setBusy(false); }
        }} />
      </label> : !importing && <button className="button primary" onClick={() => setEditing('new')}><Upload size={15} />上传文件</button>}
    </div>
    {attaching && <h3>从我的资料库选择</h3>}
    <div className="library-filters">
      <input type="search" aria-label="搜索资料" placeholder="搜索文件名、群聊或提交者" value={query} onChange={(e) => setQuery(e.target.value)} />
      <select aria-label="筛选来源" value={filter} onChange={(e) => setFilter(e.target.value)}>
        <option value="">全部来源</option><option value="private">仅自己可见</option>
        <option value="room">全群可见</option><option value="artifact">任务产物</option>
        <optgroup label="按群聊">{Array.from(sources, ([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
      </select>
      <button className="icon-button" aria-label="刷新资料库" disabled={loading} onClick={refresh}><RefreshCw size={15} /></button>
    </div>
    <FormError error={error} />
    {notice && <p role="status" className="library-notice">{notice}</p>}
    {loading ? <p className="muted">正在读取资料…</p> : !visible.length ?
      <div className="side-empty"><FolderOpen size={22} /><p>{query || filter ? '没有匹配的文件' : '暂无可用文件'}</p></div> :
      visible.map((item) => <div className="library-row" key={item.id}>
        <button className="library-info" onClick={() => setPreview(item)}>
          <ResourceFormatIcon format={detectResourceFormat(item.name, item.mime).kind} size={19} />
          <span><strong>{item.name}</strong>
            <small>{item.roomId ? <Users size={12} /> : <LockKeyhole size={12} />}
              {item.roomId ? `${item.roomName} · 全群可见` : '仅自己可见'}{item.kind === 'artifact' && ' · 任务产物'}</small>
            <small>{item.authorName} · {formatShortTime(item.updatedAt)} · {bytes(item.size)}</small>
          </span>
        </button>
        <span className="version-tag">v{item.version}</span>
        <button className="text-button" disabled={busy} onClick={() => void select(item)}>
          {action}{action === '转发' ? <Forward size={14} /> : <ArrowRight size={14} />}
        </button>
      </div>)}
  </Drawer>;
}
