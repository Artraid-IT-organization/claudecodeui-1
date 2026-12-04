/**
 * chat_messages — собственная копия истории диалогов платформы.
 *
 * Зачем. До сих пор единственным источником истории был транскрипт
 * AI-провайдера (rollout JSONL у Codex, session файлы у Claude). Его формат —
 * внутреннее дело провайдера: SDK 0.172 перестал писать user_message, и
 * промпты людей молча исчезли из истории (инцидент Дениса 04.12.26).
 * Платформа обязана владеть копией того, что она приняла и показала.
 *
 * Что пишем:
 * - принятое сообщение человека — в момент chat.send (до ответа провайдера,
 *   поэтому оно не может пропасть, даже если ран умрёт до записи транскрипта);
 * - каждое событие рана — из chat-run-registry по мере выдачи клиентам.
 *
 * Идентичность (правило из аудита — сквозная, не эвристики по тексту):
 * - сообщение человека: `u:{clientMessageId}` — клиент переотправляет тот же
 *   id, INSERT OR IGNORE делает доставку идемпотентной;
 * - событие рана: `e:{runId}:{seq}` — seq монотонен внутри рана, повторная
 *   запись того же события бесплатна и безопасна.
 *
 * Исторические сессии, для которых записей нет, остаются как есть —
 * мы НЕ синтезируем задним числом то, чего не было принято через платформу.
 */
import { getConnection } from '@/modules/database/connection.js';
import type { NormalizedMessage } from '@/shared/types.js';

export type StoredChatMessage = {
  messageKey: string;
  sessionId: string;
  runId: string | null;
  provider: string | null;
  userId: string | null;
  kind: string;
  content: string | null;
  seq: number | null;
  timestamp: string | null;
  createdAt: string;
};

type ChatMessageRow = {
  message_key: string;
  session_id: string;
  run_id: string | null;
  provider: string | null;
  user_id: string | null;
  kind: string;
  content: string | null;
  seq: number | null;
  timestamp: string | null;
  payload_json: string | null;
  created_at: string;
};

let readyConnection: unknown = null;

function ensureTable(): void {
  const db = getConnection();
  if (readyConnection === db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      message_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      run_id TEXT,
      provider TEXT,
      user_id TEXT,
      kind TEXT NOT NULL,
      content TEXT,
      seq INTEGER,
      timestamp TEXT,
      payload_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_session
      ON chat_messages(session_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_run
      ON chat_messages(run_id, seq);
  `);
  readyConnection = db;
}

function toStored(row: ChatMessageRow): StoredChatMessage {
  return {
    messageKey: row.message_key,
    sessionId: row.session_id,
    runId: row.run_id,
    provider: row.provider,
    userId: row.user_id,
    kind: row.kind,
    content: row.content,
    seq: row.seq,
    timestamp: row.timestamp,
    createdAt: row.created_at,
  };
}

export const chatMessagesDb = {
  /**
   * Промпт человека в момент приёма. Ключ — clientMessageId: повторная
   * доставка того же сообщения пишется в ту же строку и не плодит копий.
   */
  recordUserMessage(input: {
    clientMessageId: string;
    sessionId: string;
    runId?: string | null;
    provider?: string | null;
    userId?: string | null;
    content: string;
  }): void {
    ensureTable();
    getConnection()
      .prepare(
        `INSERT OR IGNORE INTO chat_messages
         (message_key, session_id, run_id, provider, user_id, kind, content, timestamp)
         VALUES (?, ?, ?, ?, ?, 'user', ?, ?)`,
      )
      .run(
        `u:${input.clientMessageId}`,
        input.sessionId,
        input.runId ?? null,
        input.provider ?? null,
        input.userId ?? null,
        input.content,
        new Date().toISOString(),
      );
  },

  /**
   * Событие рана по мере выдачи. Ключ — пара (run_id, seq): seq монотонен,
   * replay-повтор и повторная запись бесплатны. Полный NormalizedMessage
   * уходит в payload_json — восстановить вид можно без провайдера.
   */
  recordRunEvent(input: {
    runId: string;
    sessionId: string;
    provider: string | null;
    seq: number;
    message: NormalizedMessage;
  }): void {
    ensureTable();
    getConnection()
      .prepare(
        `INSERT OR IGNORE INTO chat_messages
         (message_key, session_id, run_id, provider, user_id, kind, content, seq, timestamp, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `e:${input.runId}:${input.seq}`,
        input.sessionId,
        input.runId,
        input.provider,
        null,
        input.message.kind,
        typeof input.message.content === 'string' ? input.message.content.slice(0, 200_000) : null,
        input.seq,
        input.message.timestamp ?? new Date().toISOString(),
        JSON.stringify(input.message),
      );
  },

  /** Привязать принятое сообщение к рану, когда он известен (очередь → ран). */
  bindUserMessageToRun(clientMessageId: string, runId: string): void {
    ensureTable();
    getConnection()
      .prepare(`UPDATE chat_messages SET run_id = ? WHERE message_key = ? AND run_id IS NULL`)
      .run(runId, `u:${clientMessageId}`);
  },

  /** Принятые платформой промпты чата — страховка истории против транскрипта. */
  listUserMessages(sessionId: string): StoredChatMessage[] {
    ensureTable();
    const rows = getConnection()
      .prepare(`SELECT * FROM chat_messages WHERE session_id = ? AND kind = 'user' ORDER BY timestamp`)
      .all(sessionId) as ChatMessageRow[];
    return rows.map(toStored);
  },
};
