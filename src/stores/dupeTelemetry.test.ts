import assert from 'node:assert/strict';
import test from 'node:test';

import type { NormalizedMessage } from './useSessionStore';
import { detectFeedDupe } from './dupeTelemetry';

const userMsg = (id: string, ts: string, extra: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  id, sessionId: 's', timestamp: ts, provider: 'devin', kind: 'text', role: 'user',
  content: 'одинаковый текст', ...extra,
});

function captureFetch() {
  const calls: unknown[] = [];
  (globalThis as Record<string, unknown>).fetch = async (_url: unknown, init: unknown) => {
    calls.push(JSON.parse((init as { body: string }).body));
    return { ok: true };
  };
  return calls;
}

test('дубль: серверная копия + живая queued-строка рядом — событие уходит', () => {
  const calls = captureFetch();
  detectFeedDupe('sess-1', 'devin', [
    userMsg('srv-1', '2026-11-30T10:00:05.000Z'),
    userMsg('queued_cm-1', '2026-11-30T10:00:01.000Z', { clientMessageId: 'cm-1' }),
  ]);
  assert.equal(calls.length, 1);
  const event = calls[0] as { event: string; first: { id: string }; second: { id: string } };
  assert.equal(event.event, 'feed-dupe-user-message');
  assert.equal(event.first.id, 'srv-1');
  assert.equal(event.second.id, 'queued_cm-1');
});

test('не дубль: две настоящие отправки одного текста с разными clientMessageId — молчим', () => {
  const calls = captureFetch();
  detectFeedDupe('sess-2', 'devin', [
    userMsg('local_1_aaa', '2026-11-30T10:00:01.000Z', { clientMessageId: 'cm-1' }),
    userMsg('local_2_bbb', '2026-11-30T10:05:01.000Z', { clientMessageId: 'cm-2' }),
  ]);
  assert.equal(calls.length, 0);
});

test('не дубль: пара далеко по времени — молчим', () => {
  const calls = captureFetch();
  detectFeedDupe('sess-3', 'devin', [
    userMsg('srv-1', '2026-11-30T10:00:05.000Z'),
    userMsg('queued_cm-9', '2026-11-30T11:30:01.000Z', { clientMessageId: 'cm-9' }),
  ]);
  assert.equal(calls.length, 0);
});

test('не дубль: разный текст — молчим', () => {
  const calls = captureFetch();
  const other = userMsg('queued_cm-1', '2026-11-30T10:00:01.000Z', { clientMessageId: 'cm-1', content: 'другой' });
  detectFeedDupe('sess-4', 'devin', [userMsg('srv-1', '2026-11-30T10:00:05.000Z'), other]);
  assert.equal(calls.length, 0);
});

test('одна и та же пара отчитывается один раз', () => {
  const calls = captureFetch();
  const rows = [
    userMsg('srv-1', '2026-11-30T10:00:05.000Z'),
    userMsg('queued_cm-1', '2026-11-30T10:00:01.000Z', { clientMessageId: 'cm-1' }),
  ];
  detectFeedDupe('sess-1-repeat', 'devin', rows);
  detectFeedDupe('sess-1-repeat', 'devin', rows);
  assert.equal(calls.length, 1);
});
