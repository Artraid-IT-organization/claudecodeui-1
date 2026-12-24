import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { controlCodexAppServerTurn, runCodexAppServerTurn } from '../codex-app-server-turn.js';

const fixture = `
  const rl = require('node:readline').createInterface({input: process.stdin});
  const send = (m) => console.log(JSON.stringify(m));
  const reply = (id, result) => send({ id, result });
  const note = (method, params) => send({ method, params });
  let acceptedSteer = false;
  let acceptedApproval = false;
  let answeredQuestion = false;
  rl.on('line', (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === 'initialize') reply(id, {});
    if (method === 'thread/start') reply(id, { thread: { id: 'fixture-thread' } });
    if (method === 'turn/start') {
      if (params.clientUserMessageId !== 'prompt-1') process.exit(2);
      if (params.effort !== 'persistent' || params.serviceTierForTurn !== 'priority') process.exit(4);
      reply(id, { turn: { id: 'native-turn', status: 'inProgress' } });
      note('turn/started', { threadId: 'fixture-thread', turn: { id: 'native-turn' } });
      note('turn/plan/updated', { threadId: 'fixture-thread', turnId: 'old-turn', plan: [{ step: 'Ignore' }] });
      note('turn/plan/updated', { threadId: 'fixture-thread', turnId: 'native-turn', plan: [{ step: 'Check', status: 'inProgress' }] });
      note('item/completed', { threadId: 'fixture-thread', item: {
        id: 'poll', type: 'agentMessage', text: '', questions: [{ title: 'Pick', options: ['A', 'B'] }]
      } });
      send({ id: 'approve', method: 'item/commandExecution/requestApproval', params: {
        threadId: 'fixture-thread', command: 'pwd', cwd: '/fixture'
      }});
      send({ id: 'question', method: 'item/tool/requestUserInput', params: {
        threadId: 'fixture-thread', questions: [{ id: 'choice', question: 'Which output?', options: [{ label: 'Short' }] }]
      }});
    }
    if (method === 'turn/steer') {
      if (params.expectedTurnId !== 'native-turn' || params.clientUserMessageId !== 'prompt-2') process.exit(3);
      acceptedSteer = params.input[0].text === 'One extra instruction';
      reply(id, { turnId: 'native-turn' });
    }
    if (id === 'approve') acceptedApproval = result.decision === 'accept';
    if (id === 'question') answeredQuestion = result.answers.choice?.answers[0] === 'Short';
    if (acceptedSteer && acceptedApproval && answeredQuestion) {
      note('item/completed', { threadId: 'fixture-thread', item: { id: 'answer', type: 'agentMessage', text: 'Done' } });
      note('turn/completed', { threadId: 'fixture-thread', turn: { id: 'native-turn', status: 'completed' } });
    }
  });
`;

test('Codex App Server correlates steer, approvals and questions with the native turn', { timeout: 15_000 }, async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'ccui-codex-workspace-'));
  const controlDirectory = await mkdtemp(path.join(os.tmpdir(), 'ccui-codex-control-'));
  const controlPath = path.join(controlDirectory, 'turn.sock');
  const abort = new AbortController();
  const events: string[] = [];
  const items: unknown[] = [];
  let testError: unknown;
  const background: Array<Promise<unknown>> = [];
  const control = (command: Parameters<typeof controlCodexAppServerTurn>[1]) => {
    background.push(controlCodexAppServerTurn(controlPath, command).then(
      (accepted) => assert.equal(accepted, true),
    ).catch((error) => {
      testError = error;
      abort.abort();
    }));
  };
  try {
    await runCodexAppServerTurn({
      appSessionId: 'app-session',
      clientMessageId: 'prompt-1',
      providerSessionId: null,
      workingDirectory: workspace,
      turnInput: 'Initial prompt',
      model: 'gpt-6.3-astra',
      effort: 'persistent',
      serviceTier: 'priority',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      allowEscalatingApprovals: true,
      eventPath: path.join(workspace, 'events.jsonl'),
      controlPath,
    }, { PATH: process.env.PATH }, abort.signal, async (event) => {
      events.push(event.type);
      if (event.type === 'item.completed') items.push(event.item);
      if (event.type === 'turn.started') {
        assert.equal(event.turnId, 'native-turn');
        control({ action: 'steer', clientMessageId: 'prompt-2', input: 'One extra instruction' });
      }
      if (event.type === 'worker.permission_requested') {
        assert.equal(typeof event.requestId, 'string');
        control({
          action: 'decision',
          requestId: String(event.requestId),
          allow: true,
          updatedInput: event.toolName === 'AskUserQuestion' ? { answers: { 'Which output?': 'Short' } } : undefined,
        });
      }
    }, { executable: process.execPath, args: ['-e', fixture] });
    await Promise.all(background);
    if (testError) throw testError;
    assert.equal(events.filter((name) => name === 'turn.started').length, 1);
    assert.equal(events.filter((name) => name === 'worker.permission_requested').length, 2);
    assert.equal(items.length, 3);
    assert.deepEqual(items[0], { type: 'todo_list', items: [{ step: 'Check', status: 'inProgress' }] });
    assert.deepEqual((items[1] as { questions: unknown }).questions, [{ title: 'Pick', options: ['A', 'B'] }]);
    assert.ok(events.includes('turn.completed'));
  } finally {
    abort.abort();
    await rm(workspace, { recursive: true, force: true });
    await rm(controlDirectory, { recursive: true, force: true });
  }
});
