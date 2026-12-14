import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, FolderOpen, Plus, Upload } from 'lucide-react';
import type { Team, TeamResource } from '../shared/contracts.js';
import { fileData, request } from './client.js';
import { Field, Form, value } from './setup.js';
import { detectResourceFormat, formatShortTime, ResourceFormatIcon, ResourceViewer } from './resource-viewer.js';
import { Drawer, FormError } from './ui.js';

type Screen = { kind: 'list' } | { kind: 'edit'; resource?: TeamResource } | { kind: 'view'; resource: TeamResource };

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function TeamLibrary({ team, token, close }: { team: Team; token: string; close: () => void }) {
  const [files, setFiles] = useState<TeamResource[]>();
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });
  const [error, setError] = useState('');
  const base = '/teams/' + team.id;
  const listPath = base + '/resources';
  useEffect(() => {
    const stop = new AbortController();
    void request<TeamResource[]>(listPath, token, { signal: stop.signal })
      .then(setFiles).catch((cause) => { if (!stop.signal.aborted) setError(cause.message); });
    return () => stop.abort();
  }, [listPath, token]);

  if (screen.kind === 'view') {
    const { resource } = screen;
    return <ResourceViewer resource={resource} base={base} token={token} close={() => setScreen({ kind: 'list' })}
      edit={() => setScreen({ kind: 'edit', resource })} />;
  }
  if (screen.kind === 'edit') {
    const { resource } = screen;
    return <TeamResourceUpload key={resource?.id ?? 'new'} resource={resource}
      close={() => setScreen(resource ? { kind: 'view', resource } : { kind: 'list' })} submit={async (payload) => {
        const saved = await request<TeamResource>(resource ? listPath + '/' + resource.id : listPath, token, {
          method: resource ? 'PUT' : 'POST', value: payload,
        });
        setFiles((current) => [saved, ...(current ?? []).filter(({ id }) => id !== saved.id)]);
        setScreen({ kind: 'view', resource: saved });
      }} />;
  }

  return <Drawer title={team.name + ' · 团队资料库'} onClose={close}>
    <div className="space-drawer">
      <div className="drawer-subbar">
        <button type="button" className="nav-back" onClick={close}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回团队详情</span>
        </button>
        <button type="button" className="button primary small" disabled={!files} onClick={() => setScreen({ kind: 'edit' })}>
          <Plus size={14} />添加资料
        </button>
      </div>
      <div className="space-intro">
        <p>上传供团队 Agent 按需参考的背景说明、规范和模板。</p>
        {files && <span className="review-count-badge">{files.length} 份</span>}
      </div>
      <FormError error={error} />
      {!files && !error && <p className="muted" role="status">正在读取资料…</p>}
      {files?.length === 0 && <div className="space-empty">
        <span className="space-empty-icon"><FolderOpen size={20} aria-hidden="true" /></span>
        <h3>还没有团队资料</h3>
        <p>上传规范文档、背景资料或模板后，团队 Agent 可在执行任务时按需查阅。</p>
        <button type="button" className="button primary small" onClick={() => setScreen({ kind: 'edit' })}>
          <Upload size={14} />上传第一份资料
        </button>
      </div>}
      {files && files.length > 0 && <div className="library-list">
        {files.map((resource) => {
          const format = detectResourceFormat(resource.name, resource.mime);
          return <button type="button" className="library-row" key={resource.id} onClick={() => setScreen({ kind: 'view', resource })}>
            <span className="library-row-icon"><ResourceFormatIcon format={format.kind} size={17} /></span>
            <span className="library-row-body">
              <strong>{resource.name}</strong>
              {resource.description && <span className="library-row-desc">{resource.description}</span>}
              <small className="library-row-meta">
                <span>{resource.authorName}</span>
                <span>{formatShortTime(resource.updatedAt)}</span>
                <span>{formatFileSize(resource.size)}</span>
              </small>
            </span>
            <span className="version-tag">v{resource.version}</span>
            <ChevronRight size={15} className="library-row-arrow" aria-hidden="true" />
          </button>;
        })}
      </div>}
    </div>
  </Drawer>;
}

function TeamResourceUpload({ resource, close, submit }: {
  resource?: TeamResource; close: () => void; submit: (payload: unknown) => Promise<void>;
}) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [name, setName] = useState(resource?.name ?? '');
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  function pickFile(file: File | null) {
    if (!file) return;
    setSelectedFile(file);
    if (!name.trim()) setName(file.name);
  }

  return <Drawer title={resource ? '上传资料新版本' : '上传团队资料'} onClose={close}>
    <div className="agent-editor">
      <div className="drawer-subbar">
        <button type="button" className="nav-back" onClick={close}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{resource ? '返回资料详情' : '返回团队资料库'}</span>
        </button>
      </div>
      <Form label={resource ? '保存新版本' : '上传资料'} action={async (form) => {
        const formFile = form.get('file');
        const file = selectedFile ?? (formFile instanceof File && formFile.size ? formFile : null);
        if (!file || !file.size) throw new Error('请选择要上传的文件');
        await submit({
          name: name.trim() || file.name,
          description: value(form, 'description'), expectedVersion: resource?.version,
          mime: file.type || 'application/octet-stream', base64: await fileData(file),
        });
      }}>
        <section className="agent-section">
          <div className="agent-section-head">
            <h3>选择文件</h3>
            <small>支持文档、表格、PDF 等格式，单个最大 5 MB</small>
          </div>
          <div className="agent-section-body">
            <div className={`file-dropzone ${dragging ? 'dragging' : ''} ${selectedFile ? 'has-file' : ''}`}
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                pickFile(event.dataTransfer.files?.[0] ?? null);
              }}>
              <input ref={fileInputRef} name="file" type="file" hidden onChange={(event) => pickFile(event.currentTarget.files?.[0] ?? null)} />
              <span className="file-dropzone-icon"><Upload size={18} aria-hidden="true" /></span>
              {selectedFile ? <div className="file-dropzone-info">
                <strong>{selectedFile.name}</strong>
                <small>{formatFileSize(selectedFile.size)} · 点击或拖入替换文件</small>
              </div> : <div className="file-dropzone-info">
                <strong>点击选择文件，或拖放到此处</strong>
                <small>单个文件不超过 5 MB</small>
              </div>}
            </div>
          </div>
        </section>
        <section className="agent-section">
          <div className="agent-section-head">
            <h3>资料说明</h3>
            <small>帮助团队 Agent 快速理解文件内容与适用场景</small>
          </div>
          <div className="agent-section-body">
            <Field label="资料名称" note="留空将默认使用上传的文件名。">
              <input name="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={100} placeholder="例如，2026 合同审查规范" />
            </Field>
            <Field label="使用说明" note="Office 或 PDF 文件建议填写文字摘要，方便 Agent 准确检索。">
              <textarea name="description" rows={3} maxLength={800} defaultValue={resource?.description} placeholder="简要说明这份资料包含哪些关键内容、在什么场景下参考…" />
            </Field>
          </div>
        </section>
      </Form>
    </div>
  </Drawer>;
}
