/**
 * Ловец дублей ленты: снимок Егора 30.11.26 — «в новом чате мои сообщения
 * одинаковые 2 шт друг за другом, потом дубль пропадает». Сверки эхо живут в
 * sessionMessageReconciliation, но транзиентная гонка в бою не воспроизводится
 * на стенде — поэтому сам факт дубля с сигнатурами обеих строк уходит на
 * сервер (/api/diagnostics/client-event), и правка делается по фактам, а не
 * по догадке.
 *
 * Срабатывание: в склеенной ленте две пользовательские текстовые строки с
 * одинаковым содержимым стоят близко (окно 20 строк, метки в пределах 15 мин)
 * и хотя бы одна — живая (local_/queued_/send_). Настоящий повтор отправки
 * тем же текстом отличается клиентским номером: у двух разных отправок
 * clientMessageId разные — такую пару не считаем.
 */
import type { NormalizedMessage } from './useSessionStore';

const WINDOW_ROWS = 20;
const WINDOW_MS = 15 * 60 * 1000;

const reportedPairs = new Set<string>();

function signature(message: NormalizedMessage) {
  return {
    id: message.id,
    timestamp: message.timestamp,
    kind: message.kind,
    role: message.role,
    clientMessageId: message.clientMessageId ?? null,
  };
}

export function detectFeedDupe(sessionId: string, provider: string, merged: NormalizedMessage[]): void {
  for (let index = 0; index < merged.length; index++) {
    const row = merged[index];
    if (row.kind !== 'text' || row.role !== 'user') continue;
    const content = (row.content ?? '').trim();
    if (!content) continue;
    for (let other = index + 1; other < Math.min(merged.length, index + WINDOW_ROWS); other++) {
      const peer = merged[other];
      if (peer.kind !== 'text' || peer.role !== 'user') continue;
      if ((peer.content ?? '').trim() !== content) continue;
      const rowTime = Date.parse(row.timestamp);
      const peerTime = Date.parse(peer.timestamp);
      if (!Number.isFinite(rowTime) || !Number.isFinite(peerTime)) continue;
      if (Math.abs(rowTime - peerTime) > WINDOW_MS) continue;
      const rowClient = row.clientMessageId ?? null;
      const peerClient = peer.clientMessageId ?? null;
      if (rowClient && peerClient && rowClient !== peerClient) continue;
      const isLive = (id: string) => id.startsWith('local_') || id.startsWith('queued_') || id.startsWith('send_');
      if (!isLive(row.id) && !isLive(peer.id)) continue;

      const pairKey = `${sessionId}:${row.id}:${peer.id}`;
      if (reportedPairs.has(pairKey)) continue;
      reportedPairs.add(pairKey);
      if (reportedPairs.size > 200) reportedPairs.clear();

      try {
        fetch('/api/diagnostics/client-event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: JSON.stringify({
            event: 'feed-dupe-user-message',
            sessionId,
            provider,
            contentPreview: content.slice(0, 120),
            contentLength: content.length,
            first: signature(row),
            second: signature(peer),
            rowDistance: other - index,
            timeDeltaMs: Math.abs(rowTime - peerTime),
            at: new Date().toISOString(),
          }),
        }).catch(() => {});
      } catch {
        // диагностика не должна ломать ленту
      }
      return;
    }
  }
}
