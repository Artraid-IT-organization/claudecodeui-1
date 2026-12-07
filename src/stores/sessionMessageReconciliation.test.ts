import assert from 'node:assert/strict';
import test from 'node:test';

import type { NormalizedMessage } from './useSessionStore';
import { appendRealtimeWithQueuedEcho, removeOptimisticUserEchoes } from './sessionMessageReconciliation';

const createUserMessage = (
  id: string,
  timestamp: string,
  overrides: Partial<NormalizedMessage> = {},
): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp,
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content: '',
  ...overrides,
});

test('replaces an optimistic image-only turn with its persisted Claude copy', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png', name: 'image.png' }],
  });
  const persisted = createUserMessage('claude_image', '2026-07-28T20:30:26.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('does not collapse an attachment-only turn into a server row without attachments', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png' }],
  });
  const persisted = createUserMessage('claude_empty', '2026-07-28T20:30:22.000Z');

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), [local]);
});

test('matches optimistic attachment turns to persisted turns one-to-one', () => {
  const firstLocal = createUserMessage('local_first', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/first.png' }],
  });
  const secondLocal = createUserMessage('local_second', '2026-07-28T20:30:25.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/second.png' }],
  });
  const firstPersisted = createUserMessage('claude_first', '2026-07-28T20:30:22.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  const remainingRealtime = removeOptimisticUserEchoes(
    [firstPersisted],
    [firstLocal, secondLocal],
  );

  assert.deepEqual(remainingRealtime.map((message) => message.id), ['local_second']);
});

test('keeps the existing optimistic text reconciliation behavior', () => {
  const local = createUserMessage('local_text', '2026-07-28T20:30:21.000Z', {
    content: 'hello',
  });
  const persisted = createUserMessage('claude_text', '2026-07-28T20:30:26.000Z', {
    content: 'hello',
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

// Снимок Егора 21.09.26: «2» в 16:53:39 (пузырь вкладки) и «2» в 16:53:54
// (сервер отправил из очереди, ход ещё дописывался).
test('queued server echo replaces the tab bubble instead of adding a second one', () => {
  const local = createUserMessage('local_2', '2026-09-21T13:53:39.000Z', { content: '2' });
  const reply = { ...createUserMessage('a1', '2026-09-21T13:53:40.000Z'), role: 'assistant' as const, content: 'ok' };
  const queued = createUserMessage('queued_q1', '2026-09-21T13:53:54.300Z', { content: '2' });

  assert.deepEqual(appendRealtimeWithQueuedEcho([local, reply], queued), [queued, reply]);
});

test('queued echo without a tab bubble is simply appended', () => {
  const queued = createUserMessage('queued_q1', '2026-09-21T13:53:54.300Z', { content: '2' });
  const other = createUserMessage('local_x', '2026-09-21T13:53:39.000Z', { content: '1' });

  assert.deepEqual(appendRealtimeWithQueuedEcho([other], queued), [other, queued]);
});

// Снимок Егора 27.09.26: «дизан отличаеться» с картинкой дважды, обе в 17:15:38 —
// одна и та же строка из очереди доставлена вкладке второй раз.
test('the same live row delivered twice stays one row', () => {
  const image = { path: '/home/claude/.cloudcli/assets/shot.png', name: 'shot.png' };
  const queued = createUserMessage('queued_74d5', '2026-09-27T14:15:38.100Z', {
    content: 'дизан отличаеться',
    images: [image],
  });
  const reply = { ...createUserMessage('a1', '2026-09-27T14:15:40.000Z'), role: 'assistant' as const, content: 'ok' };
  const persisted = createUserMessage('claude_d', '2026-09-27T14:17:14.496Z', {
    content: 'дизан отличаеться',
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  const realtime = [queued, reply, queued].reduce(appendRealtimeWithQueuedEcho, [] as NormalizedMessage[]);
  assert.deepEqual(realtime.map((message) => message.id), ['queued_74d5', 'a1']);
  assert.deepEqual(removeOptimisticUserEchoes([persisted], realtime).map((message) => message.id), ['a1']);
});

// Снимок Егора 14.10.26: вопрос «Срочно проанализируй чаты…» дважды — одна и та
// же pending-запись нового чата нарисовала два пузыря (общая метка времени).
test('a tab bubble of the same send rendered twice stays one row', () => {
  const first = createUserMessage('local_1', '2026-10-14T18:53:45.000Z', {
    content: 'Срочно проанализируй чаты',
    images: [{ path: '/home/claude/.cloudcli/assets/shot.png' }],
  });
  const twin = createUserMessage('local_2', '2026-10-14T18:53:45.000Z', {
    content: 'Срочно проанализируй чаты',
    images: [{ path: '/home/claude/.cloudcli/assets/shot.png' }],
  });

  assert.deepEqual(appendRealtimeWithQueuedEcho([first], twin), [first]);
});

// Настоящий повторный «Отправить» — другое мгновение, вторая строка законна.
test('a real second send of the same text is a separate row', () => {
  const first = createUserMessage('local_1', '2026-10-14T18:53:45.000Z', { content: 'Жду' });
  const resend = createUserMessage('local_2', '2026-10-14T18:54:10.000Z', { content: 'Жду' });

  assert.deepEqual(appendRealtimeWithQueuedEcho([first], resend), [first, resend]);
});

test('queued echo is dropped once the transcript row lands, even after a long wait', () => {
  const local = createUserMessage('local_2', '2026-09-21T13:40:00.000Z', { content: '2' });
  const queued = createUserMessage('queued_q1', '2026-09-21T13:53:54.300Z', { content: '2' });
  const persisted = createUserMessage('claude_2', '2026-09-21T13:53:54.352Z', { content: '2' });

  const realtime = appendRealtimeWithQueuedEcho([local], queued);
  assert.deepEqual(removeOptimisticUserEchoes([persisted], realtime), []);
});

test('two identical sends keep two rows until both are persisted', () => {
  const first = createUserMessage('local_a', '2026-09-21T13:53:39.000Z', { content: '2' });
  const second = createUserMessage('local_b', '2026-09-21T13:53:45.000Z', { content: '2' });
  const queued = createUserMessage('queued_q1', '2026-09-21T13:53:54.300Z', { content: '2' });

  const realtime = appendRealtimeWithQueuedEcho([first, second], queued);
  assert.equal(realtime.length, 2);
});

test('queued echo replaces the tab bubble by clientMessageId even with a different timestamp', () => {
  // Доставка из очереди заняла секунды: пузырь несёт время нажатия, эхо —
  // время отправки сервером, совпадения по метке нет. Один номер отправки
  // всё равно сводит их в одну строку (снимок Егора 15.10.26).
  const local = createUserMessage('local_1', '2026-10-15T17:54:33.000Z', {
    content: 'Ты проверил прогонами новое обновление?',
    clientMessageId: 'c591ea2b',
  });
  const queued = createUserMessage('queued_c591ea2b', '2026-10-15T17:54:41.000Z', {
    content: 'Ты проверил прогонами новое обновление?',
  });

  const realtime = appendRealtimeWithQueuedEcho([local], queued);
  assert.deepEqual(realtime.map((message) => message.id), ['queued_c591ea2b']);
});

test('a tab bubble drawn after the queued echo does not add a second row', () => {
  // Эхо успело раньше переливки пузыря из pendingFeedMessages: локальная
  // строка приходит второй и должна лечь на то же место по номеру отправки.
  const queued = createUserMessage('queued_c591ea2b', '2026-10-15T17:54:41.000Z', {
    content: 'Ты проверил прогонами новое обновление?',
  });
  const local = createUserMessage('local_1', '2026-10-15T17:54:33.000Z', {
    content: 'Ты проверил прогонами новое обновление?',
    clientMessageId: 'c591ea2b',
  });

  const realtime = appendRealtimeWithQueuedEcho([queued], local);
  assert.deepEqual(realtime.map((message) => message.id), ['queued_c591ea2b']);
});

test('a redrawn pending-send bubble with the same clientMessageId stays one row', () => {
  // Запись очереди «нового чата» пережила перезагрузку и поднимается заново:
  // второй пузырь той же записи не встаёт рядом, метки могут различаться.
  const first = createUserMessage('local_1', '2026-10-15T17:54:33.000Z', {
    content: 'Жду',
    clientMessageId: 'rec-1',
  });
  const redraw = createUserMessage('local_2', '2026-10-15T17:54:33.000Z', {
    content: 'Жду',
    clientMessageId: 'rec-1',
  });

  const realtime = appendRealtimeWithQueuedEcho([first], redraw);
  assert.deepEqual(realtime.map((message) => message.id), ['local_1']);
});

test('steer echo persisted with a shifted-later queued_command time is removed', () => {
  // «Сейчас» посреди хода: вставке queued_command провайдер ставит время
  // записи перед ней — момент, когда Claude прочёл сообщение, а не нажатие.
  // Долгий вызов инструмента между ними сдвигает серверную строку вперёд за
  // пять минут — пузырь оставался навсегда второй копией.
  const local = createUserMessage('local_steer', '2026-10-20T12:00:00.000Z', {
    content: 'и ускорься пожалуйста',
  });
  const persisted = createUserMessage('claude_qc', '2026-10-20T12:09:00.000Z', {
    content: 'и ускорься пожалуйста',
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('a server row earlier than the press time still does not merge', () => {
  // Назад окно остаётся узким: серверная строка старше нажатия — это ЧУЖОЙ
  // ход с тем же текстом, снимать пузырь по ней нельзя.
  const local = createUserMessage('local_late', '2026-10-20T12:20:00.000Z', {
    content: 'да',
  });
  const persisted = createUserMessage('claude_early', '2026-10-20T12:00:00.000Z', {
    content: 'да',
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), [local]);
});

test('matches accepted user messages by client identity before comparing text or files', () => {
  const local = createUserMessage('local_rgb', '2026-07-28T20:30:21.000Z', {
    provider: 'codex', clientMessageId: 'prompt-a', content: 'same', images: [{ path: 'first.png' }],
  });
  const anotherSend = createUserMessage('codex-turn-b', '2026-07-28T20:30:22.000Z', {
    provider: 'codex', clientMessageId: 'prompt-b', content: 'same', images: [{ path: 'other.png' }],
  });
  const persisted = createUserMessage('codex-turn-a', '2026-07-28T21:30:00.000Z', {
    provider: 'codex', clientMessageId: 'prompt-a', content: 'normalized text',
  });

  assert.deepEqual(removeOptimisticUserEchoes([anotherSend], [local]), [local]);
  assert.deepEqual(removeOptimisticUserEchoes([anotherSend, persisted], [local]), []);
});
