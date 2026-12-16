import type { NormalizedMessage } from './useSessionStore';

const KEY = 'cc2-chat-preview-v1';
const MAX_LENGTH = 64 * 1024;
const MAX_AGE = 10 * 60_000;
const MAX_ROWS = 60;

// Только для первого кадра. Не участвует в пагинации, склейке или повторной
// отправке. Не сохраняем вложения, вывод инструментов, рассуждения и поток.
function textRows(rows: NormalizedMessage[], sessionId: string): NormalizedMessage[] {
  const result: NormalizedMessage[] = [];
  let remaining = MAX_LENGTH;
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - MAX_ROWS); --i) {
    const row = rows[i];
    if (!row || row.kind !== 'text' || row.isCommentary || row.isLocalCommand || row.isLocalCommandStdout
      || (row.role !== 'assistant' && row.role !== 'user') || (row.sessionId && row.sessionId !== sessionId)
      || typeof row.id !== 'string' || typeof row.timestamp !== 'string' || typeof row.provider !== 'string'
      || typeof row.content !== 'string' || !row.content) continue;
    if (row.content.length > remaining) break;
    const { id, timestamp, provider, role, content } = row;
    const message = { id, sessionId, timestamp, provider, kind: 'text' as const, role, content };
    remaining -= JSON.stringify(message).length + 1;
    if (remaining < 0) break;
    result.push(message);
  }
  return result.reverse();
}

export function clearChatPreview() {
  try { sessionStorage.removeItem(KEY); } catch { /* Хранилище недоступно. */ }
}

export function saveChatPreview(account: string, sessionId: string, rows: NormalizedMessage[]) {
  const messages = textRows(rows, sessionId);
  if (!messages.length) return clearChatPreview();
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ account, sessionId, time: Date.now(), messages }));
  } catch { clearChatPreview(); }
}

export function readChatPreview(account: string, sessionId: string): NormalizedMessage[] {
  try {
    const value = sessionStorage.getItem(KEY);
    if (!value) return [];
    const data = JSON.parse(value);
    const age = Date.now() - data.time;
    if (data.account !== account || !(age >= 0 && age < MAX_AGE)) {
      clearChatPreview();
      return [];
    }
    if (data.sessionId === sessionId && Array.isArray(data.messages)) return textRows(data.messages, sessionId);
  } catch { clearChatPreview(); }
  return [];
}
