import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Rich } from './ui.js';

const PREVIEW_HEIGHT = 220;

export function AgentReply({ text, expanded, onToggle }: {
  text: string; expanded: boolean; onToggle: () => void;
}) {
  const [long, setLong] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  useLayoutEffect(() => {
    const markdown = body.current?.firstElementChild;
    if (!markdown) return;
    const measure = () => setLong(markdown.getBoundingClientRect().height > PREVIEW_HEIGHT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(markdown);
    return () => observer.disconnect();
  }, []);

  const tail = !expanded;
  return <div className={`agent-reply${long ? ' agent-reply-long' : ''}${long && tail ? ' agent-reply-collapsed' : ''}`}>
    {long && expanded && <div className="agent-reply-top">
      <button type="button" className="agent-reply-toggle"
        aria-controls={bodyId} aria-expanded={expanded} onClick={onToggle}>
        <ChevronUp size={13} /><span>收起</span>
      </button>
    </div>}
    <div className={`agent-reply-body${tail ? ' agent-reply-tail' : ''}`} id={bodyId} ref={body}
      style={tail ? { maxHeight: PREVIEW_HEIGHT } : undefined}>
      <Rich text={text} />
    </div>
    {long && tail && <>
      <div className="agent-reply-fade" aria-hidden="true" />
      <button type="button" className="agent-reply-toggle agent-reply-toggle-floating"
        aria-controls={bodyId} aria-expanded={expanded} onClick={onToggle}>
        <ChevronDown size={13} /><span>展开全文</span>
      </button>
    </>}
  </div>;
}
