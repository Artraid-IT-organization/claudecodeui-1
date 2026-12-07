/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { authenticatedFetch } from '../utils/api';
import type { LLMProvider } from '../types/app';

import {
  appendRealtimeWithQueuedEcho,
  computeMerged,
  pruneRealtimeSupersededByServer,
  readMessageTime,
} from './sessionMessageReconciliation';
import {
  applyOlderServerPage,
  buildSessionMessagesUrl,
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  planLatestPageBridge,
  resolveLatestPagePagination,
  SESSION_MESSAGES_PAGE_SIZE,
} from './sessionMessagePagination';
import type { SessionMessagesRequestOptions } from './sessionMessagePagination';
import { detectFeedDupe } from './dupeTelemetry';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────

export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'thinking_delta'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_cancelled'
  | 'session_created'
  | 'interactive_prompt'
  | 'task_notification'
  // Этап работы без содержания: «модель получила запрос» и т.п. (text — этап).
  | 'run_phase';

export interface NormalizedMessage {
  id: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Per-run monotonic sequence number assigned by the backend to live
   * websocket events. Used to compute `lastSeq` for `chat.subscribe` replay;
   * REST history messages do not carry it.
   */
  seq?: number;

  // kind-specific fields (flat for simplicity)
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * Mirrors optional transcript metadata from the server.
   *
   * These fields are currently used by Claude history normalization so local
   * slash commands, local stdout, and compact summaries do not disappear when
   * the session store hydrates from REST history.
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Provider-authored progress narration rendered verbatim in the work log. */
  isCommentary?: boolean;
  images?: Array<{ path?: string; data?: string; name?: string }>;
  files?: Array<{ path?: string; name?: string; mimeType?: string; size?: number }>;
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: { content: string; isError: boolean; toolUseResult?: unknown } | null;
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  tokenBudget?: unknown;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  newSessionId?: string;
  status?: string;
  summary?: string;
  exitCode?: number;
  actualSessionId?: string;
  parentToolUseId?: string;
  subagentTools?: unknown[];
  isFinal?: boolean;
  /**
   * Пометка локальной служебной строки (не с сервера): сейчас —
   * 'connection-lost' у плашки «связь прервалась». По ней плашку можно найти
   * и снять, когда выяснится, что ответ всё же доехал (см. ChatInterface).
   */
  clientNotice?: string;
  /**
   * Номер одной отправки, придуманный вкладкой до ухода в сокет. Он же —
   * id строки серверной очереди и середина id эха `queued_<номер>`, поэтому
   * по нему сверка узнаёт копии одной отправки независимо от меток времени
   * (локальный пузырь ставит время нажатия, эхо — время доставки из очереди).
   */
  clientMessageId?: string;
  /**
   * Measured seconds a live thinking block streamed for, set once by
   * `finalizeThinkingStreaming` when the block closes. Lets the Reasoning
   * header show an accurate "Thought for Ns" without relying on the
   * component's own mount lifetime (the streaming row's id changes at
   * finalize time, so an internally-tracked timer would reset).
   */
  thinkingDurationSeconds?: number;
  // Cursor-specific ordering
  sequence?: number;
  rowid?: number;
}

// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

/** Причина неудачной загрузки истории — UI показывает конкретное сообщение. */
export type HistoryErrorKind =
  | 'auth'
  | 'denied'
  | 'notfound'
  | 'server'
  | 'timeout'
  | 'network'
  | 'unknown';

const classifyHistoryError = (error: unknown): HistoryErrorKind => {
  const status = error instanceof Error ? Number(/HTTP (\d{3})/.exec(error.message)?.[1]) : NaN;
  if (status === 401) return 'auth';
  if (status === 403) return 'denied';
  if (status === 404) return 'notfound';
  if (status >= 500 && status < 600) return 'server';
  if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'timeout';
  }
  if (error instanceof TypeError) return 'network';
  return 'unknown';
};

/** Чем кончился последний ход чата — плашка под лентой, когда тишина. */
export type RunOutcome = {
  status: import('../../shared/run-status').RunTerminalStatus;
  error: string | null;
  finishedAt: string | null;
};

export interface SessionSlot {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  /**
   * @internal Сколько операций с историей (первичная загрузка, ранние
   * порции, догон хвоста) стоит в очереди или в полёте прямо сейчас.
   * >0 — «история догружается»: единый источник для индикатора у низа ленты.
   */
  historyInFlight: number;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  /** Строк, дописанных в хвост после выравнивания кэша по хвосту (растущий чат). */
  tailDrift: number;
  tokenUsage: unknown;
  /** Номер разговора есть, файла переписки на диске нет — первый ход оборвался. */
  transcriptMissing: boolean;
  /** Категория последней ошибки загрузки истории (null — ошибок не было). */
  errorKind: HistoryErrorKind | null;
  /**
   * Исход последнего хода от сервера (chat_subscribed.lastRun / run_terminal):
   * ход, оборвавшийся без результата, показывается плашкой, а не тишиной.
   */
  runOutcome: RunOutcome | null;
}

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;
// Хвост — 60 строк, сервер отдаёт его за сотые доли секунды. Долгий срок тут
// только держал застывший экран: запрос в мёртвое соединение после фона висел
// все 30 с. Короче срок — раньше повтор (messageHistoryRefreshCoordinator).
const LATEST_TAIL_REQUEST_TIMEOUT_MS = 10_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    tailDrift: 0,
    tokenUsage: null,
    transcriptMissing: false,
    errorKind: null,
    runOutcome: null,
    historyInFlight: 0,
    _historyMutationQueue: Promise.resolve(),
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
  transcriptMissing?: boolean;
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
  timeoutMs = SESSION_HISTORY_REQUEST_TIMEOUT_MS,
): Promise<SessionHistoryPage> {
  const response = await authenticatedFetch(buildSessionMessagesUrl(sessionId, options), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const body = await response.json();
  const data = body?.data ?? body;
  const messages: NormalizedMessage[] = Array.isArray(data.messages) ? data.messages : [];

  return {
    messages,
    total: typeof data.total === 'number' ? data.total : messages.length,
    hasMore: Boolean(data.hasMore),
    transcriptMissing: Boolean(data.transcriptMissing),
    ...(
      data && typeof data === 'object' && 'tokenUsage' in data
        ? { tokenUsage: data.tokenUsage }
        : {}
    ),
  };
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
  /** Запрос не удался (сеть, срок, ответ сервера) — догрузку надо повторить. */
  failed?: string;
  /** Стык старого и нового хвоста не найден — экран оставлен как был (виден в зонде). */
  unbridged?: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  }, LATEST_TAIL_REQUEST_TIMEOUT_MS);

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest, LATEST_TAIL_REQUEST_TIMEOUT_MS);
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false, failed: 'history-changed-while-bridging' };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false, failed: 'history-shifted-while-bridging' };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false, unbridged: true };
  }

  slot.serverMessages = nextServerMessages;
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.tailDrift = 0;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore() {
  const storeRef = useRef(new Map<string, SessionSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
    // Диагностический ловец дублей ленты (снимок Егора 30.11.26) — сигнатуры
    // пары уходят на сервер, см. dupeTelemetry.ts. Сам ловец отчитывается
    // один раз на пару и не влияет на склейку.
    const slot = storeRef.current.get(sessionId);
    if (slot && slot.merged.length > 1) {
      const provider = slot.merged.find((message) => message.provider)?.provider ?? 'unknown';
      detectFeedDupe(sessionId, provider, slot.merged);
    }
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    if (!store.has(sessionId)) {
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, []);

  const has = useCallback((sessionId: string) => {
    return storeRef.current.has(sessionId);
  }, []);

  /**
   * Обёртка над enqueueHistoryMutation: держит счётчик historyInFlight и
   * будит рендер просматриваемого чата на переходах 0↔1 — индикатор
   * «история догружается» показывает реальное состояние, а не таймер.
   */
  const trackedHistoryMutation = useCallback(<T,>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const slot = getSlot(sessionId);
    slot.historyInFlight += 1;
    if (slot.historyInFlight === 1) notify(sessionId);
    const done = () => {
      slot.historyInFlight = Math.max(0, slot.historyInFlight - 1);
      if (slot.historyInFlight === 0) notify(sessionId);
    };
    const result = enqueueHistoryMutation(slot, operation);
    result.then(done, done);
    return result;
  }, [getSlot, notify]);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return trackedHistoryMutation(sessionId, async () => {
      const { canRequest = () => true, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      try {
        const data = await requestSessionHistoryPage(sessionId, requestOptions);
        slot.serverMessages = data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.tailDrift = 0;
        slot.transcriptMissing = Boolean(data.transcriptMissing);
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        slot.errorKind = null;
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          slot.realtimeMessages,
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        return slot;
      } catch (error) {
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        slot.errorKind = classifyHistoryError(error);
        notify(sessionId);
        return slot;
      }
    });
  }, [getSlot, notify, trackedHistoryMutation]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return trackedHistoryMutation(sessionId, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        // Ранняя порция применяется с дедупликацией перекрытия: рост
        // переписки во время запроса — норма живого чата, а не перезапись
        // (applyOlderServerPage сворачивает перекрытие в tailDrift). Иначе
        // в растущем чате каждая порция объявлялась «сдвигом» и выбрасывалась,
        // и подгрузка умирала после нескольких пустых раундов (Егор, 30.11.26).
        // Перезапись истории (rewind) по-прежнему идёт консервативным путём:
        // одно выравнивание по хвосту и повтор.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset,
          });
          const application = applyOlderServerPage({
            cachedMessages: slot.serverMessages,
            pageMessages: data.messages,
            previousTailDrift: slot.tailDrift ?? 0,
          });

          if (application.rejected) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          slot.serverMessages = application.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.tailDrift = application.tailDrift;
          slot.offset = application.offset;
          prependedCount = application.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify, trackedHistoryMutation]);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    let updated = appendRealtimeWithQueuedEcho(slot.realtimeMessages, normalizedMessage);
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Append multiple realtime messages at once (batch).
   */
  const appendRealtimeBatch = useCallback((sessionId: string, msgs: NormalizedMessage[]) => {
    if (msgs.length === 0) return;
    const slot = getSlot(sessionId);
    const normalizedMessages = msgs.map((msg) =>
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId },
    );
    let updated = normalizedMessages.reduce(appendRealtimeWithQueuedEcho, slot.realtimeMessages);
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return trackedHistoryMutation(sessionId, async () => {
      try {
        const result = await refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          opts.canRequest,
        );
        if (result.changed) notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        const failed = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        return { slot, applied: false, changed: false, deferred: false, failed: failed.slice(0, 80) || 'error' };
      }
    });
  }, [getSlot, notify, trackedHistoryMutation]);

  /**
   * Update session status.
   */
  const setStatus = useCallback((sessionId: string, status: SessionStatus) => {
    const slot = getSlot(sessionId);
    slot.status = status;
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Исход последнего хода чата (сервер: chat_subscribed.lastRun или живая
   * рассылка run_terminal). Плашка «чем кончилось» читает его из слота.
   */
  const setRunOutcome = useCallback((sessionId: string, outcome: RunOutcome | null) => {
    const slot = getSlot(sessionId);
    if (slot.runOutcome?.status === outcome?.status
      && slot.runOutcome?.error === outcome?.error
      && slot.runOutcome?.finishedAt === outcome?.finishedAt) {
      return;
    }
    slot.runOutcome = outcome;
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Устаревший хвост И отсутствие работы с историей в очереди/полёте.
   * Авто-рефреши (реконнект сокета, внешние upsert) зовут это вместо голого
   * isStale: пока запрос летит (на Devin — до ~20 с), fetchedAt ещё старый,
   * и без этой проверки каждый триггер ставил бы следующий запрос.
   */
  const needsLatestRefresh = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    if (slot.historyInFlight > 0) return false;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: new Date().toISOString(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Update or create a live thinking message (accumulated text so far).
   * Mirrors `updateStreaming`, kept separate because a turn's thinking block
   * and its reply text are independent live rows (thinking closes before the
   * reply starts), each needing its own well-known id to update in place.
   */
  const updateThinkingStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__thinking_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: new Date().toISOString(),
      provider: msgProvider,
      kind: 'thinking_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize a live thinking block: convert it to a regular `thinking`
   * message with a unique id, same as `finalizeStreaming` does for text.
   * `durationSeconds`, when known, is stamped on so the Reasoning header can
   * show "Thought for Ns" without depending on the component's own mount
   * lifetime (the id — and so the component instance — changes right here).
   */
  const finalizeThinkingStreaming = useCallback((sessionId: string, durationSeconds?: number) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const streamId = `__thinking_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `thinking_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'thinking',
        ...(typeof durationSeconds === 'number' ? { thinkingDurationSeconds: durationSeconds } : {}),
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Убрать из realtime-части ленты строки по условию — для снятия локальных
   * служебных плашек (clientNotice), когда выяснилось, что они лгали.
   */
  const removeRealtimeWhere = useCallback((sessionId: string, predicate: (message: NormalizedMessage) => boolean) => {
    const slot = getSlot(sessionId);
    const next = slot.realtimeMessages.filter((message) => !predicate(message));
    if (next.length === slot.realtimeMessages.length) return;
    slot.realtimeMessages = next;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Clear realtime messages for a session (e.g., after stream completes and server fetch catches up).
   */
  const clearRealtime = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (slot) {
      slot.realtimeMessages = [];
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? [];
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  return useMemo(() => ({
    getSlot,
    has,
    fetchFromServer,
    fetchMore,
    appendRealtime,
    appendRealtimeBatch,
    refreshLatestFromServer,
    setActiveSession,
    setStatus,
    setRunOutcome,
    isStale,
    needsLatestRefresh,
    updateStreaming,
    finalizeStreaming,
    updateThinkingStreaming,
    finalizeThinkingStreaming,
    clearRealtime,
    removeRealtimeWhere,
    getMessages,
    getSessionSlot,
  }), [
    getSlot, has, fetchFromServer, fetchMore,
    appendRealtime, appendRealtimeBatch, refreshLatestFromServer,
    setActiveSession, setStatus, setRunOutcome, isStale, needsLatestRefresh, updateStreaming, finalizeStreaming,
    updateThinkingStreaming, finalizeThinkingStreaming,
    clearRealtime, removeRealtimeWhere, getMessages, getSessionSlot,
  ]);
}

export type SessionStore = ReturnType<typeof useSessionStore>;
