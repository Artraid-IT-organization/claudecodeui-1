import assert from 'node:assert/strict';
import test from 'node:test';
import { readProjectList } from './readProjectList';

test('project refresh rejects HTTP failures and error envelopes before the React updater', async () => {
  for (const status of [401, 403, 503]) {
    await assert.rejects(readProjectList(Response.json({ error: 'unavailable' }, { status })), /HTTP/);
  }
  for (const value of [{ error: 'expired' }, null, [null], [{}], [{ projectId: 'p', sessions: {} }]]) {
    await assert.rejects(readProjectList(Response.json(value)), /Invalid project list/);
  }
  await assert.rejects(readProjectList(new Response('<html>')), SyntaxError);
  const list = [{ projectId: 'p', sessions: [{ id: 'one' }] }];
  assert.deepEqual(await readProjectList(Response.json(list)), list);
  assert.deepEqual(await readProjectList(Response.json([])), []);
});
