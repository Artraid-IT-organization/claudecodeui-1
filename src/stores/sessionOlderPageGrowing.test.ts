import assert from 'node:assert/strict';
import test from 'node:test';

import type { NormalizedMessage } from './useSessionStore';
import { applyOlderServerPage } from './sessionMessagePagination';

/**
 * Регрессия 30.11.26 (Егор: «пару раз прогрузил, потом перестал»): в растущем
 * чате (живой агент дописывает в хвост) хвостовая пагинация обязана доходить
 * до начала истории. Раньше каждая порция объявлялась «сдвигом» (total вырос /
 * перекрытие) и выбрасывалась — после нескольких пустых раундов подгрузка
 * молча умирала.
 */

const row = (index: number): NormalizedMessage => ({
  id: `row-${index}`,
  sessionId: 's',
  // строго возрастающие метки, по минуте на сообщение
  timestamp: new Date(Date.UTC(2026, 10, 30, 10, 0) + index * 60_000).toISOString(),
  provider: 'claude',
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: `содержимое строки ${index}`,
});

/** Мини-сервер: хвостовая пагинация поверх массива строк, который растёт. */
function makeServer(initialRows: number) {
  const rows: NormalizedMessage[] = [];
  for (let i = 0; i < initialRows; i++) rows.push(row(i));
  return {
    rows,
    grow(count: number) {
      for (let i = 0; i < count; i++) rows.push(row(rows.length));
    },
    page(offset: number, limit: number) {
      const end = rows.length - offset;
      const start = Math.max(0, end - limit);
      return {
        messages: rows.slice(start, end),
        total: rows.length,
        hasMore: start > 0,
      };
    },
  };
}

/** Обход ранней истории тем же инвариантом, что fetchMore: offset из applyOlderServerPage. */
function walkHistory(server: ReturnType<typeof makeServer>, growthPerRound: number, limit = 50) {
  // «открытие чата»: первая страница
  const first = server.page(0, limit);
  let serverMessages = first.messages;
  let offset = first.messages.length;
  let tailDrift = 0;
  let hasMore = first.hasMore;
  let rounds = 0;

  while (hasMore && rounds < 100) {
    rounds++;
    server.grow(growthPerRound);
    const data = server.page(offset, limit);
    const application = applyOlderServerPage({
      cachedMessages: serverMessages,
      pageMessages: data.messages,
      previousTailDrift: tailDrift,
    });
    assert.equal(application.rejected, null, `раунд ${rounds}: порция не должна отклоняться`);
    serverMessages = application.messages;
    tailDrift = application.tailDrift;
    offset = application.offset;
    hasMore = data.hasMore;
  }

  return { serverMessages, rounds };
}

test('стабильный чат: обход доходит до начала истории без перекрытий', () => {
  const server = makeServer(320);
  const { serverMessages } = walkHistory(server, 0);
  assert.equal(serverMessages.length, 320);
  assert.equal(serverMessages[0].id, 'row-0');
  // без пропусков и дублей
  assert.deepEqual(serverMessages.map((m) => m.id), server.rows.map((m) => m.id));
});

test('растущий чат: обход доходит до начала, несмотря на рост в каждом раунде', () => {
  const server = makeServer(320);
  const { serverMessages } = walkHistory(server, 2);
  // все 320 исходных строк собраны, в порядке, без дублей
  const originalIds = new Set(Array.from({ length: 320 }, (_, i) => `row-${i}`));
  const walked = serverMessages.map((m) => m.id);
  assert.equal(new Set(walked).size, walked.length, 'дублей быть не должно');
  for (const id of originalIds) assert.ok(walked.includes(id), `потеряна строка ${id}`);
  assert.equal(serverMessages[0].id, 'row-0');
  // порядок неубывающий по индексу строки
  const indices = walked.map((id) => Number(id.slice(4)));
  for (let i = 1; i < indices.length; i++) assert.ok(indices[i] > indices[i - 1], 'порядок нарушен');
});

test('быстрый рост (5 строк за раунд): обход всё равно доходит до начала', () => {
  const server = makeServer(320);
  const { serverMessages, rounds } = walkHistory(server, 5);
  assert.ok(rounds < 100, 'обход не должен зависать');
  assert.equal(serverMessages[0].id, 'row-0');
  const walked = serverMessages.map((m) => m.id);
  assert.equal(new Set(walked).size, walked.length, 'дублей быть не должно');
});

test('перезапись истории (rewind) отклоняется: порция новее головы кэша', () => {
  const server = makeServer(320);
  const first = server.page(0, 50);
  // «перезапись»: вместо ранней порции сервер вернул строки новее головы кэша
  const cachedHeadIndex = server.rows.length - 50;
  const alien = [row(9999)]; // заведомо новее по метке времени
  const application = applyOlderServerPage({
    cachedMessages: first.messages,
    pageMessages: alien,
    previousTailDrift: 0,
  });
  assert.equal(application.rejected, 'history-reordered');
  assert.equal(application.messages.length, first.messages.length, 'кэш не должен измениться');
  assert.equal(cachedHeadIndex > 0, true);
});
