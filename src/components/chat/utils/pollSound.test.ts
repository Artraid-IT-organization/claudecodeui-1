import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedMessage } from '../../../stores/useSessionStore';
import { claimPollSound } from './pollSound';

const marker: NormalizedMessage = {
  provider: 'codex', kind: 'tool_use', toolName: 'functions.request_user_input_async',
  toolId: 'item_1', id: 'first', timestamp: '2026-12-25', sessionId: 'chat1',
};
const poll = { ...marker, toolInput: { questions: [{ title: 'Which?', options: ['A', 'B'] }, { title: 'When?' }] } };
const note: NormalizedMessage = {
  ...marker, kind: 'thinking', isCommentary: true, content: 'Choose one\n- Short\n- Full',
};

test('one sound per live poll, even for several questions and updated frames', () => {
  assert.equal(claimPollSound(poll, [], 1), true);
  assert.equal(claimPollSound({ ...poll, id: 'updated' }, [poll], 1), false);
  assert.equal(claimPollSound(note, [poll], 1), false);
  assert.equal(claimPollSound({ ...poll, toolId: 'item_2' }, [poll], 1), true);
  assert.equal(claimPollSound(poll, [], 2), true);
  assert.equal(claimPollSound({ ...poll, sessionId: 'chat2' }, [], 1), true);
});

test('legacy polls wait for options, and unrelated notes, approvals and child tools stay silent', () => {
  assert.equal(claimPollSound(marker, [], 3), false);
  assert.equal(claimPollSound(note, [], 3), false);
  assert.equal(claimPollSound(note, [marker, { ...marker, toolName: 'Read' }], 3), false);
  assert.equal(claimPollSound(note, [marker, { ...marker, kind: 'text', role: 'user' }], 3), false);
  assert.equal(claimPollSound({ ...poll, parentToolUseId: 'child' }, [], 3), false);
  assert.equal(claimPollSound({ ...poll, kind: 'permission_request' }, [], 3), false);
  assert.equal(claimPollSound({ ...poll, provider: 'claude' }, [], 3), false);
  assert.equal(claimPollSound(note, [marker, { ...marker, kind: 'tool_result' }], 3), true);
  assert.equal(claimPollSound(note, [marker], 3), false);
});
