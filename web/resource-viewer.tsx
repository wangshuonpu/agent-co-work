import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, Check, ChevronDown, Code2, Copy, Download, Eye, File, FileCode2, FileImage,
  FileSpreadsheet, FileText, Globe, History, Pencil, RotateCcw, Table2, Trash2,
} from 'lucide-react';
import type { Resource, ResourceKind, ResourceVersion } from '../shared/contracts.js';
import { download, request } from './client.js';
import { bytes, Drawer, FormError, Rich } from './ui.js';
import './resource-viewer.css';

export type ResourceFormatKind =
  | 'markdown'
  | 'html'
  | 'csv'
  | 'excel'
  | 'word'
  | 'code'
  | 'text'
  | 'pdf'
  | 'image'
  | 'binary';

export type ResourceFormatMeta = {
  kind: ResourceFormatKind;
  label: string;
  description: string;
  tone: 'blue' | 'emerald' | 'cobalt' | 'amber' | 'indigo' | 'slate';
  textReadable: boolean;
  supportsSourceToggle: boolean;
};

const CODE_EXTENSIONS: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
  json: 'JSON', yml: 'YAML', yaml: 'YAML', toml: 'TOML', xml: 'XML',
  py: 'Python', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', cpp: 'C++', h: 'C/C++', cs: 'C#', rb: 'Ruby', php: 'PHP',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell',
  css: 'CSS', scss: 'SCSS', less: 'Less', vue: 'Vue', svelte: 'Svelte',
  dockerfile: 'Dockerfile', env: 'Env', ini: 'INI', conf: 'Config', log: 'Log',
};

export function detectResourceFormat(name: string, mime: string): ResourceFormatMeta {
  const lowerName = name.trim().toLowerCase();
  const ext = lowerName.includes('.') ? lowerName.slice(lowerName.lastIndexOf('.') + 1) : '';
  const lowerMime = (mime || '').toLowerCase();

  if (ext === 'md' || ext === 'markdown' || ext === 'mdx' || lowerMime.includes('markdown')) {
    return { kind: 'markdown', label: 'Markdown', description: 'Markdown 文档', tone: 'blue', textReadable: true, supportsSourceToggle: true };
  }
  if (ext === 'html' || ext === 'htm' || lowerMime === 'text/html') {
    return { kind: 'html', label: 'HTML', description: 'HTML 网页文档', tone: 'amber', textReadable: true, supportsSourceToggle: true };
  }
  if (ext === 'csv' || ext === 'tsv' || lowerMime === 'text/csv' || lowerMime === 'text/tab-separated-values') {
    return { kind: 'csv', label: ext === 'tsv' ? 'TSV' : 'CSV', description: '结构化表格数据', tone: 'emerald', textReadable: true, supportsSourceToggle: true };
  }
  if (ext === 'xlsx' || ext === 'xls' || ext === 'xlsm' || lowerMime.includes('spreadsheet') || lowerMime.includes('excel')) {
    return { kind: 'excel', label: 'Excel', description: 'Excel 电子表格', tone: 'emerald', textReadable: false, supportsSourceToggle: false };
  }
  if (ext === 'docx' || ext === 'doc' || lowerMime.includes('wordprocessingml') || lowerMime === 'application/msword') {
    return { kind: 'word', label: 'Word', description: 'Word 文档', tone: 'cobalt', textReadable: false, supportsSourceToggle: false };
  }
  if (ext === 'pdf' || lowerMime === 'application/pdf') {
    return { kind: 'pdf', label: 'PDF', description: 'PDF 文档', tone: 'amber', textReadable: false, supportsSourceToggle: false };
  }
  if (lowerMime.startsWith('image/') || /^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(ext)) {
    return { kind: 'image', label: ext ? ext.toUpperCase() : '图片', description: '图片文件', tone: 'indigo', textReadable: false, supportsSourceToggle: false };
  }
  if (ext && CODE_EXTENSIONS[ext]) {
    return { kind: 'code', label: CODE_EXTENSIONS[ext], description: `${CODE_EXTENSIONS[ext]} 代码文件`, tone: 'indigo', textReadable: true, supportsSourceToggle: false };
  }
  if (lowerMime.includes('json') || lowerMime.includes('javascript') || lowerMime.includes('xml') || lowerMime.includes('yaml')) {
    return { kind: 'code', label: 'Code', description: '代码 / 配置文件', tone: 'indigo', textReadable: true, supportsSourceToggle: false };
  }
  if (ext === 'txt' || lowerMime.startsWith('text/')) {
    return { kind: 'text', label: '文本', description: '纯文本文档', tone: 'slate', textReadable: true, supportsSourceToggle: false };
  }
  return {
    kind: 'binary',
    label: ext ? ext.toUpperCase() : '文件',
    description: '二进制附件',
    tone: 'slate',
    textReadable: false,
    supportsSourceToggle: false,
  };
}

export function ResourceFormatIcon({ format, size = 16, className = '' }: {
  format: ResourceFormatKind; size?: number; className?: string;
}) {
  if (format === 'excel' || format === 'csv') return <FileSpreadsheet size={size} className={className} aria-hidden="true" />;
  if (format === 'html') return <Globe size={size} className={className} aria-hidden="true" />;
  if (format === 'code') return <FileCode2 size={size} className={className} aria-hidden="true" />;
  if (format === 'image') return <FileImage size={size} className={className} aria-hidden="true" />;
  if (format === 'markdown' || format === 'word' || format === 'text' || format === 'pdf') {
    return <FileText size={size} className={className} aria-hidden="true" />;
  }
  return <File size={size} className={className} aria-hidden="true" />;
}

const KIND_LABELS: Record<ResourceKind, string> = {
  artifact: '任务产物',
  memory: '群记忆',
  file: '共享资料',
};

export function formatShortTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

export function isAgentAuthor(name: string, kind: ResourceKind, agentNames?: ReadonlySet<string>, memberNames?: ReadonlySet<string>) {
  if (!name) return false;
  if (agentNames?.has(name)) return true;
  if (kind === 'artifact' && (!memberNames || !memberNames.has(name))) return true;
  return false;
}

function AuthorLabel({ name, isAgent }: { name: string; isAgent: boolean }) {
  return <span className="rv-author">
    {isAgent && <Bot size={12} className="rv-author-bot" aria-hidden="true" />}
    <span>{name}</span>
  </span>;
}

function parseDelimitedTable(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((item) => item.trim() !== ''));
}

function VersionSwitcher({ versions, currentVersion, latestVersion, onChange, checkAgent }: {
  versions: ResourceVersion[];
  currentVersion: number;
  latestVersion: number;
  onChange: (version: number) => void;
  checkAgent: (authorName: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const ordered = useMemo(() => {
    const list = versions.length
      ? [...versions].sort((a, b) => b.version - a.version)
      : [{ version: currentVersion, mime: '', size: 0, createdAt: '', authorName: '' }];
    return list;
  }, [versions, currentVersion]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const isLatest = currentVersion === latestVersion;
  const hasMultiple = ordered.length > 1;

  return <div className="rv-version-wrap" ref={wrapRef}>
    <button
      type="button"
      className={`rv-version-trigger${open ? ' open' : ''}${!isLatest ? ' historical' : ''}`}
      aria-haspopup="listbox"
      aria-expanded={open}
      disabled={!hasMultiple}
      title={hasMultiple ? '切换历史版本' : '当前仅有 1 个版本'}
      onClick={() => setOpen((value) => !value)}
    >
      <History size={13} aria-hidden="true" />
      <span className="rv-version-num">v{currentVersion}</span>
      {isLatest ? <span className="rv-version-badge">最新</span> : <span className="rv-version-badge historical">历史</span>}
      {hasMultiple && <ChevronDown size={13} className="rv-version-caret" aria-hidden="true" />}
    </button>
    {open && hasMultiple && <div className="rv-version-popover" role="listbox" aria-label="版本历史">
      <div className="rv-version-popover-head">
        <span>版本历史</span>
        <small>共 {ordered.length} 版</small>
      </div>
      <div className="rv-version-list">
        {ordered.map((entry) => {
          const active = entry.version === currentVersion;
          const newest = entry.version === latestVersion;
          return <button
            key={entry.version}
            type="button"
            role="option"
            aria-selected={active}
            className={`rv-version-item${active ? ' active' : ''}`}
            onClick={() => {
              onChange(entry.version);
              setOpen(false);
            }}
          >
            <span className="rv-version-item-main">
              <span className="rv-version-item-top">
                <strong className="rv-version-num">v{entry.version}</strong>
                {newest && <span className="rv-version-badge">最新</span>}
              </span>
              <span className="rv-version-item-meta">
                {entry.authorName && <AuthorLabel name={entry.authorName} isAgent={checkAgent(entry.authorName)} />}
                {entry.createdAt && <span>{formatShortTime(entry.createdAt)}</span>}
                {entry.size > 0 && <span>{bytes(entry.size)}</span>}
              </span>
            </span>
            <span className="rv-version-check" aria-hidden="true">
              {active && <Check size={14} />}
            </span>
          </button>;
        })}
      </div>
    </div>}
  </div>;
}

function CodeViewport({ content, language }: { content: string; language: string }) {
  const lines = useMemo(() => content.split(/\r?\n/), [content]);
  return <div className="rv-code-shell">
    <div className="rv-code-header">
      <span>{language}</span>
      <small>{lines.length} 行</small>
    </div>
    <div className="rv-code-scroll">
      <table className="rv-code-table">
        <tbody>
          {lines.map((line, index) => (
            <tr key={index}>
              <td className="rv-code-ln" aria-hidden="true">{index + 1}</td>
              <td className="rv-code-text">{line || ' '}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>;
}

function CsvViewport({ content, delimiter }: { content: string; delimiter: ',' | '\t' }) {
  const rows = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);
  if (rows.length === 0) {
    return <div className="rv-empty-sheet"><p className="muted">表格内容为空。</p></div>;
  }
  const [header, ...body] = rows;
  const colCount = Math.max(header.length, ...body.map((item) => item.length));
  return <div className="rv-table-shell">
    <div className="rv-table-meta">
      <Table2 size={13} aria-hidden="true" />
      <span>{body.length} 行 · {colCount} 列</span>
    </div>
    <div className="rv-table-scroll">
      <table className="rv-data-table">
        <thead>
          <tr>
            <th className="rv-row-idx" aria-label="行号">#</th>
            {Array.from({ length: colCount }, (_, idx) => (
              <th key={idx}>{header[idx] ?? ''}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rIdx) => (
            <tr key={rIdx}>
              <td className="rv-row-idx">{rIdx + 1}</td>
              {Array.from({ length: colCount }, (_, cIdx) => (
                <td key={cIdx}>{row[cIdx] ?? ''}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>;
}

function HtmlViewport({ content, title }: { content: string; title: string }) {
  return <div className="rv-html-shell">
    <div className="rv-html-chrome">
      <span className="rv-html-dots" aria-hidden="true"><i /><i /><i /></span>
      <span className="rv-html-title">{title}</span>
      <span className="rv-html-sandbox">沙箱预览</span>
    </div>
    <iframe
      className="rv-html-frame"
      title={`HTML 预览 · ${title}`}
      sandbox=""
      srcDoc={content}
    />
  </div>;
}

function BinaryPlaceholder({ resource, format, selected, checkAgent, onDownload }: {
  resource: Resource;
  format: ResourceFormatMeta;
  selected?: ResourceVersion;
  checkAgent: (authorName: string) => boolean;
  onDownload: () => void;
}) {
  const isOffice = format.kind === 'excel' || format.kind === 'word' || format.kind === 'pdf';
  const authorName = selected?.authorName || resource.authorName;
  return <div className="rv-binary-card">
    <div className={`rv-binary-emblem rv-tone-${format.tone}`}>
      <ResourceFormatIcon format={format.kind} size={26} />
    </div>
    <div className="rv-binary-info">
      <h3>{selected?.name ?? resource.name}</h3>
      <p className="rv-binary-desc">
        {format.description}
        {isOffice ? ' · 当前版本暂不支持在线直接渲染，可下载后使用本地应用打开。' : ' · 请下载后在本地查看。'}
      </p>
      <dl className="rv-binary-meta">
        <div><dt>格式</dt><dd>{format.label}</dd></div>
        <div><dt>大小</dt><dd>{bytes(selected?.size ?? resource.size)}</dd></div>
        {authorName && <div><dt>提交者</dt><dd><AuthorLabel name={authorName} isAgent={checkAgent(authorName)} /></dd></div>}
        {selected?.createdAt && <div><dt>更新时间</dt><dd>{formatShortTime(selected.createdAt)}</dd></div>}
      </dl>
    </div>
    <button type="button" className="button primary" onClick={onDownload}>
      <Download size={15} />
      <span>下载文件</span>
    </button>
  </div>;
}

export function ResourceViewer({ resource, version: initial, base, token, close, edit, remove, action, visibilityLabel, agentNames, memberNames }: {
  resource: Resource; version?: number; base: string; token: string; close: () => void; edit?: () => void;
  action?: { label: string; run: (version: number, name: string) => void };
  visibilityLabel?: string;
  remove?: () => Promise<void>;
  agentNames?: ReadonlySet<string>; memberNames?: ReadonlySet<string>;
}) {
  const [versions, setVersions] = useState<ResourceVersion[]>([]);
  const [version, setVersion] = useState(initial ?? resource.version);
  const [content, setContent] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setVersion(initial ?? resource.version);
    setViewMode('preview');
  }, [initial, resource.id, resource.version]);

  const selected = versions.find((item) => item.version === version);
  const latestVersion = versions.length ? Math.max(...versions.map((item) => item.version)) : resource.version;
  const mime = selected?.mime ?? resource.mime;
  const name = selected?.name ?? resource.name;
  const format = useMemo(() => detectResourceFormat(name, mime), [name, mime]);
  const downloadPath = `${base}/resources/${resource.id}/content?version=${version}`;

  useEffect(() => {
    const stop = new AbortController();
    void request<ResourceVersion[]>(`${base}/resources/${resource.id}/versions`, token, { signal: stop.signal })
      .then((list) => { if (!stop.signal.aborted) setVersions(list); })
      .catch((cause) => { if (!stop.signal.aborted) setError(cause.message); });
    return () => stop.abort();
  }, [base, resource.id, resource.version, token]);

  useEffect(() => {
    const stop = new AbortController();
    setContent(null);
    setImageUrl(null);
    setError('');
    if (format.textReadable) {
      void request<Blob>(downloadPath, token, { signal: stop.signal, blob: true })
        .then((blob) => blob.text())
        .then((text) => { if (!stop.signal.aborted) setContent(text); })
        .catch((cause) => { if (!stop.signal.aborted) setError(cause.message); });
      return () => stop.abort();
    }
    if (format.kind === 'image') {
      let objectUrl = '';
      void request<Blob>(downloadPath, token, { signal: stop.signal, blob: true })
        .then((blob) => {
          if (stop.signal.aborted) return;
          objectUrl = URL.createObjectURL(blob);
          setImageUrl(objectUrl);
        })
        .catch((cause) => { if (!stop.signal.aborted) setError(cause.message); });
      return () => {
        stop.abort();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }
    return () => stop.abort();
  }, [downloadPath, format.kind, format.textReadable, token]);

  async function handleDownload() {
    try {
      download(await request<Blob>(downloadPath, token, { blob: true }), name);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '下载失败');
    }
  }

  async function handleRemove() {
    if (!remove || deleting || !window.confirm(`删除资料「${resource.name}」及其所有版本？`)) return;
    setDeleting(true);
    setError('');
    try {
      await remove();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除资料失败');
    } finally {
      setDeleting(false);
    }
  }

  function handleCopy() {
    if (content == null) return;
    void navigator.clipboard?.writeText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  }

  const isHistorical = version < latestVersion;
  const checkAgent = (authorName: string) => isAgentAuthor(authorName, resource.kind, agentNames, memberNames);
  const currentAuthor = selected?.authorName || resource.authorName;
  const currentTime = selected?.createdAt || resource.updatedAt;

  return <Drawer title={name} className="drawer-preview" onClose={close}>
    <div className="rv-shell">
      <div className="rv-bar">
        <div className="rv-meta">
          <span className={`rv-format-badge rv-tone-${format.tone}`}>
            <ResourceFormatIcon format={format.kind} size={13} />
            <span>{format.label}</span>
          </span>
          <span className="rv-kind-tag">{visibilityLabel ?? KIND_LABELS[resource.kind]}</span>
          <span className="rv-meta-text">
            {currentAuthor && <AuthorLabel name={currentAuthor} isAgent={checkAgent(currentAuthor)} />}
            <span>{bytes(selected?.size ?? resource.size)}</span>
            {currentTime && <span>{formatShortTime(currentTime)}</span>}
          </span>
        </div>

        <div className="rv-actions">
          <VersionSwitcher
            versions={versions}
            currentVersion={version}
            latestVersion={latestVersion}
            onChange={setVersion}
            checkAgent={checkAgent}
          />
          {format.supportsSourceToggle && <div className="rv-seg" role="tablist" aria-label="视图模式">
            <button type="button" role="tab" aria-selected={viewMode === 'preview'}
              className={viewMode === 'preview' ? 'active' : ''} onClick={() => setViewMode('preview')}>
              <Eye size={13} aria-hidden="true" /><span>预览</span>
            </button>
            <button type="button" role="tab" aria-selected={viewMode === 'source'}
              className={viewMode === 'source' ? 'active' : ''} onClick={() => setViewMode('source')}>
              <Code2 size={13} aria-hidden="true" /><span>源码</span>
            </button>
          </div>}
          {format.textReadable && content !== null && (
            <button type="button" className="button secondary small" onClick={handleCopy}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          )}
          <button type="button" className="button secondary small" onClick={() => void handleDownload()}>
            <Download size={13} />
            <span>下载</span>
          </button>
          {action && <button type="button" className="button primary small" disabled={!selected}
            onClick={() => action.run(version, name)}>{action.label}</button>}
          {edit && resource.kind !== 'artifact' && (
            <button type="button" className="button secondary small" onClick={edit}>
              <Pencil size={13} />
              <span>编辑</span>
            </button>
          )}
          {remove && <button type="button" className="button secondary small" disabled={deleting} onClick={() => void handleRemove()}>
            <Trash2 size={13} /><span>{deleting ? '正在删除…' : '删除资料'}</span>
          </button>}
        </div>
      </div>

      {isHistorical && <div className="rv-history-banner">
        <span>当前正在查看历史版本 <strong>v{version}</strong>（最新为 v{latestVersion}）</span>
        <button type="button" className="rv-history-reset" onClick={() => setVersion(latestVersion)}>
          <RotateCcw size={12} aria-hidden="true" />
          <span>切回最新</span>
        </button>
      </div>}

      {error && <div className="rv-error-wrap"><FormError error={error} /></div>}

      <div className="rv-stage">
        {format.textReadable ? (
          content === null ? (
            <div className="rv-loading">正在读取文件内容…</div>
          ) : format.kind === 'markdown' && viewMode === 'preview' ? (
            <article className="rv-sheet rv-sheet-doc">
              <Rich text={content} />
            </article>
          ) : format.kind === 'html' && viewMode === 'preview' ? (
            <HtmlViewport content={content} title={resource.name} />
          ) : format.kind === 'csv' && viewMode === 'preview' ? (
            <CsvViewport content={content} delimiter={format.label === 'TSV' ? '\t' : ','} />
          ) : (
            <CodeViewport content={content} language={format.label} />
          )
        ) : format.kind === 'image' ? (
          imageUrl ? (
            <div className="rv-image-stage">
              <img src={imageUrl} alt={resource.name} />
            </div>
          ) : (
            <div className="rv-loading">正在加载图片…</div>
          )
        ) : (
          <BinaryPlaceholder
            resource={resource}
            format={format}
            selected={selected}
            checkAgent={checkAgent}
            onDownload={() => void handleDownload()}
          />
        )}
      </div>
    </div>
  </Drawer>;
}
