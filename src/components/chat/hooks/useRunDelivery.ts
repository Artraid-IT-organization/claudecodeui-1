import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../types/types';
import { useWebSocket } from '../../../contexts/WebSocketContext';

type Receipt = { id: string; session: string; poll?: string; pending: boolean; text: string; failed?: boolean };

/** Track only this tab's explicit sends. WebSocketContext handles retries independently. */
export function useRunDelivery(sessionId: string | null, addMessage: (message: ChatMessage) => void) {
  const { subscribe } = useWebSocket();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [answered, setAnswered] = useState(() => new Map<string, string>());
  const inFlight = useRef(new Map<string, Receipt & { answer?: string }>());
  const watch = useCallback((session: string, id: string, poll?: string, answer?: string) => {
    if (poll && [...inFlight.current.values()].some((entry) => entry.session === session && entry.poll === poll)) return false;
    const receipt = { session, id, poll, pending: true, text: 'Ждём подтверждения…' };
    inFlight.current.set(id, { ...receipt, answer });
    setReceipt(receipt);
    return true;
  }, []);

  useEffect(() => subscribe((event) => {
    if (!['chat_send_ack', 'chat_send_failed', 'protocol_error', 'chat_queue', 'chat_subscribed'].includes(event.kind ?? '')) return;
    const queued = Array.isArray(event.queue) ? event.queue : [];
    for (const [id, request] of inFlight.current) {
      if (event.sessionId !== request.session) continue;
      const inQueue = queued.some((item) => item?.id === id);
      if (event.clientMessageId !== id && !inQueue) continue;
      const failed = event.kind === 'chat_send_failed' || event.kind === 'protocol_error';
      const text = failed ? 'Отправка не подтверждена. Проверьте подключение.'
        : event.unconfirmed ? 'Нет подтверждения от агента. Проверьте очередь.'
        : inQueue || event.queued ? 'Сообщение в очереди'
        : event.steered ? 'Уточнение принято в текущую задачу'
        : 'Сообщение принято';
      inFlight.current.delete(id);
      if (event.steered && request.answer && sessionId === request.session) {
        addMessage({ type: 'user', content: request.answer, timestamp: new Date(), clientMessageId: id });
      }
      const key = request.poll;
      if (key && !failed) setAnswered((prev) => new Map(prev).set(request.session, key));
      setReceipt((prev) => prev?.id === id ? { ...prev, pending: false, failed, text } : prev);
    }
  }), [subscribe, sessionId, addMessage]);

  useEffect(() => {
    if (!receipt || receipt.pending || receipt.failed) return;
    const timer = setTimeout(() => setReceipt(null), 6500);
    return () => clearTimeout(timer);
  }, [receipt]);

  return {
    watch,
    delivery: receipt?.session === sessionId ? receipt : null,
    answeredPoll: sessionId ? answered.get(sessionId) : null,
  };
}
