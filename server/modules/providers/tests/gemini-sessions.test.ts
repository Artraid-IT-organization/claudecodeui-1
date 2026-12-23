import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const home = await mkdtemp(path.join(os.tmpdir(), 'gemini-sessions-'));
process.env.HOME = home;
process.env.DATABASE_PATH = path.join(home, 'auth.db');
process.env.OPEN_REGISTRATION = 'true';
process.env.PLATFORM_OWNER_WEB_USER_IDS = '1';

const { initializeDatabase, closeConnection, sessionsDb } = await import('@/modules/database/index.js');
const { runWithRequestRuntimeContext } = await import('@/shared/request-context.js');
const { GeminiSessionSynchronizer } = await import('@/modules/providers/list/gemini/gemini-session-synchronizer.provider.js');
const { GeminiSessionsProvider } = await import('@/modules/providers/list/gemini/gemini-sessions.provider.js');
const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');
const { clientUserIds, canReceiveProviderEvents, broadcastRealtimeEvent, connectedClients } =
  await import('@/modules/websocket/services/websocket-state.service.js');

const chats = path.join(home, '.gemini/tmp/project/chats');
await mkdir(chats, { recursive: true });
await initializeDatabase();
test.after(async () => {
  closeConnection();
  await rm(home, { recursive: true, force: true });
});

function asUser<T>(userId: number, fn: () => T) {
  return runWithRequestRuntimeContext({
    userId, claudeConfigDir: path.join(home, 'account-' + userId), workspaceRoot: home,
  }, fn);
}

const jsonl = (...records: unknown[]) => records.map((record) => JSON.stringify(record) + '\n').join('');
const context = { id: 'env', type: 'user', content: [{ text: '  <session_context>\nInitial context\n</session_context>' }] };
const hook = { id: 'hook', type: 'user', content: '<hook_context>\nSystem hook\n</hook_context>' };

test('Gemini waits for a real user prompt in both indexers and omits context from history', async () => {
  const sync = new GeminiSessionSynchronizer();
  const sessionId = 'a1234567-test';
  const file = path.join(chats, 'session-test-a1234567.jsonl');
  await writeFile(file, jsonl({ sessionId }));
  assert.equal(await sync.synchronizeFile(file), null);
  await appendFile(file, jsonl(context, hook, { id: 'empty', type: 'user', content: '  ' }));
  assert.equal(await sync.synchronize(), 0);
  assert.equal(await sync.synchronizeFile(file), null);
  assert.equal(sessionsDb.getSessionById(sessionId), null);

  await appendFile(file, jsonl(
    { id: 'q', type: 'user', content: [{ text: 'Проверь расчёт\nДоставка' }] },
    { id: 'a', type: 'gemini', content: 'Готово' },
  ));
  assert.equal(await sync.synchronizeFile(file), sessionId);
  assert.equal(await sync.synchronize(), 1);
  assert.equal(sessionsDb.getSessionById(sessionId)?.custom_name, 'Проверь расчёт');
  const history = await new GeminiSessionsProvider().fetchHistory('web', { providerSessionId: sessionId });
  assert.deepEqual(history.messages.map((m) => m.content), ['Проверь расчёт\nДоставка', 'Готово']);
});

test('Gemini hides old unowned placeholders before pagination and keeps the author’s own chat', () => {
  // The default feed hides projects under /tmp, where the test database may live.
  const project = '/workspace/gemini-web';
  const old = 'old-gemini';
  sessionsDb.createSession(old, 'gemini', project, '<session_context>');
  sessionsDb.createSession('cli-gemini', 'gemini', project, 'Terminal');
  asUser(107, () => sessionsDb.createAppSession('mine', 'gemini', project, 'My conversation'));
  asUser(108, () => sessionsDb.createAppSession('other', 'gemini', project, 'Other'));
  asUser(107, () => sessionsDb.createAppSession('my-tag', 'gemini', project, '<session_context>'));
  const page = asUser(107, () => sessionsService.listRecentSessions(1, 0));
  assert.equal(page.total, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(asUser(107, () => sessionsService.listRecentSessions(20, 0))
    .conversations.map((c) => c.sessionId).sort(), ['mine', 'my-tag']);
  assert.equal(asUser(108, () => sessionsDb.countSessionsByProjectPath(project, 'hide-codex')), 1);
  const host = asUser(1, () => sessionsService.listRecentSessions(20, 0)).conversations.map((c) => c.sessionId);
  assert.ok(host.includes('cli-gemini'));
  assert.ok(!host.includes(old));
  assert.ok(sessionsDb.getSessionById(old));
  assert.throws(() => asUser(107, () => sessionsService.getSessionDetailsById(old)), { code: 'PROVIDER_NOT_ALLOWED' });
  assert.equal(asUser(107, () => sessionsService.getSessionDetailsById('mine')).sessionId, 'mine');
});

test('Gemini updates go to the initiating user and never to an unrelated guest', () => {
  const received: string[] = [];
  const client = { readyState: 1, send: (data: string) => { received.push(data); } };
  clientUserIds.set(client, 107);
  connectedClients.add(client);
  try {
    asUser(107, () => sessionsDb.createAppSession('my-live', 'gemini', home, 'Mine'));
    asUser(108, () => sessionsDb.createAppSession('other-live', 'gemini', home, 'Other'));
    sessionsDb.createSession('cli-live', 'gemini', home, 'Terminal');
    assert.equal(canReceiveProviderEvents(client, 'gemini'), false);
    for (const sessionId of ['my-live', 'other-live', 'cli-live']) {
      broadcastRealtimeEvent(JSON.stringify({ kind: 'session_upserted', sessionId }), 'gemini');
    }
    assert.deepEqual(received.map((event) => JSON.parse(event).sessionId), ['my-live']);
  } finally {
    connectedClients.delete(client);
    clientUserIds.delete(client);
  }
});

test('Gemini reindexing preserves a web chat and reads its visible prompt', async () => {
  const native = 'b1234567-test';
  const file = path.join(chats, 'session-test-b1234567.jsonl');
  asUser(109, () => sessionsDb.createAppSession('bound', 'gemini', home, 'Custom title'));
  sessionsDb.assignProviderSessionId('bound', native);
  await writeFile(file, jsonl(
    { sessionId: native }, context,
    { id: 'q', type: 'user', displayContent: ['Visible prompt'], content: 'Expanded prompt' },
  ));
  assert.equal(await new GeminiSessionSynchronizer().synchronizeFile(file), 'bound');
  assert.equal(sessionsDb.getSessionById(native), null);
  assert.equal(sessionsDb.getSessionById('bound')?.custom_name, 'Custom title');
  const history = await new GeminiSessionsProvider().fetchHistory('bound', { providerSessionId: native });
  assert.deepEqual(history.messages.map((m) => m.content), ['Visible prompt']);
});
