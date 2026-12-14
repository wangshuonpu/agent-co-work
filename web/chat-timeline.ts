import type { ChatJob, Message } from '../shared/contracts.js';

type TimelineRow =
  | { key: string; message: Message; index: number; job?: never }
  | { key: string; job: ChatJob; message?: never };

function replyKey(messageId: string, agentId: string) {
  return `reply:${messageId}:${agentId}`;
}

export function chatTimeline(messages: Message[], jobs: ChatJob[]): TimelineRow[] {
  const savedReplies = new Set<string>();
  const failedByMessage = new Map<string, TimelineRow[]>();
  const pending: TimelineRow[] = [];
  const rows = messages.map((message, index) => {
    if (message.authorType === 'agent' && message.authorId && message.replyId) {
      const key = replyKey(message.replyId, message.authorId);
      savedReplies.add(key);
      return { key, message, index };
    }
    return { key: message.id, message, index };
  });

  for (const job of jobs) {
    const key = replyKey(job.messageId, job.agentId);
    if (savedReplies.has(key)) continue;
    const row = { key, job };
    if (job.status !== 'failed') {
      pending.push(row);
      continue;
    }
    const failures = failedByMessage.get(job.messageId) ?? [];
    failures.push(row);
    failedByMessage.set(job.messageId, failures);
  }

  return [...rows.flatMap((row) => [row, ...(failedByMessage.get(row.message.id) ?? [])]), ...pending];
}
