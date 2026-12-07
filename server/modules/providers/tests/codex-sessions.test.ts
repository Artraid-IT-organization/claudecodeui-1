import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatMessagesDb, chatRunsDb, closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'codex-provider-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Writes one Codex rollout transcript. `firstUserMessage` mirrors the
 * `event_msg`/`user_message` payload the runtime records for the prompt the
 * user typed; omitting it produces a transcript with no user turn.
 */
const writeCodexTranscript = async (
  homeDir: string,
  codexSessionId: string,
  workspacePath: string,
  firstUserMessage?: string,
): Promise<string> => {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '07', '07');
  await mkdir(sessionsDir, { recursive: true });

  const lines: string[] = [
    JSON.stringify({ type: 'session_meta', payload: { id: codexSessionId, cwd: workspacePath } }),
  ];
  if (firstUserMessage !== undefined) {
    lines.push(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: firstUserMessage } }));
  }

  const filePath = path.join(sessionsDir, `rollout-${codexSessionId}.jsonl`);
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
};

test('Codex synchronizer preserves the title assigned when CloudCLI creates a session', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-app-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await writeCodexTranscript(tempRoot, 'codex-app-1', workspacePath, 'Provider transcript title must not win');
    await withIsolatedDatabase(async () => {
      // The app allocates its own id and later maps the provider id onto it,
      // exactly as a message sent from cloudcli does.
      sessionsDb.createAppSession('app-1', 'codex', workspacePath, 'Fix the login redirect');
      sessionsDb.assignProviderSessionId('app-1', 'codex-app-1');

      const synchronizer = new CodexSessionSynchronizer();
      await synchronizer.synchronize();

      assert.equal(sessionsDb.getSessionById('app-1')?.custom_name, 'Fix the login redirect');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex synchronizer skips sub-agent rollout files', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-subagent-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // Codex >=0.144 spawn_agent threads write their own rollout files into the
    // same sessions tree, marked via thread_source/source in session_meta.
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      path.join(sessionsDir, 'rollout-codex-subagent-1.jsonl'),
      `${JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'codex-subagent-1',
          cwd: workspacePath,
          thread_source: 'subagent',
          parent_thread_id: 'codex-parent-1',
          source: { subagent: { thread_spawn: { parent_thread_id: 'codex-parent-1', depth: 1 } } },
        },
      })}\n`,
      'utf8'
    );
    await writeCodexTranscript(tempRoot, 'codex-parent-1', workspacePath);

    await withIsolatedDatabase(async () => {
      const synchronizer = new CodexSessionSynchronizer();
      const processed = await synchronizer.synchronize();

      assert.equal(processed, 1);
      assert.ok(sessionsDb.getSessionById('codex-parent-1'));
      assert.equal(sessionsDb.getSessionById('codex-subagent-1'), null);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex synchronizer leaves indexed sessions untitled when no name is available', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-indexed-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // A CLI-created session has no app row; its first user message must NOT be
    // used as the title, preserving the existing indexing behavior.
    await writeCodexTranscript(tempRoot, 'codex-indexed-1', workspacePath, 'This prompt should be ignored');
    await withIsolatedDatabase(async () => {
      const synchronizer = new CodexSessionSynchronizer();
      await synchronizer.synchronize();

      assert.equal(sessionsDb.getSessionById('codex-indexed-1')?.custom_name, 'Untitled Codex Session');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history preserves wrapped exec tool calls and results', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-exec-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-exec-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    const wrappedCalls = [
      {
        callId: 'shell-command-1',
        input: 'const cmds = ["echo one", "echo two"]; await Promise.all(cmds.map(command => tools.shell_command({ command })));',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'echo one\necho two' }),
      },
      {
        callId: 'json-shell-command-1',
        input: 'const r = await tools.shell_command({"command":"Get-Content -Raw README.md","workdir":"C:\\\\workspace","timeout_ms":10000}); text(r)',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'Get-Content -Raw README.md' }),
      },
      {
        callId: 'exec-command-1',
        input: 'await tools.exec_command({"command":"echo current"});',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'echo current' }),
      },
      { callId: 'apply-patch-1', input: 'await tools.apply_patch("*** Begin Patch\\n*** End Patch");' },
      { callId: 'web-run-1', input: 'await tools.web__run({ search_query: [{ q: "Codex" }] });' },
      { callId: 'update-plan-1', input: 'await tools.update_plan({ plan: [] });' },
      { callId: 'unknown-1', input: 'await tools.unknown_wrapper({ value: true });' },
    ];
    const transcriptLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
    ];
    for (const call of wrappedCalls) {
      transcriptLines.push(
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'exec', call_id: call.callId, input: call.input },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: call.callId, output: `result:${call.callId}` },
        }),
      );
    }
    await writeFile(transcriptPath, `${transcriptLines.join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-exec-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-exec-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-exec-1');
      const toolUses = history.messages.filter((message) => message.kind === 'tool_use');
      const toolResults = history.messages.filter((message) => message.kind === 'tool_result');
      const toolUsesById = new Map(toolUses.map((message) => [message.toolId, message]));
      const toolResultsById = new Map(toolResults.map((message) => [message.toolId, message]));

      assert.equal(toolUses.length, wrappedCalls.length);
      assert.equal(toolResults.length, wrappedCalls.length);
      for (const call of wrappedCalls) {
        const toolUse = toolUsesById.get(call.callId);
        assert.ok(toolUse);
        assert.equal(toolUse.toolName, call.expectedToolName || 'exec');
        assert.equal(toolUse.toolInput, call.expectedToolInput || call.input);
        assert.equal(toolUse.toolResult?.content, `result:${call.callId}`);
        assert.equal(toolResultsById.get(call.callId)?.content, `result:${call.callId}`);
      }
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex live reasoning is normalized as thinking, not assistant text', () => {
  // Форма из transformCodexEvent: роль assistant, флаг — внутри message.
  const [message] = new CodexSessionsProvider().normalizeMessage({
    type: 'item',
    itemType: 'reasoning',
    message: { role: 'assistant', content: '**Checking primes**', isReasoning: true },
  }, 'session-1');
  assert.equal(message?.kind, 'thinking');
  assert.equal(message?.content, '**Checking primes**');
});

test('Codex commentary is normalized as work text while final answers stay replies', () => {
  const provider = new CodexSessionsProvider();
  const [commentary] = provider.normalizeMessage({
    type: 'item',
    itemType: 'agent_message',
    phase: 'commentary',
    message: { role: 'assistant', content: 'Проверяю живой сайт после сборки.' },
  }, 'session-1');
  const [finalAnswer] = provider.normalizeMessage({
    type: 'item',
    itemType: 'agent_message',
    phase: 'final_answer',
    message: { role: 'assistant', content: 'Готово.' },
  }, 'session-1');

  assert.equal(commentary?.kind, 'thinking');
  assert.equal(commentary?.content, 'Проверяю живой сайт после сборки.');
  assert.equal(commentary?.isCommentary, true);
  assert.equal(finalAnswer?.kind, 'text');
  assert.equal(finalAnswer?.role, 'assistant');
});

test('Codex live command output is emitted as a tool result', () => {
  const messages = new CodexSessionsProvider().normalizeMessage({
    type: 'item',
    itemType: 'command_execution',
    command: 'npm test',
    output: '12 tests passed',
    exitCode: 0,
    status: 'completed',
  }, 'session-1');

  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.kind, 'tool_use');
  assert.equal(messages[0]?.toolName, 'Bash');
  assert.equal(messages[1]?.kind, 'tool_result');
  assert.equal(messages[1]?.toolId, messages[0]?.toolId);
  assert.equal(messages[1]?.content, '12 tests passed');
  assert.equal(messages[1]?.isError, false);
});

test('Codex live command failure is visible as an error result', () => {
  const messages = new CodexSessionsProvider().normalizeMessage({
    type: 'item',
    itemType: 'command_execution',
    command: 'npm test',
    output: 'test failed',
    exitCode: 1,
    status: 'failed',
  }, 'session-1');

  assert.equal(messages[1]?.kind, 'tool_result');
  assert.equal(messages[1]?.content, 'test failed');
  assert.equal(messages[1]?.isError, true);
});

test('Codex history reads user prompts from response_item (SDK >=0.172 format)', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-history-172-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-172-1';
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '12', '04');
    await mkdir(sessionsDir, { recursive: true });
    const transcriptPath = path.join(sessionsDir, `rollout-${providerSessionId}.jsonl`);
    const ri = (text: unknown, ts: string) => JSON.stringify({
      timestamp: ts,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: text },
    });
    // Новый формат: промпты лежат только в response_item; рядом — служебные
    // вставки (env_context + AGENTS.md в одной записи), которые в ленту
    // попадать не должны.
    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath, originator: 'codex_sdk_ts', cli_version: '0.172.0' } }),
      ri([
        { type: 'input_text', text: `# AGENTS.md instructions for ${workspacePath}\n<INSTRUCTIONS>\nsystem\n` },
        { type: 'input_text', text: `<environment_context>\n  <cwd>${workspacePath}</cwd>\n</environment_context>` },
      ], '2026-12-04T12:08:22.745Z'),
      ri([{ type: 'input_text', text: 'Почини логин на сайте' }], '2026-12-04T12:08:22.781Z'),
      ri([{ type: 'input_text', text: 'А теперь добавь тесты' }], '2026-12-04T12:21:03.009Z'),
      JSON.stringify({ timestamp: '2026-12-04T12:21:30.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Готово' }] } }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const appSessionId = sessionsDb.createSession(providerSessionId, 'codex', workspacePath, 'test', undefined, undefined, transcriptPath);
      const history = await new CodexSessionsProvider().fetchHistory(appSessionId);
      const userTexts = history.messages.filter((m) => m.role === 'user').map((m) => m.content);

      assert.deepEqual(userTexts, ['Почини логин на сайте', 'А теперь добавь тесты']);
      assert.ok(!history.messages.some((m) => String(m.content).includes('environment_context')));
      assert.ok(!history.messages.some((m) => String(m.content).includes('AGENTS.md instructions')));
      assert.equal(history.messages.filter((m) => m.role === 'assistant').length, 1);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history does not double-count prompts written in both old and new formats', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-history-dual-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-dual-1';
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '12', '01');
    await mkdir(sessionsDir, { recursive: true });
    const transcriptPath = path.join(sessionsDir, `rollout-${providerSessionId}.jsonl`);
    const promptText = 'Один и тот же промпт';
    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath, cli_version: '0.146.0' } }),
      JSON.stringify({ timestamp: '2026-12-01T14:00:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: promptText } }),
      JSON.stringify({ timestamp: '2026-12-01T14:00:00.050Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: promptText }] } }),
      // Повторная отправка того же текста позже окна дедупликации — легитимна.
      JSON.stringify({ timestamp: '2026-12-01T14:05:30.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: promptText }] } }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const appSessionId = sessionsDb.createSession(providerSessionId, 'codex', workspacePath, 'test', undefined, undefined, transcriptPath);
      const history = await new CodexSessionsProvider().fetchHistory(appSessionId);
      const userTexts = history.messages.filter((m) => m.role === 'user').map((m) => m.content);

      assert.deepEqual(userTexts, [promptText, promptText]);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history restores accepted prompts missing from the transcript (chat_messages backstop)', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-history-backstop-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-backstop-1';
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '12', '04');
    await mkdir(sessionsDir, { recursive: true });
    const transcriptPath = path.join(sessionsDir, `rollout-${providerSessionId}.jsonl`);
    // Транскрипт «старый»: только один промпт, второй потерян (ран умер до
    // записи, как у Дениса при обрыве кредитов).
    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath, cli_version: '0.146.0' } }),
      JSON.stringify({ timestamp: '2026-12-04T12:00:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'Первый вопрос' } }),
      JSON.stringify({ timestamp: '2026-12-04T12:00:10.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Ответ' }] } }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      const appSessionId = sessionsDb.createSession(providerSessionId, 'codex', workspacePath, 'test', undefined, undefined, transcriptPath);

      // Платформа приняла ОБА сообщения: первое в транскрипте есть (дубля не
      // будет), второго нет — его строка придёт из chat_messages.
      chatMessagesDb.recordUserMessage({
        clientMessageId: 'cm_1', sessionId: appSessionId, provider: 'codex', content: 'Первый вопрос',
      });
      chatMessagesDb.recordUserMessage({
        clientMessageId: 'cm_2', sessionId: appSessionId, provider: 'codex', content: 'Второй, потерянный вопрос',
      });
      // Повтор того же clientMessageId — идемпотентность записи.
      chatMessagesDb.recordUserMessage({
        clientMessageId: 'cm_2', sessionId: appSessionId, provider: 'codex', content: 'Второй, потерянный вопрос',
      });

      const history = await new CodexSessionsProvider().fetchHistory(appSessionId);
      const userTexts = history.messages.filter((m) => m.role === 'user').map((m) => m.content);

      assert.deepEqual(userTexts, ['Первый вопрос', 'Второй, потерянный вопрос']);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('a Codex rollout image triple is projected as one accepted user message', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-image-turn-'));
  try {
    await withIsolatedDatabase(async () => {
      const transcriptPath = path.join(tempRoot, 'rollout-image-turn.jsonl');
      const sessionId = sessionsDb.createSession('native-image', 'codex', tempRoot, 'test', undefined, undefined, transcriptPath);
      chatRunsDb.begin({ runId: 'image-run', sessionId, provider: 'codex', pending: null });
      const text = 'Сравни данные. Пример <image> относится к статье.';
      chatMessagesDb.recordUserMessage({
        clientMessageId: 'image-user-message', sessionId, runId: 'image-run', provider: 'codex', content: text,
      });
      const image = 'data:image/png;base64,aW1hZ2U=';
      const timestamp = new Date().toISOString();
      await writeFile(transcriptPath, [
        { timestamp, type: 'event_msg', payload: { type: 'task_started', turn_id: 'image-turn' } },
        { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [
          { type: 'input_text', text: '<image name=[Image #1] path=/fixture/upload.png>' },
          { type: 'input_image', image_url: image },
          { type: 'input_text', text: '</image>' },
          { type: 'input_text', text: text.trim() + '\n' },
        ] } },
        { timestamp, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [
          { type: 'output_text', text: 'Описание.' },
        ] } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
      chatRunsDb.finish('image-run', { status: 'completed' });

      const provider = new CodexSessionsProvider();
      const first = (await provider.fetchHistory(sessionId)).messages;
      const second = (await provider.fetchHistory(sessionId)).messages;
      const visible = first.filter((message) => message.role === 'user');
      assert.equal(visible.length, 1);
      assert.equal(visible[0].id, 'codex-turn-image-turn');
      assert.equal(visible[0].clientMessageId, 'image-user-message');
      assert.equal(visible[0].content, text);
      assert.deepEqual(visible[0].images, [{ data: image }]);
      assert.deepEqual(first.map((message) => message.id), second.map((message) => message.id));
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history keeps stable pages across concurrent requests and invalidates on append', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-history-page-'));
  try {
    await withIsolatedDatabase(async () => {
      const transcriptPath = path.join(tempRoot, 'rollout-page.jsonl');
      const sessionId = sessionsDb.createSession('native-page', 'codex', tempRoot, 'test', undefined, undefined, transcriptPath);
      const entry = (index: number) => JSON.stringify({
        timestamp: new Date(Date.UTC(2026, 11, 7) + index * 1000).toISOString(),
        type: 'response_item',
        payload: { role: 'assistant', type: 'message', content: [{ type: 'output_text', text: `Answer ${index}` }] },
      });
      await writeFile(transcriptPath, Array.from({ length: 2000 }, (_, index) => entry(index)).join('\n') + '\n');
      const provider = new CodexSessionsProvider();
      const started = performance.now();
      const pages = await Promise.all(Array.from({ length: 20 }, () => provider.fetchHistory(sessionId, { limit: 20 })));
      t.diagnostic(`20 concurrent pages from 2000 entries: ${Math.round(performance.now() - started)} ms on the test host`);
      assert.equal(pages[0].total, 2000);
      assert.equal(pages[0].messages.length, 20);
      assert.ok(pages.every((page) => page.messages.every((message, index) => message.id === pages[0].messages[index].id)));
      await writeFile(transcriptPath, entry(2000) + '\n', { flag: 'a' });
      const newTail = await provider.fetchHistory(sessionId, { limit: 20 });
      assert.equal(newTail.total, 2001);
      assert.equal(newTail.messages.at(-1)?.content, 'Answer 2000');
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
