import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatMessageQueueDb, closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Minimal stand-in for a websocket connection: collects every JSON frame the
 * gateway writer forwards so assertions can inspect the outbound protocol.
 */
class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('live events are remapped to the app session id and sequenced', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 2);
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, 1);
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 2);
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    // The provider-native event itself is never forwarded...
    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    // ...but the canonical mapping is recorded and persisted in the database.
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    // Late duplicate from a killed runtime's exit handler.
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    // completeRun is also a no-op once the run already completed.
    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    // A queued message starts the next run before the first run's runtime
    // promise settles (the chat handler's `finally` hasn't executed yet).
    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    // First run's safety net fires late: it must not touch the new run.
    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // The second run's own safety net still works while it is current.
    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const completedRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(completedRun);

    const runningRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(runningRun);

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('replayEvents returns only events after the requested seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-4', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-4',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'c' });

    const replayed = chatRunRegistry.replayEvents('app-run-4', 1);
    assert.deepEqual(replayed.map((event) => event.content), ['b', 'c']);
    assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  });
});

test('attachConnection adds a socket: the earlier tab keeps receiving the live stream', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'before' });

    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });

    // Новая подписка не вытесняет прежнюю вкладку (телефон не глохнет, когда
    // чат открыли на компьютере) — поток уходит в обе.
    assert.deepEqual(firstConnection.frames.map((frame) => frame.content), ['before', 'after']);
    assert.deepEqual(secondConnection.frames.map((frame) => frame.content), ['after']);
  });
});

test('startRun rejects a second concurrent run for the same session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(second, null);

    // After the run finishes a new one is allowed again.
    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    const third = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(third);
  });
});

test('shutdown drain lets the active run finish but rejects every new run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-drain-active', 'codex', '/workspace/demo');
    sessionsDb.createAppSession('app-run-drain-new', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const active = chatRunRegistry.startRun({
      appSessionId: 'app-run-drain-active',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(active);

    chatRunRegistry.beginShutdownDrain();
    assert.equal(chatRunRegistry.isShutdownDraining(), true);
    assert.equal(chatRunRegistry.isProcessing('app-run-drain-active'), true);

    const rejected = chatRunRegistry.startRun({
      appSessionId: 'app-run-drain-new',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(rejected, null);

    chatRunRegistry.completeRun('app-run-drain-active', { exitCode: 0 });
    assert.equal(chatRunRegistry.isProcessing('app-run-drain-active'), false);
  });
});

test('ожидание перед выкладкой держит только неживучих и само истекает без продления', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-predrain-claude', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-predrain-devin', 'devin', '/workspace/demo');
    sessionsDb.createAppSession('app-predrain-opencode', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      assert.equal(chatRunRegistry.beginPreRestartDrain(), true);
      assert.equal(chatRunRegistry.beginPreRestartDrain(), false, 'продление — не новое ожидание');
      assert.equal(chatRunRegistry.isShutdownDraining(), true);

      const opencodeBlocked = chatRunRegistry.startRun({
        appSessionId: 'app-predrain-opencode', provider: 'opencode', providerSessionId: null, connection, userId: null,
      });
      assert.equal(opencodeBlocked, null, 'неживучий провайдер ждёт перезапуска');

      const claudeRun = chatRunRegistry.startRun({
        appSessionId: 'app-predrain-claude', provider: 'claude', providerSessionId: null, connection, userId: null,
      });
      assert.ok(claudeRun, 'Claude переживает перезапуск — его чат не держим');
      chatRunRegistry.completeRun('app-predrain-claude', { exitCode: 0 });

      // Devin тоже переживает: ход держит devin-acp-supervisor, новый сервер
      // подключается к его сокету обратно (isRestartSafeProvider).
      const devinRun = chatRunRegistry.startRun({
        appSessionId: 'app-predrain-devin', provider: 'devin', providerSessionId: null, connection, userId: null,
      });
      assert.ok(devinRun, 'Devin переживает перезапуск через супервизора — его чат не держим');
      chatRunRegistry.completeRun('app-predrain-devin', { exitCode: 0 });

      // Скрипт выкладки оборвался и больше не продлевает аренду.
      now += 121_000;
      assert.equal(chatRunRegistry.isShutdownDraining(), false);
      const opencodeAfter = chatRunRegistry.startRun({
        appSessionId: 'app-predrain-opencode', provider: 'opencode', providerSessionId: null, connection, userId: null,
      });
      assert.ok(opencodeAfter, 'вход открылся сам');
      chatRunRegistry.completeRun('app-predrain-opencode', { exitCode: 0 });
    } finally {
      Date.now = realNow;
    }
  });
});

test('каждое событие работы несёт метку этой работы', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-stamp', 'claude', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-stamp',
      provider: 'claude',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });

    const replayed = chatRunRegistry.replayEvents('app-run-stamp', 0);
    assert.equal(replayed.length, 2);
    for (const event of replayed) {
      // Без метки вкладка, помнящая номера прошлой работы, выбрасывала события
      // новой как «уже виденные» — и не показывала плашку «работает».
      assert.equal(event.runStartedAt, run.startedAt);
    }
  });
});

test('незаякоренный ход держит перезапуск; заякоренный живучий — нет', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-anchor-1', 'devin', '/workspace/demo');
    sessionsDb.createAppSession('app-anchor-2', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();

    const devinRun = chatRunRegistry.startRun({
      appSessionId: 'app-anchor-1',
      provider: 'devin',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(devinRun);

    // Живучий провайдер в сборке (session/new ещё идёт, prompt не отправлен) —
    // перезапуск сейчас убил бы и агента, и принятое сообщение: мешает.
    assert.deepEqual(
      chatRunRegistry.listRestartBlockingRuns().map((run) => run.sessionId),
      ['app-anchor-1'],
    );

    chatRunRegistry.markRunPromptAnchored(devinRun);
    assert.deepEqual(chatRunRegistry.listRestartBlockingRuns(), []);

    // Неживучий провайдер мешает до конца хода — якорь на него не действует.
    const opencodeRun = chatRunRegistry.startRun({
      appSessionId: 'app-anchor-2',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(opencodeRun);
    chatRunRegistry.markRunPromptAnchored(opencodeRun);
    assert.deepEqual(
      chatRunRegistry.listRestartBlockingRuns().map((run) => run.sessionId),
      ['app-anchor-2'],
    );
  });
});

test('щит незаякоренного хода ограничен по времени — зависшая сборка не вечна', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-anchor-old', 'devin', '/workspace/demo');
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-anchor-old',
      provider: 'devin',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: null,
    });
    assert.ok(run);
    run.startedAt = Date.now() - 10 * 60 * 1000;

    assert.deepEqual(chatRunRegistry.listRestartBlockingRuns(), []);
  });
});

test('гашение возвращает недоставленное сообщение в очередь', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-requeue-1', 'devin', '/workspace/demo');
    sessionsDb.createAppSession('app-requeue-2', 'devin', '/workspace/demo');
    const connection = new FakeConnection();

    const lostRun = chatRunRegistry.startRun({
      appSessionId: 'app-requeue-1',
      provider: 'devin',
      providerSessionId: null,
      connection,
      userId: 'u-9',
      pendingMessage: {
        id: 'msg-lost-1',
        userId: 'u-9',
        content: '# Роль Ты — помощник',
        options: { model: 'swe-2-high' },
      },
    });
    assert.ok(lostRun);

    const deliveredRun = chatRunRegistry.startRun({
      appSessionId: 'app-requeue-2',
      provider: 'devin',
      providerSessionId: null,
      connection,
      userId: 'u-9',
      pendingMessage: {
        id: 'msg-safe-1',
        userId: 'u-9',
        content: 'дошло до агента',
        options: {},
      },
    });
    assert.ok(deliveredRun);
    chatRunRegistry.markRunPromptAnchored(deliveredRun);

    assert.equal(chatRunRegistry.requeueUnanchoredRuns(), 1);

    const queued = chatMessageQueueDb.list('app-requeue-1');
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.id, 'msg-lost-1');
    assert.equal(queued[0]?.content, '# Роль Ты — помощник');
    assert.deepEqual(queued[0]?.options, { model: 'swe-2-high' });

    // Заякоренный ход не возвращается — его сообщение уже у агента.
    assert.equal(chatMessageQueueDb.list('app-requeue-2').length, 0);

    // Повторный вызов не дублирует строку.
    assert.equal(chatRunRegistry.requeueUnanchoredRuns(), 0);
    assert.equal(chatMessageQueueDb.list('app-requeue-1').length, 1);
  });
});

test('shutdown leaves a dispatched but unacknowledged prompt for reconciliation', async () => {
  await withIsolatedDatabase(async () => {
    const run = chatRunRegistry.startRun({
      appSessionId: 'dispatched-at-shutdown',
      provider: 'codex',
      providerSessionId: null,
      connection: new FakeConnection(),
      userId: '1',
      pendingMessage: { id: 'possibly-sent', userId: '1', content: 'Prompt', options: {} },
    });
    assert.ok(run);
    assert.equal(chatRunRegistry.markDispatchStarted(run), true);
    assert.equal(chatRunRegistry.requeueUnanchoredRuns(), 0);
    assert.equal(run.pendingMessage?.id, 'possibly-sent');
  });
});

test('сторож закрывает зависшую сборку вместе с процессом — сироты замка больше нет (инцидент 10.12.26)', async () => {
  await withIsolatedDatabase(async () => {
    // Инцидент 10.12.26: ход, ожидающий живой замок беседы, молчал 10 минут —
    // сторож закрывал его «завис до начала ответа», но процесс оставался ждать
    // замок дальше, а обход очереди запускал то же сообщение вторым процессом.
    sessionsDb.createAppSession('app-stuck-lock', 'devin', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-stuck-lock',
      provider: 'devin',
      providerSessionId: null,
      connection,
      userId: '1',
    });
    assert.ok(run);

    // Живой процесс хода, записанный в live-runs (каталог изолированной базы).
    const { spawn } = await import('node:child_process');
    const { registerSurvivableProcess } = await import('@/modules/providers/list/claude/survivor-runs.js');
    const fake = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'claude', '--output-format', 'stream-json'], { stdio: 'ignore' });
    registerSurvivableProcess(fake.pid!, { appSessionId: 'app-stuck-lock', appRunId: run.runId, provider: 'claude' });

    run.startedAt = Date.now() - 11 * 60_000;
    run.lastActivityAt = Date.now() - 11 * 60_000;

    const { sweepRunsOnceForTests } = await import('@/modules/websocket/services/chat-run-registry.service.js');
    sweepRunsOnceForTests();

    assert.equal(run.status, 'completed', 'ход закрыт');
    assert.ok(
      connection.frames.some((frame) => frame.kind === 'error' && /завис до начала ответа/.test(String(frame.content))),
      'человеку — понятная причина',
    );

    // Процесс добит вместе с ходом — замок беседы он больше не держит.
    const gone = await (async () => {
      for (let i = 0; i < 60; i += 1) {
        try {
          process.kill(fake.pid!, 0);
          const { readFileSync } = await import('node:fs');
          if (!readFileSync(`/proc/${fake.pid}/cmdline`, 'utf8')) return true; // зомби — тоже смерть
        } catch {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })();
    try { fake.kill('SIGKILL'); } catch { /* уже добит сторожем */ }
    assert.equal(gone, true, 'процесс зависшей сборки добит, а не оставлен ждать замок');
  });
});
