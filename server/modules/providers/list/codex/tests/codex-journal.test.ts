import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { followCodexWorkerEvents } from '../codex-worker.provider.js';

async function journal(t: TestContext, text: string | Buffer, pid = 2147483647) {
  const dir = await mkdtemp(path.join(tmpdir(), 'worker-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const eventPath = path.join(dir, 'events.jsonl');
  await writeFile(eventPath, text);
  const events = followCodexWorkerEvents({ pid, eventPath, startedAt: Date.now() });
  return { events, eventPath };
}

const broken = '{"type":"item.completed","item":{"type":"command_execution"';

test('truncated final record yields one readable failure without a JSON exception', async (t) => {
  const { events } = await journal(t, broken);
  const result = await events.next();
  assert.equal(result.value.type, 'worker.error');
  assert.doesNotMatch(result.value.message, /JSON/);
  assert.equal((await events.next()).done, true);
});

test('continues reading and reports a gap once, even if the worker exits cleanly', async (t) => {
  const { events } = await journal(t, broken + '\n{"type":"turn.started"}\n{"type":"worker.completed"}\n');
  const types = [];
  for await (const event of events) types.push(event.type);
  assert.deepEqual(types, ['turn.started', 'worker.error', 'worker.completed']);
});

test('accepts a valid final record without newline and a split UTF-8 character', async (t) => {
  const last = '{"type":"worker.error","message":"Я"}';
  const { events } = await journal(t, last);
  assert.equal((await events.next()).value.message, 'Я');
  await events.return(undefined);
  const data = Buffer.from(last + '\n');
  const split = data.indexOf('Я') + 1;
  const live = await journal(t, Buffer.concat([Buffer.from('{"type":"turn.started"}\n'), data.subarray(0, split)]), process.pid);
  await live.events.next();
  await appendFile(live.eventPath, data.subarray(split));
  assert.equal((await live.events.next()).value.message, 'Я');
  await live.events.return(undefined);
});
