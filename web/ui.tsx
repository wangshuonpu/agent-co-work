import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Bot, X } from 'lucide-react';
import Markdown from 'react-markdown';
import type { Plan, StepStatus } from '../shared/contracts.js';
import { remarkGfmTables } from './remark-gfm-tables.js';

export const roleName = (role: string) => role === 'admin' ? '管理员' : '成员';

export function Logo() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true"><span /><span /><span /></span><span>TA Co-Worker</span></div>;
}

export function Avatar({ name, agent = false, role }: { name: string; agent?: boolean; role?: 'lead' | 'worker' }) {
  const classes = ['avatar', agent ? 'agent-avatar' : '', agent && role ? `agent-${role}` : ''].filter(Boolean).join(' ');
  return <span aria-hidden="true" className={classes}>{agent ? <Bot size={16} /> : name.trim().slice(0, 1).toUpperCase()}</span>;
}

export function Rich({ text }: { text: string }) {
  return <div className="markdown"><Markdown skipHtml remarkPlugins={[remarkGfmTables]} components={{
    a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
    img: ({ alt }) => <span>{alt || '图片'}</span>,
    table: ({ children }) => <div className="markdown-table-wrap"><table>{children}</table></div>,
  }}>{text}</Markdown></div>;
}

export function Drawer({ title, onClose, children, wide = false, className = '' }: {
  title: string; onClose: () => void; children: ReactNode; wide?: boolean; className?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  const classes = ['drawer', wide ? 'drawer-wide' : '', className].filter(Boolean).join(' ');
  return <dialog className={classes} ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      onClose();
    }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="drawer-inner">
      <header className="drawer-header"><h2 id={titleId}>{title}</h2>
        <button className="icon-button" onClick={onClose} aria-label="关闭抽屉"><X size={20} /></button>
      </header>
      <div className="drawer-body">{children}</div>
    </div>
  </dialog>;
}

export function FormError({ error }: { error: string }) {
  return error ? <p role="alert" className="error">{error}</p> : null;
}

export function Status({ step, plan }: { step?: StepStatus; plan?: Plan['status'] }) {
  const state = step ?? plan ?? 'draft';
  const labels: Record<StepStatus | Plan['status'], string> = {
    draft: '草案', pending: '等待依赖', queued: '排队中', running: '执行中',
    review: '待审核', complete: '已完成', failed: '执行失败', active: '进行中', cancelled: '已取消',
  };
  return <span className={`status status-${state}`}><span className="status-mark" />{labels[state]}</span>;
}

export function time(value: string) {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}

export function day(value: string) {
  const date = new Date(value);
  const today = new Date();
  return date.toDateString() === today.toDateString() ? '今天'
    : new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' }).format(date);
}

export function bytes(size: number) {
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
