import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatMessage } from '../types/types';
import { currentRunTools, readPlan } from './runTools';

const note = (content: string): ChatMessage => ({ type: 'assistant', content, isCommentary: true, isThinking: true, timestamp: 1 });
const tool = (toolName: string, toolInput?: unknown): ChatMessage => ({
  type: 'assistant', isToolUse: true, toolName, toolInput, toolId: 'call1', timestamp: 2,
});
const marker = tool('request_user_input_async');

test('polls accept both App Server and transcript arguments, including free text', () => {
  const questions = [{ title: 'Format?', options: ['Short', 'Full'] }, { title: 'When?', options: [] }];
  for (const data of [{ questions }, JSON.stringify({ questions }), { arguments: JSON.stringify({ questions }) }]) {
    assert.deepEqual(currentRunTools([{ ...marker, toolInput: data }]).poll, { key: 'call1', questions });
  }
});

test('a plain list only becomes a poll next to its async tool in this turn', () => {
  const list = note('Choose one?\n- Short\n- Full');
  assert.equal(currentRunTools([list]).poll, null);
  assert.equal(currentRunTools([marker, tool('Bash'), list]).poll, null);
  assert.equal(currentRunTools([{ ...marker, parentToolUseId: 'x' }, list]).poll, null);
  assert.equal(currentRunTools([marker, list, { type: 'user', timestamp: 3, content: 'Full' }]).poll, null);
  assert.deepEqual(currentRunTools([marker, list]).poll?.questions, [{ title: 'Choose one?', options: ['Short', 'Full'] }]);
});

test('use the latest plan, preserving native statuses and only explicit public checks', () => {
  const plan = tool('TodoList', { items: [{ step: 'First', status: 'completed' }, { step: 'Second', status: 'inProgress' }] });
  assert.deepEqual(currentRunTools([tool('update_plan', { plan: [{ step: 'Old' }] }), plan]).plan,
    [{ text: 'First', state: 'done' }, { text: 'Second', state: 'current' }]);
  assert.deepEqual(readPlan({ todos: [{ content: 'Test', status: 'in_progress' }] }), [{ text: 'Test', state: 'current' }]);
  assert.deepEqual(currentRunTools([note('- [x] A\n- [ ] B')]).plan, [{ text: 'A', state: 'done' }, { text: 'B', state: 'waiting' }]);
  assert.deepEqual(currentRunTools([{ ...note('- [x] A'), isCommentary: false }]).plan, []);
  assert.deepEqual(currentRunTools([plan, { type: 'user', timestamp: 3, content: 'Next' }]).plan, []);
});
