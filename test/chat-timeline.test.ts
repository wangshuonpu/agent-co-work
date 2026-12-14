import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatJob, Message } from '../shared/contracts.js';
import { chatTimeline } from '../web/chat-timeline.js';

function message(id: string, seq: number, replyId: string | null = null): Message {
  return {
    id, seq, authorId: replyId ? 'pm' : 'member', authorType: replyId ? 'agent' : 'person',
    authorName: replyId ? 'PM' : '成员', text: id, targetId: null, replyId, planId: null, createdAt: '',
  };
}

function job(messageId: string, status: ChatJob['status']): ChatJob {
  return { id: `job-${messageId}`, messageId, agentId: 'pm', status, error: null, runId: null,
    runStatus: null, startedAt: null, timeoutMs: null, phase: null };
}

test('queued replies remain after earlier completed replies and keep their keys when saved', () => {
  const messages = [message('first', 1), message('second', 2)];
  const first = job('first', 'running');
  const second = job('second', 'queued');
  const rows = chatTimeline(messages, [first, second]);
  const keys = rows.map(({ key }) => key);
  assert.deepEqual(keys, ['first', 'second', 'reply:first:pm', 'reply:second:pm']);

  const savedFirst = message('answer-1', 3, 'first');
  const running = chatTimeline([...messages, savedFirst], [{ ...second, status: 'running' }]);
  assert.deepEqual(running.map(({ key }) => key), keys);
  assert.equal(running[2].message?.id, 'answer-1');
  assert.equal(running[3].job?.messageId, 'second');

  const savedSecond = message('answer-2', 4, 'second');
  const complete = chatTimeline([...messages, savedFirst, savedSecond], [{ ...second, status: 'running' }]);
  assert.deepEqual(complete.map(({ key }) => key), keys);
  assert.equal(complete[3].message?.id, 'answer-2');
});

test('a failure remains under the message that triggered it', () => {
  const rows = chatTimeline([message('first', 1), message('second', 2)], [job('first', 'failed'), job('second', 'running')]);
  assert.deepEqual(rows.map(({ key }) => key), ['first', 'reply:first:pm', 'second', 'reply:second:pm']);
});
