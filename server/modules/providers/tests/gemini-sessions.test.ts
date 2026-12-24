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

const brain = path.join(home, '.gemini/antigravity-cli/brain');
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

const transcriptPath = (conversationId: string) =>
  path.join(brain, conversationId, '.system_generated', 'logs', 'transcript.jsonl');

const writeTranscript = async (conversationId: string, records: unknown[]) => {
  const file = transcriptPath(conversationId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, records.map((record) => JSON.stringify(record) + '\n').join(''));
  return file;
};

const userInput = (step: number, request: string, extra = '') => ({
  step_index: step,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  status: 'DONE',
  created_at: '2026-12-24T09:00:00Z',
  content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>${extra}`,
});

const plannerResponse = (step: number, content: string) => ({
  step_index: step,
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  created_at: '2026-12-24T09:00:01Z',
  model: 'gemini-4-neon-high',
  content,
});

test('Gemini waits for a real user prompt in both indexers and omits context from history', async () => {
  const sync = new GeminiSessionSynchronizer();
  const sessionId = 'a1234567-0000-4000-8000-000000000001';
  const file = await writeTranscript(sessionId, []);
  assert.equal(await sync.synchronizeFile(file), null);
  await appendFile(file, JSON.stringify({
    step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: '2026-12-24T09:00:00Z',
    content: '<USER_REQUEST>\n  <session_context>\nInitial context\n</session_context>\n</USER_REQUEST>',
  }) + '\n');
  assert.equal(await sync.synchronize(), 0);
  assert.equal(await sync.synchronizeFile(file), null);
  assert.equal(sessionsDb.getSessionById(sessionId), null);

  await appendFile(file, JSON.stringify(userInput(1, 'Проверь расчёт\nДоставка')) + '\n');
  await appendFile(file, JSON.stringify(plannerResponse(2, 'Готово')) + '\n');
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
  const native = 'b1234567-0000-4000-8000-000000000002';
  asUser(109, () => sessionsDb.createAppSession('bound', 'gemini', home, 'Custom title'));
  sessionsDb.assignProviderSessionId('bound', native);
  const file = await writeTranscript(native, [
    userInput(0, 'Visible prompt', '\n<ADDITIONAL_METADATA>\nThe current local time is now.\n</ADDITIONAL_METADATA>'),
    plannerResponse(1, 'Answer'),
  ]);
  assert.equal(await new GeminiSessionSynchronizer().synchronizeFile(file), 'bound');
  assert.equal(sessionsDb.getSessionById(native), null);
  assert.equal(sessionsDb.getSessionById('bound')?.custom_name, 'Custom title');
  const history = await new GeminiSessionsProvider().fetchHistory('bound', { providerSessionId: native });
  assert.deepEqual(history.messages.map((m) => m.content), ['Visible prompt', 'Answer']);
});

test('Gemini history renders thinking, tool calls and their results', async () => {
  const native = 'c1234567-0000-4000-8000-000000000003';
  await writeTranscript(native, [
    userInput(0, 'Создай файл'),
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-24T09:00:01Z', model: 'gemini-4-neon-high',
      thinking: 'Need to create the file.',
      tool_calls: [{ name: 'write_file', args: { Path: '/tmp/x.txt' } }],
    },
    {
      step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE',
      created_at: '2026-12-24T09:00:02Z', content: 'Created file.',
    },
    plannerResponse(3, 'Готово'),
  ]);
  const history = await new GeminiSessionsProvider().fetchHistory('web', { providerSessionId: native });
  const kinds = history.messages.map((m) => m.kind);
  assert.deepEqual(kinds, ['text', 'thinking', 'tool_use', 'text']);
  const toolUse = history.messages.find((m) => m.kind === 'tool_use');
  assert.equal(toolUse?.toolName, 'write_file');
  assert.equal(toolUse?.toolResult?.content, 'Created file.');
});
