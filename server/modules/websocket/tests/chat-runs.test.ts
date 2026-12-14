import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatMessageQueueDb, chatRunsDb, closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { registerSurvivableProcess } from '@/modules/providers/list/claude/survivor-runs.js';
import { chatRunRegistry, getLastRunOutcome, reconcilePersistedRuns, sweepRunsOnceForTests } from '@/modules/websocket/services/chat-run-registry.service.js';
import { listChatQueue } from '@/modules/websocket/services/chat-queue.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Журнал ходов (chat_runs) — терминальный исход хода на диске.
 *
 * Проверяем класс «молчаливый обрыв»: ход помечался «running» только в
 * памяти сервера, и смерть процесса оставляла ленту без конца и без
 * причины. Теперь исход переживает сервер, а сверка при подъёме закрывает
 * осиротевшие строки и возвращает недошедшие сообщения в очередь.
 */

class FakeConnection {
  readyState = 1;
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: (liveDir: string) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const previousLiveRunsDir = process.env.CLOUDCLI_LIVE_RUNS_DIR;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-runs-'));
  const databasePath = path.join(tempDirectory, 'auth.db');
  const liveDir = path.join(tempDirectory, 'live-runs');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  process.env.CLOUDCLI_LIVE_RUNS_DIR = liveDir;
  await initializeDatabase();

  try {
    await runTest(liveDir);
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    if (previousLiveRunsDir === undefined) {
      delete process.env.CLOUDCLI_LIVE_RUNS_DIR;
    } else {
      process.env.CLOUDCLI_LIVE_RUNS_DIR = previousLiveRunsDir;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('ход пишется в журнал при старте и закрывается терминальным статусом', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('jr-1', 'devin', '/workspace/demo');

    const run = chatRunRegistry.startRun({
      appSessionId: 'jr-1',
      provider: 'devin',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: '1',
      pendingMessage: { id: 'm-1', userId: '1', content: 'сделай', options: {} },
    });
    assert.ok(run);

    const running = chatRunsDb.runningForSession('jr-1');
    assert.equal(running?.status, 'running');
    assert.equal(running?.pending?.content, 'сделай');

    chatRunRegistry.markRunPromptAnchored(run);
    assert.equal(chatRunsDb.runningForSession('jr-1')?.pending, null);
    assert.equal(chatRunsDb.runningForSession('jr-1')?.promptAnchored, true);

    run.writer.sendComplete({ exitCode: 0 });
    const finished = chatRunsDb.latestFinishedForSession('jr-1');
    assert.equal(finished?.status, 'completed');
    assert.ok(finished?.finishedAt);
  });
});

test('падение хода пишет причину — плашке есть что показать после перезагрузки', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('jr-2', 'devin', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'jr-2',
      provider: 'devin',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: '1',
    });
    assert.ok(run);

    chatRunRegistry.noteRunFailure(run, 'У Devin кончился лимит бесплатной модели');
    run.writer.sendComplete({ exitCode: 1 });

    const finished = chatRunsDb.latestFinishedForSession('jr-2');
    assert.equal(finished?.status, 'failed');
    assert.equal(finished?.error, 'У Devin кончился лимит бесплатной модели');
  });
});

test('остановка человеком — не ошибка: исход «aborted», без текста ошибки', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('jr-3', 'claude', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'jr-3',
      provider: 'claude',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: '1',
    });
    assert.ok(run);
    run.writer.sendComplete({ exitCode: 0, aborted: true });
    assert.equal(chatRunsDb.latestFinishedForSession('jr-3')?.status, 'aborted');
  });
});

test('сверка при старте: «running» без живого процесса — обрыв, сообщение обратно в очередь', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('jr-4', 'devin', '/workspace/demo');
    // Так выглядит строка хода, умершего вместе с прошлым сервером в середине
    // сборки: journal есть, процесса нет, сообщение ещё не у агента.
    chatRunsDb.begin({
      runId: 'run-dead-1',
      sessionId: 'jr-4',
      provider: 'devin',
      pending: { id: 'lost-9', userId: '1', content: 'не доехало', options: {} },
    });

    const closed = reconcilePersistedRuns();

    assert.equal(closed, 1);
    const finished = chatRunsDb.latestFinishedForSession('jr-4');
    assert.equal(finished?.status, 'interrupted');
    assert.ok(finished?.error);
    // Сообщение вернулось в очередь и уйдёт обычным обходом после подъёма.
    assert.deepEqual(listChatQueue('jr-4').map((item) => item.id), ['lost-9']);
  });
});

test('сверка не трогает заякоренный ход и не дублирует вернувшееся сообщение', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('jr-5', 'devin', '/workspace/demo');
    chatRunsDb.begin({
      runId: 'run-dead-2',
      sessionId: 'jr-5',
      provider: 'devin',
      pending: { id: 'back-1', userId: '1', content: 'уже в очереди', options: {} },
    });
    // Штатное гашение уже вернуло строку до смерти сервера.
    chatMessageQueueDb.append({ id: 'back-1', sessionId: 'jr-5', userId: '1', content: 'уже в очереди', options: {} });

    const closed = reconcilePersistedRuns();
    assert.equal(closed, 1);
    // INSERT OR IGNORE по id — копии в очереди нет.
    assert.equal(listChatQueue('jr-5').length, 1);
  });
});

test('сверка не трогает живой ход, который уже в реестре', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('jr-6', 'devin', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'jr-6',
      provider: 'devin',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: '1',
    });
    assert.ok(run);

    const closed = reconcilePersistedRuns();
    assert.equal(closed, 0);
    assert.equal(chatRunsDb.runningForSession('jr-6')?.status, 'running');
  });
});

test('сторож проверяет процесс именно текущего хода Codex', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('jr-7', 'codex', '/workspace/demo');
    const conn = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'jr-7',
      provider: 'codex',
      providerSessionId: null,
      connection: conn,
      userId: '1',
    });
    assert.ok(run);

    run.startedAt = Date.now() - 120_000;
    assert.equal(chatRunRegistry.markDispatchStarted(run), true);
    run.promptAnchored = true;
    run.lastActivityAt = Date.now() - 60_000;

    registerSurvivableProcess(4_194_304, { provider: 'codex', appSessionId: 'jr-7', appRunId: 'previous-run' });
    sweepRunsOnceForTests();
    assert.equal(run.status, 'running', 'старая запись не доказывает смерть текущего хода');

    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'codex-worker.provider', '--cloudcli-codex-worker'], { stdio: 'ignore' });
    const closed = once(worker, 'exit');
    try {
      registerSurvivableProcess(worker.pid!, { provider: 'codex', appSessionId: 'jr-7', appRunId: run.runId });
      sweepRunsOnceForTests();
      assert.equal(run.status, 'running');
      assert.ok(!conn.frames.some((frame) => frame.kind === 'error'));
    } finally {
      worker.kill();
      await closed;
    }

    sweepRunsOnceForTests();

    assert.equal(run.status, 'completed');
    const finished = chatRunsDb.latestFinishedForSession('jr-7');
    assert.equal(finished?.status, 'unknown');
    assert.ok(finished?.error?.includes('без подтверждённого исхода'));
    // Вкладке ушли видимая ошибка и complete.
    assert.ok(conn.frames.some((frame) => frame.kind === 'error'));
    assert.ok(conn.frames.some((frame) => frame.kind === 'complete'));
  });
});

test('подписка снимает старую плашку только при однозначном успешном финале Codex', async () => {
  await withIsolatedDatabase(async (liveDir) => {
    const sessionId = 'recovered-codex';
    const runId = 'recovered-run';
    const startedAt = Date.now() - 120_000;
    const error = 'Процесс агента завершился без подтверждённого исхода. Проверьте историю и результаты перед повтором.';
    sessionsDb.createAppSession(sessionId, 'codex', '/workspace/demo');
    for (const id of [runId, 'older-run']) {
      chatRunsDb.begin({ runId: id, sessionId, provider: 'codex', pending: null });
      chatRunsDb.markAnchored(id);
      const started = id === runId ? startedAt : startedAt - 120_000;
      getConnection().prepare('UPDATE chat_runs SET started_at = ? WHERE run_id = ?').run(new Date(started).toISOString(), id);
    }
    chatRunsDb.finish(runId, { status: 'unknown', error });
    chatRunsDb.finish('older-run', { status: 'failed', error: 'Сбой старого хода' });

    await mkdir(liveDir);
    const journal = path.join(liveDir, `codex-${sessionId}-${startedAt + 100}-worker.events.jsonl`);
    const unrelated = path.join(liveDir, `codex-${sessionId}-${startedAt - 100}-old.events.jsonl`);
    const completed = '{"type":"turn.completed"}\n{"type":"worker.completed","exitCode":0}\n';
    await writeFile(unrelated, completed);
    await writeFile(journal, '{"type":"worker.completed","exitCode":0}\n');
    assert.equal(getLastRunOutcome(sessionId)?.error, error);

    await writeFile(journal, completed);
    assert.equal(getLastRunOutcome(sessionId), null);
    assert.equal(chatRunsDb.latestFinishedForSession(sessionId)?.status, 'unknown');

    await writeFile(path.join(liveDir, `codex-${sessionId}-${startedAt + 200}-other.events.jsonl`), completed);
    assert.equal(getLastRunOutcome(sessionId)?.error, error);
  });
});

test('restart reconciliation preserves an ambiguous send and never dispatches it again', async () => {
  await withIsolatedDatabase(() => {
    const sessionId = 'restart-ambiguous';
    sessionsDb.createAppSession(sessionId, 'codex', '/workspace/demo');
    chatRunsDb.begin({
      runId: 'run-ambiguous',
      sessionId,
      provider: 'codex',
      pending: { id: 'pending-ambiguous', userId: '1', content: 'do work', options: {} },
    });
    chatRunsDb.markDispatchStarted('run-ambiguous');
    assert.equal(reconcilePersistedRuns(), 1);
    assert.equal(reconcilePersistedRuns(), 0);
    assert.equal(chatRunsDb.latestFinishedForSession(sessionId)?.status, 'unknown');
    assert.equal(chatMessageQueueDb.peekFirst(sessionId), null);
    assert.equal(chatMessageQueueDb.list(sessionId)[0]?.state, 'failed');
  });
});
