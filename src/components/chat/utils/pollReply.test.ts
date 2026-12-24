import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage } from '../types/types';
import { formatPollReply, indexPollReplies, parsePollReply, pollReplyLabel } from './pollReply';

const question = 'Обновить расписание?';
const answer = 'Да, запусти и проверь';
const pairs = [{ question, answer }];
const user = (content: string): ChatMessage => ({ type: 'user', timestamp: 1, content });
const marker = (questions: unknown[]): ChatMessage => ({
  type: 'assistant', timestamp: 1, isToolUse: true, toolName: 'request_user_input_async',
  toolInput: JSON.stringify({ questions }),
});
const poll = marker([{ title: question, options: [answer, 'Нет'] }]);
const old = user(question + '\n' + answer);

test('reply stays unambiguous without the earlier tool, including in the request bar', () => {
  const body = formatPollReply(pairs);
  assert.equal(body, 'Ответ на опрос\n\n> Обновить расписание?\n\nМой ответ — Да, запусти и проверь');
  const row = user(body);
  assert.deepEqual(indexPollReplies([row]).get(row), pairs);
  assert.equal(pollReplyLabel(pairs), 'Ответ на опрос · Да, запусти и проверь');
});

test('round trip multiple replies, multiline questions, quotes and literal free text', () => {
  const many = [...pairs, { question: 'Дополнение\n\n> Что изменить?', answer: '**Проверить**\n\n> Сроки' }];
  assert.deepEqual(parsePollReply(formatPollReply(many).replace(/\n/g, '\r\n')), many);
});

test('plain questions, edited content, pasted examples and attachments stay intact', () => {
  for (const text of [old.content!, 'Ответ на опрос\n\n> Вопрос', 'Ответ на опрос\n\nТекст\n\nМой ответ — Да',
    formatPollReply(pairs) + '\n\nДобавь ещё пункт', formatPollReply(pairs) + '\nСделай ещё это']) {
    assert.equal(parsePollReply(text), null);
  }
  assert.equal(indexPollReplies([old, { ...old, content: formatPollReply(pairs), files: [{ name: 'test' }] }]).size, 0);
});

test('historical choices match only the latest actual poll and only once', () => {
  assert.deepEqual(indexPollReplies([poll, old, { ...old }]).get(old), pairs);
  assert.equal(indexPollReplies([poll, old, { ...old }]).size, 1);
  assert.equal(indexPollReplies([poll, user(question + '\nобычный запрос')]).size, 0);
  assert.equal(indexPollReplies([poll, marker([{ title: 'Другой вопрос?' }]), old]).size, 0);
  assert.equal(indexPollReplies([{ ...poll, parentToolUseId: 'sub' }, old]).size, 0);
  assert.equal(indexPollReplies([poll, user('другая задача'), old]).size, 0);
});

test('older SDK notes and several historical questions are recognized without rewriting the text', () => {
  const note = { type: 'assistant', timestamp: 1, isCommentary: true, content: question + '\n- ' + answer + '\n- Нет' };
  assert.deepEqual(indexPollReplies([marker([]), note, old]).get(old), pairs);
  const multi = marker([{ title: question, options: [answer] }, { title: 'Когда?' }]);
  const response = user(old.content + '\n\nКогда?\nВ среду');
  assert.deepEqual(indexPollReplies([multi, response]).get(response), [...pairs, { question: 'Когда?', answer: 'В среду' }]);
  assert.equal(indexPollReplies([multi, old]).size, 0);
  assert.equal(old.content, question + '\n' + answer);
});
