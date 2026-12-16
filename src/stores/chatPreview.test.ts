import assert from 'node:assert/strict';
import test from 'node:test';
import { clearChatPreview, readChatPreview, saveChatPreview } from './chatPreview';
import type { NormalizedMessage } from './useSessionStore';

const row: NormalizedMessage = {
  kind: 'text', role: 'assistant', provider: 'claude', sessionId: 'chat',
  id: 'm', content: 'Hello', timestamp: '2026-12-16T08:00:00Z',
};

test('chat preview is limited to one account, session, recent page and plain text', (t) => {
  let stored = '';
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    setItem: (_key: string, data: string) => { stored = data; },
    getItem: () => stored || null,
    removeItem: () => { stored = ''; },
  } });
  saveChatPreview('A', 'chat', [
    { ...row, files: [{ path: 'private' }], toolInput: 'private' },
    { ...row, kind: 'stream_delta', content: 'private' },
    { ...row, isCommentary: true, content: 'private' },
    { ...row, sessionId: 'other', content: 'private' },
  ]);
  assert.ok(!stored.includes('private'));
  assert.deepEqual(readChatPreview('A', 'other'), []);
  assert.deepEqual(readChatPreview('A', 'chat'), [row]);
  assert.deepEqual(readChatPreview('B', 'chat'), []);
  assert.equal(stored, '');
  saveChatPreview('A', 'chat', Array(120).fill(row));
  assert.equal(readChatPreview('A', 'chat').length, 60);
  stored = JSON.stringify({ ...JSON.parse(stored), time: Date.now() - 600_001 });
  assert.deepEqual(readChatPreview('A', 'chat'), []);
  saveChatPreview('A', 'chat', [{ ...row, content: 'x'.repeat(66000) }, row]);
  assert.deepEqual(readChatPreview('A', 'chat'), [row]);
  clearChatPreview();
  assert.equal(stored, '');
  stored = '{';
  assert.deepEqual(readChatPreview('A', 'chat'), []);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw Error('denied'); } });
  saveChatPreview('A', 'chat', [row]);
  assert.deepEqual(readChatPreview('A', 'chat'), []);
});
