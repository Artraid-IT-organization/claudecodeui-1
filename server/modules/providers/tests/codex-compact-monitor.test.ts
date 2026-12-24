import test from 'node:test';
import assert from 'node:assert/strict';
import { compactMonitor } from '../services/codex-compact-monitor.js';

const usage = (turnId: string, totalTokens: number) => ({
  threadId: 'chat', turnId, tokenUsage: { last: { totalTokens }, modelContextWindow: 258000 },
});
const turn = (status: string) => ({ threadId: 'chat', turn: { id: 'new', status } });
const item = { threadId: 'chat', turnId: 'new', item: { type: 'contextCompaction' } };

test('only native compaction of the intended turn confirms success and updates counts', async () => {
  const monitor = compactMonitor('chat');
  monitor.onNote('thread/tokenUsage/updated', usage('old', 245000));
  monitor.start();
  monitor.onNote('turn/started', turn('inProgress'));
  monitor.onNote('thread/tokenUsage/updated', usage('new', 32000));
  monitor.onNote('thread/tokenUsage/updated', usage('old', 50));
  monitor.onNote('thread/tokenUsage/updated', { ...usage('new', 5), threadId: 'other' });
  monitor.onNote('item/completed', item);
  monitor.onNote('turn/completed', turn('completed'));
  await monitor.done;
  assert.deepEqual(monitor.counts(), { before: 245000, after: 32000, total: 258000 });
});

test('incomplete, failed and interrupted compactions never look successful', async () => {
  for (const status of ['completed', 'failed', 'interrupted']) {
    const monitor = compactMonitor('chat');
    monitor.start();
    monitor.onNote('turn/started', turn('inProgress'));
    monitor.onNote('item/completed', status === 'completed' ? { ...item, turnId: 'old' } : item);
    monitor.onNote('turn/completed', turn(status));
    await assert.rejects(monitor.done);
  }
});
