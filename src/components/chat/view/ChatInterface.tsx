import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon, GitBranch } from 'lucide-react';

import type { SessionActivity } from '../../../hooks/useSessionProtection';
import { useTasksSettings } from '../../../contexts/TasksSettingsContext';
import { useWebSocket } from '../../../contexts/WebSocketContext';
import PermissionContext from '../../../contexts/PermissionContext';
import type { ChatInterfaceProps, ChatMessage, PermissionMode, Provider  } from '../types/types';
import { useDiskWarning } from '../hooks/useDiskWarning';
import { useCodexContext } from '../hooks/useCodexContext';
import { useChatProviderState } from '../hooks/useChatProviderState';
import { useChatSessionState, chatMessageToNormalized } from '../hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '../hooks/useChatRealtimeHandlers';
import { createStreamingScheduler } from '../hooks/streamingScheduler';
import { useChatComposerState } from '../hooks/useChatComposerState';
import { useSessionStore } from '../../../stores/useSessionStore';
import { authenticatedFetch } from '../../../utils/api';
import { registerVoiceDispatcher } from '../../../lib/voiceDelivery';
import { draftScopeFor, readDraftInput, writeDraftInput } from '../utils/chatStorage';

import ChatMessagesPane from './subcomponents/ChatMessagesPane';
import ChatRequestBar from './subcomponents/ChatRequestBar';
import ChatComposer from './subcomponents/ChatComposer';
import { RunPlan, RunQuestion } from './subcomponents/RunOverview';
import { currentRunTools } from '../utils/runTools';
import CommandResultModal from './subcomponents/CommandResultModal';
import CodexHistoryDialog from './subcomponents/CodexHistoryDialog';
import RewindConfirmDialog from './subcomponents/RewindConfirmDialog';
import { RunOutcomeBanner } from './subcomponents/RunOutcomeBanner';
import { knownRunStartedAt } from '../utils/liveRunCursor';
import { normalizedToChatMessages } from '../hooks/useChatMessages';
import { waitForFreshTailAfterReconnect } from '../utils/reconnectVerdict';
import { readSelectedProviderRaw } from '../../../utils/selectedProvider';

/**
 * Сколько ждать после восстановления связи, прежде чем признать ответ
 * потерянным. Подписка уходит сразу, но подтверждение от сервера приходит не
 * мгновенно — без этой паузы живой ответ объявлялся бы неудачей.
 */
const RECONNECT_GRACE_MS = 8000;

/**
 * Спасение недоставленного первого сообщения (write-ahead 02.12.26): если
 * чат создался, но первая отправка умерла в браузере до сокета, на сервере
 * лежит страховочная копия текста. При открытии чата спрашиваем её разово;
 * есть текст — отправляем обычным chat.send, сервер копию при этом снимает.
 * Повторной отправки не бывает: колонка очищается приёмом любого сообщения
 * чата, а пустая копия не возвращается вовсе.
 */
const pendingFirstRescuedSessionIds = new Set<string>();

function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onInputFocusChange,
  onSessionProcessing,
  onSessionIdle,
  processingSessions,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  externalMessageUpdate,
  newSessionTrigger,
  onStartNewChat,
  onShowAllTasks,
  isMobileSidebarOpen,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe, isConnected } = useWebSocket();
  const { t } = useTranslation('chat');

  const sessionStore = useSessionStore();

  // Диктовка «с отправкой» для чата, который сейчас не открыт: очередь
  // voiceDelivery отдаёт текст сюда, а chat.send сам лежит до расписки
  // сервера — итог одинаков при закрытой вкладке и при обрыве сети.
  useEffect(() => registerVoiceDispatcher((sessionId, text) => {
    sendMessage({ type: 'chat.send', sessionId, content: text, options: {} });
  }), [sendMessage]);

  // Разовое спасение недоставленного первого сообщения при открытии чата.
  const rescueSessionId = selectedSession?.id ?? null;
  useEffect(() => {
    if (!rescueSessionId || !isConnected || pendingFirstRescuedSessionIds.has(rescueSessionId)) {
      return;
    }
    pendingFirstRescuedSessionIds.add(rescueSessionId);
    let cancelled = false;
    void (async () => {
      try {
        const response = await authenticatedFetch(
          `/api/providers/sessions/${encodeURIComponent(rescueSessionId)}/pending-first-message?identity=1`,
        );
        if (!response.ok) return;
        const body = await response.json();
        const text = body?.data?.pendingFirstMessage;
        const clientMessageId = body?.data?.clientMessageId;
        // An older backend may return recovery data without an ID. The
        // primary browser outbox still delivers it with its original identity.
        if (typeof text !== 'string' || typeof clientMessageId !== 'string' || cancelled) return;
        sendMessage({
          type: 'chat.send',
          sessionId: rescueSessionId,
          content: text,
          clientMessageId,
          recoverPendingFirstMessage: true,
          options: body.data.options
            ?? (Array.isArray(body.data.attachments) ? { attachments: body.data.attachments } : {}),
        });
      } catch {
        // Сеть/таймаут — копия лежит на сервере, спасение повторится при
        // следующем открытии чата (реестр срабатываний локальный, на вкладку).
        pendingFirstRescuedSessionIds.delete(rescueSessionId);
      }
    })();
    return () => { cancelled = true; };
  }, [rescueSessionId, isConnected, sendMessage]);
  // Keyed by session id, NOT one buffer for the whole component. A client can
  // receive live deltas for more than one session at a time — watching a run
  // started elsewhere (another device, the CLI) while typing in your own is
  // the ordinary case, not an edge case. With a single shared scheduler those
  // two streams concatenate into each other and both sessions render text
  // that belongs to the other one.
  const thinkingStartedAtRef = useRef(new Map<string, number>());
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());

  const {
    provider,
    setProvider,
    cursorModel,
    setCursorModel,
    claudeModel,
    setClaudeModel,
    codexModel,
    setCodexModel,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    opencodeModel,
    setOpenCodeModel,
    devinModel,
    setDevinModel,
    geminiModel,
    setGeminiModel,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    selectComposerModel,
    isPinnedProject,
    brainProvider,
    pendingBrainProvider,
    setPendingBrainProvider,
    resolvePermissionModeForProvider,
    supportsSteer,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
  });

  // Frame-coalesced schedulers for live text/thinking streams. The scheduler
  // callback reads the provider from a ref so a mid-stream provider switch
  // does not flush stale metadata.
  const providerRef = useRef(provider);
  // Подпись/значок ленты: у чата закреплённой вкладки — мозг самой сессии
  // (brainProvider), у остальных — глобальный выбор composer'а, как раньше.
  // Иначе ответ Claude в «Промптах» подписывался бы Devin (Егор 26.10.26).
  const feedProvider = isPinnedProject ? brainProvider : provider;
  const modeKey = [feedProvider, selectedSession?.id ?? selectedProject?.projectId, currentProviderModel].join(':');
  const [fastFor, setFastFor] = useState<string | null>(null);
  const canFast = feedProvider === 'codex' && supportsSteer
    && Boolean(currentProviderModelOptions.find((m) => m.value === currentProviderModel)?.serviceTiers?.includes('priority'));
  const fastMode = canFast && fastFor === modeKey;
  useEffect(() => { setFastFor(null); }, [modeKey]);
  providerRef.current = feedProvider;
  const streamSchedulerRef = useRef(createStreamingScheduler((sid, text) => {
    sessionStore.updateStreaming(sid, text, providerRef.current);
  }));
  const thinkingSchedulerRef = useRef(createStreamingScheduler((sid, text) => {
    sessionStore.updateThinkingStreaming(sid, text, providerRef.current);
  }));

  const resetStreamingState = useCallback(() => {
    streamSchedulerRef.current?.reset();
    thinkingSchedulerRef.current?.reset();
    thinkingStartedAtRef.current.clear();
  }, []);

  const {
    chatMessages,
    addMessage,
    addPendingSendMessage,
    bindPendingMessages,
    discardPendingSendMessages,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    loadAllMessages,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleUserScrollGesture,
    requestLatestMessages,
    loadOlderMessagesNow,
    historyLoadError,
    historyLoadErrorKind,
    retryHistoryLoad,
    transcriptMissing,
    setTopSentinel,
    isHistorySyncing,
    showingPreview,
  } = useChatSessionState({
    isActive,
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    onSessionIdle,
    resetStreamingState,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore,
  });

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    // activate === false: к концу фонового создания человек уже ушёл с экрана
    // нового чата в другой — экран не трогаем вообще. Чат регистрируется
    // (родительский onSessionEstablished) и сообщение доезжает в него по id,
    // а currentSessionId этого экрана остаётся про выбранный человеком чат —
    // иначе следующая отправка уходила не в тот разговор (владелец 01.12.26).
    onSessionEstablished?.(sessionId, context);
    if (context?.activate === false) {
      return;
    }
    setCurrentSessionId(sessionId);
    onNavigateToSession?.(sessionId);
  }, [setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const {
    input,
    setInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    uploadingFiles,
    isUploadingAttachments,
    fileErrors,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    answerQuestion,
    delivery,
    answeredPoll,
    queuedDrafts,
    editQueuedDraft,
    deleteQueuedDraft,
    sendNowQueuedDraft,
    moveQueuedDraft,
    clearQueuedDrafts,
    handleVoiceTranscript,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    handoffStatus,
    startHandoff,
    compactHere,
    canHandoff,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    // Папка «Промпты»: options.provider — только ЯВНЫЙ выбор человека в меню
    // моделей (pendingBrainProvider). Записанный/глобальный мозг не шлём —
    // сервер принял бы его за явную смену и сбил память папки на Devin
    // (Егор 27.10.26: «чат показывает Claude, а сообщение запускает Devin»).
    pinnedBrainProvider: isPinnedProject ? pendingBrainProvider : null,
    sessionCreateProvider: feedProvider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    fastMode,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    tokenBudget,
    sendMessage,
    sendByCtrlEnter,
    supportsSteer,
    newSessionTrigger,
    onStartNewChat,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    addPendingSendMessage,
    bindPendingMessages,
    discardPendingSendMessages,
    onInputFocusChange,
    onFileOpen,
    onShowSettings,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
  });

  // Обрыв связи во время ответа больше не остаётся без объяснения.
  //
  // Егор: «отправляю сообщение — и ни ответа, ни размышлений, ни ошибки,
  // вообще ничего». Так и было: сервер падал (09.09 — дважды за утро, от
  // нехватки памяти и от оборванной трубы), браузер молча ждал три секунды,
  // переподключался, получал от сервера «ничего не выполняется» — и снимал
  // признак работы. Человек оставался со своим сообщением и пустотой.
  //
  // Само падение лечится на сервере. Здесь — вторая половина обещания: если
  // связь всё же пропала посреди ответа, об этом говорится прямо, и видно,
  // что сообщение нужно отправить заново.
  //
  // Уточнение: сам по себе обрыв — ещё не провал. Браузер переподключается за
  // считанные секунды, и подписка на сессию заново цепляется к ЖИВОМУ ответу,
  // который всё это время считался на сервере. Объявлять неудачу сразу значит
  // врать в половине случаев и заставлять переспрашивать зря.
  //
  // Поэтому обрыв сначала показывается как состояние — «Связь потеряна,
  // восстанавливаем» в той же строке, где обычно видно, чем занят Клод. И
  // только если после восстановления связи ответ так и не продолжился,
  // появляется сообщение, что его нужно отправить заново.
  const lostWhileWaitingRef = useRef(false);
  const isProcessingRef = useRef(isProcessing);
  isProcessingRef.current = isProcessing;
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;
  // Чат вердикта фиксируется в момент обрыва: если за время ожидания открыть
  // другую сессию, и догрузка, и проверка, и плашка обязаны остаться в том
  // чате, где ждали ответ.
  const liveSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  liveSessionIdRef.current = selectedSession?.id ?? null;
  const verdictSessionIdRef = useRef<string | null>(null);
  const reconnectedAtRef = useRef(0);
  const connectionLostShownRef = useRef(false);

  // Ответ мог не только продолжиться — он мог и ЗАКОНЧИТЬСЯ, пока связи не
  // было. Снимок Егора 11.09.26: сообщение обрывается на полуслове («**Что»),
  // а под ним красное «ответ не получен, отправьте ещё раз» — хотя ответ был
  // получен полностью и лежал на диске, просто хвост не долетел по проводу.
  // Отправив по этой подсказке ещё раз, он получал следующую ошибку — «в этой
  // сессии уже идёт работа». Один неверный вывод порождал вторую ошибку.
  //
  // Поэтому перед приговором смотрим на саму ленту: если после последнего
  // моего сообщения стоит ответ, ничего не потеряно — обновление ленты уже
  // подставило его целиком вместо оборванного куска.
  const chatMessagesRef = useRef(chatMessages);
  chatMessagesRef.current = chatMessages;

  // При выданном sessionId смотрим не в последний рендер, а в сам стор —
  // догрузка хвоста применяется к нему раньше, чем доедет до chatMessages,
  // и её видно сразу, без ожидания кадра.
  const replyArrivedAfterLastUserMessage = useCallback((sessionId?: string) => {
    const rows = sessionId
      ? normalizedToChatMessages(sessionStore.getMessages(sessionId))
      : chatMessagesRef.current;
    for (let index = rows.length - 1; index >= 0; index--) {
      const type = rows[index]?.type;
      if (type === 'user') return false;
      if (type === 'assistant' && (rows[index].content || '').trim().length > 0) return true;
    }
    return false;
  }, [sessionStore]);

  const wasConnectedRef = useRef(isConnected);
  useEffect(() => {
    const wasConnected = wasConnectedRef.current;
    wasConnectedRef.current = isConnected;

    if (wasConnected && !isConnected && isProcessing) {
      lostWhileWaitingRef.current = true;
      verdictSessionIdRef.current = liveSessionIdRef.current;
      return;
    }

    if (wasConnected || !isConnected || !lostWhileWaitingRef.current) {
      return;
    }

    // Связь вернулась. Даём серверу время подтвердить, что ответ ещё живёт:
    // подписка уходит сразу, а подтверждение приходит не мгновенно.
    reconnectedAtRef.current = Date.now();
    const timer = setTimeout(() => {
      void (async () => {
        // 06.10.26: грейс (8 с) короче таймаута догрузки хвоста (10 с). На
        // проснувшемся iPhone первый запрос висит в мёртвом соединении до
        // срока — приговор выносился по УСТАРЕВШЕЙ ленте и объявлял потерю
        // под готовым ответом; по совету «отправьте ещё раз» уходил дубль.
        // Сначала ждём, пока хвост реально перечитается (fetchedAt новее
        // момента реконнекта) — сами дёргая догрузку, — и только потом судим.
        const readiness = await waitForFreshTailAfterReconnect({
          sessionId: () => verdictSessionIdRef.current,
          isProcessing: () => isProcessingRef.current,
          isConnected: () => isConnectedRef.current,
          stillArmed: () => lostWhileWaitingRef.current,
          getFetchedAt: (sid) => sessionStore.getSessionSlot(sid)?.fetchedAt ?? 0,
          requestLatest: (sid) => requestLatestMessages(sid, true, 'reconnect-verdict'),
          reconnectedAt: reconnectedAtRef.current,
        });
        if (readiness !== 'fresh-tail' && readiness !== 'deadline') return;
        if (!lostWhileWaitingRef.current) return;
        lostWhileWaitingRef.current = false;
        const armedSid = verdictSessionIdRef.current;
        if (replyArrivedAfterLastUserMessage(armedSid ?? undefined)) return;
        connectionLostShownRef.current = true;
        const content = t(
          'errors.connectionLostWhileWaiting',
          'Связь с сервером прервалась, ответ не получен. Отправьте сообщение ещё раз.',
        );
        if (armedSid) {
          // Плашка принадлежит чату, где ждали ответ: addMessage целился бы
          // в открытый к этому моменту чат, а снятие ниже ищет в armedSid.
          const prov = (readSelectedProviderRaw() as Provider) || 'claude';
          const normalized = chatMessageToNormalized(
            { type: 'error', clientNotice: 'connection-lost', content, timestamp: new Date() },
            armedSid,
            prov,
          );
          if (normalized) sessionStore.appendRealtime(armedSid, normalized);
        } else {
          addMessage({ type: 'error', clientNotice: 'connection-lost', content, timestamp: new Date() });
        }
      })();
    }, RECONNECT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [isConnected, isProcessing, addMessage, requestLatestMessages, replyArrivedAfterLastUserMessage, sessionStore, t]);

  // Ответ продолжился сам — извиняться не за что, снимаем ожидание молча.
  useEffect(() => {
    if (isProcessing && isConnected) {
      lostWhileWaitingRef.current = false;
    }
  }, [isProcessing, isConnected]);

  // Плашка «ответ не получен» сама уходит, когда приговор оказывается ложным:
  // ход возобновился или ответ доехал после её показа. Оставленная висеть, она
  // продолжала советовать пересылку под уже пришедшим ответом.
  useEffect(() => {
    if (!connectionLostShownRef.current) return;
    const sid = verdictSessionIdRef.current;
    if (!isProcessing && !replyArrivedAfterLastUserMessage(sid ?? undefined)) return;
    connectionLostShownRef.current = false;
    if (sid) {
      sessionStore.removeRealtimeWhere(sid, (row) => row.clientNotice === 'connection-lost');
    }
  }, [isProcessing, chatMessages, replyArrivedAfterLastUserMessage, sessionStore]);

  // Пока связи нет, а ответ ждали, строка состояния показывает не пустоту и не
  // приговор, а честное «восстанавливаем». Прерывать в этот момент нечего,
  // поэтому кнопка остановки скрыта.
  const activityWithConnection = useMemo<SessionActivity | null>(() => {
    if (isConnected) return sessionActivity;
    if (!sessionActivity && !isProcessing) return sessionActivity;
    return {
      statusText: null,
      phase: 'reconnecting',
      detail: null,
      canInterrupt: false,
      startedAt: sessionActivity?.startedAt ?? Date.now(),
    };
  }, [isConnected, isProcessing, sessionActivity]);

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden), then re-subscribe — the
  // `chat_subscribed` ack restores or clears the activity indicator, replays
  // missed live events, and re-attaches a still-running stream to this socket.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    // Сокет на нестабильной сети переподключается пачками (iPhone, RU-выход):
    // рефреш хвоста на каждый реконнект гнал бы REST-запросы спина-к-спине.
    // Свежий хвост (<30 с) перечитывать не надо — replay по lastSeq уже добирает
    // пропущенное, а лишние запросы мигают индикатором истории и дёргают ленту.
    if (sessionStore.needsLatestRefresh(selectedSession.id)) {
      await requestLatestMessages(selectedSession.id, isActive, 'reconnect');
    }
    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSession.id,
        lastSeq: lastSeqRef.current.get(selectedSession.id) ?? 0,
        runStartedAt: knownRunStartedAt(selectedSession.id) ?? null,
      }],
    });
  }, [isActive, requestLatestMessages, selectedProject, selectedSession, sendMessage, sessionStore]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    thinkingStartedAtRef,
    streamSchedulerRef,
    thinkingSchedulerRef,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
  });

  useEffect(() => {
    if (!canAbortSession) {
      return;
    }

    const handleGlobalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
        return;
      }

      event.preventDefault();
      handleAbortSession();
    };

    document.addEventListener('keydown', handleGlobalEscape, { capture: true });
    return () => {
      document.removeEventListener('keydown', handleGlobalEscape, { capture: true });
    };
  }, [canAbortSession, handleAbortSession]);

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // Чат-адресат надиктованного: область черновика считается ровно так же,
  // как в useChatComposerState (draftScopeFor), иначе текст попадёт не туда.
  const voiceSessionId = selectedSession?.id || currentSessionId || null;
  const voiceTarget = useMemo(() => ({
    sessionId: voiceSessionId,
    scope: draftScopeFor(selectedProject?.projectId, voiceSessionId),
  }), [voiceSessionId, selectedProject?.projectId]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  // «Вернуться сюда» под своим сообщением: сервер останавливает ход, убирает
  // из разговора это сообщение и всё после него (полная копия остаётся рядом
  // с файлом разговора), а текст возвращается в поле ввода — поправить и
  // отправить заново. Как «rewind» в Claude Code.
  const rewindSessionId = currentSessionId || selectedSession?.id || null;
  // Сообщение, к которому просят вернуться: пока задано — открыто окно подтверждения.
  const [rewindTarget, setRewindTarget] = useState<ChatMessage | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);

  const handleRewindToMessage = useCallback((message: ChatMessage) => {
    setRewindError(null);
    setRewindTarget(message);
  }, []);

  const cancelRewind = useCallback(() => {
    setRewindTarget(null);
    setRewindError(null);
  }, []);

  const confirmRewind = useCallback(async () => {
    const sessionId = rewindSessionId;
    const message = rewindTarget;
    if (!sessionId || !message) return;
    setRewindBusy(true);
    setRewindError(null);
    try {
      const response = await authenticatedFetch(
        `/api/providers/sessions/${encodeURIComponent(sessionId)}/rewind`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messageId: typeof message.sourceId === 'string' ? message.sourceId : null,
            text: typeof message.content === 'string' ? message.content : null,
          }),
        },
      );
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.success) {
        setRewindError(payload?.error?.message || 'Не получилось вернуться к сообщению. Попробуйте ещё раз.');
        return;
      }

      const data = payload.data as { text?: string; queuedTexts?: string[] };
      // Лента — заново с сервера: живые строки отменённого хода и его поток
      // иначе остались бы на экране.
      sessionStore.clearRealtime(sessionId);
      resetStreamingState();
      retryHistoryLoad();

      const draft = [data.text ?? '', ...(data.queuedTexts ?? [])]
        .map((part) => part.trim())
        .filter(Boolean)
        .join('\n\n');
      setInput(draft);
      setRewindTarget(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (error) {
      console.error('Rewind to message failed:', error);
      setRewindError('Нет связи с сервером. Попробуйте ещё раз.');
    } finally {
      setRewindBusy(false);
    }
  }, [rewindSessionId, rewindTarget, sessionStore, resetStreamingState, retryHistoryLoad, setInput, textareaRef]);

  const [codexHistory, setCodexHistory] = useState<{ sessionId: string; message: ChatMessage; edit: boolean; requestId: string } | null>(null);
  const [codexHistoryBusy, setCodexHistoryBusy] = useState(false);
  const [codexHistoryError, setCodexHistoryError] = useState<string | null>(null);
  const confirmedEdit = useRef<{ requestId: string; text: string | null } | null>(null);
  const historyBusy = useRef(false);
  const visibleSessionRef = useRef(rewindSessionId);
  visibleSessionRef.current = rewindSessionId;
  const [branchParent, setBranchParent] = useState<{ branchId: string; parentId: string } | null>(null);

  useEffect(() => {
    if (provider !== 'codex' || !rewindSessionId) return;
    const controller = new AbortController();
    void authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(rewindSessionId)}/history-branch`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((payload) => {
        if (!controller.signal.aborted && payload?.data?.parentSessionId) {
          setBranchParent({ branchId: rewindSessionId, parentId: payload.data.parentSessionId });
        }
      }).catch(() => {});
    return () => controller.abort();
  }, [provider, rewindSessionId]);

  function openCodexHistory(message: ChatMessage, edit: boolean) {
    if (!rewindSessionId || !message.sourceId?.startsWith('codex-turn-')) return;
    setCodexHistoryError(null);
    setCodexHistory({ sessionId: rewindSessionId, message, edit, requestId: crypto.randomUUID() });
    confirmedEdit.current = null;
  }

  async function confirmCodexHistory(editedText: string | null) {
    if (!codexHistory || historyBusy.current || !selectedProject) return;
    const { sessionId, message } = codexHistory;
    const last = confirmedEdit.current;
    const requestId = last && last.text !== editedText ? crypto.randomUUID() : last?.requestId ?? codexHistory.requestId;
    confirmedEdit.current = { requestId, text: editedText };
    historyBusy.current = true;
    setCodexHistoryBusy(true);
    setCodexHistoryError(null);
    try {
      const response = await authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/history-branch`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, messageId: message.sourceId, editedText }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.success) {
        setCodexHistoryError(payload?.error?.message ?? 'Не удалось создать ветку. Попробуйте снова.');
        return;
      }
      const { sessionId: branchId, title, draft } = payload.data;
      if (editedText === null) writeDraftInput(draftScopeFor(selectedProject.projectId, branchId), draft ?? (typeof message.content === 'string' ? message.content : ''));
      handleSessionEstablished(branchId, {
        provider: 'codex', project: selectedProject, summary: title,
        activate: visibleSessionRef.current === sessionId,
      });
      setCodexHistory(null);
    } catch {
      setCodexHistoryError('Связь прервалась. Повторите подтверждение, чтобы открыть ту же ветку.');
    } finally {
      historyBusy.current = false;
      setCodexHistoryBusy(false);
    }
  }

  const handleSelectComposerModel = useCallback(async (model: string) => {
    try {
      await selectComposerModel(model, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session model:', error);
    }
  }, [currentSessionId, selectComposerModel, selectedSession?.id]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [currentSessionId, provider, selectProviderEffort, selectedSession?.id]);

  const { plan, poll } = useMemo(() => currentRunTools(chatMessages), [chatMessages]);
  const conversationId = selectedSession?.id || currentSessionId || null;
  const sameConversation = conversationId && (!currentSessionId || currentSessionId === conversationId) && !showingPreview;
  const disk = useDiskWarning(isActive);
  const contextActions = useCodexContext(
    feedProvider === 'codex' && sameConversation && selectedProject ? conversationId : null,
    isProcessing || !isConnected, tokenBudget, setTokenBudget,
    (id, title, draft) => {
      if (!selectedProject) return;
      const scope = draftScopeFor(selectedProject.projectId, id);
      if (!readDraftInput(scope)) writeDraftInput(scope, draft);
      closeCommandModal();
      handleSessionEstablished(id, { provider: 'codex', project: selectedProject, summary: title,
        activate: isActive && visibleSessionRef.current === conversationId });
    },
  );
  const showPoll = feedProvider === 'codex' && sameConversation && poll && poll.key !== answeredPoll;
  // Mirrors ChatComposer's own visibility check so the message pane can
  // reserve enough bottom space to keep the floating status tab from
  // overlapping the last message.
  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);

  // Чем кончился последний ход — из слота стора (сервер: chat_subscribed
  // .lastRun / рассылка run_terminal). Пока идёт ход — плашки нет, её
  // место занимает индикатор работы.
  const outcomeSessionId = currentSessionId || selectedSession?.id || null;
  const runOutcome = !isProcessing && outcomeSessionId
    ? (sessionStore.getSessionSlot(outcomeSessionId)?.runOutcome ?? null)
    : null;

  const feedProviderLabel =
    feedProvider === 'cursor'
      ? t('messageTypes.cursor')
      : feedProvider === 'codex'
        ? t('messageTypes.codex')
        : feedProvider === 'gemini'
            ? t('messageTypes.gemini', { defaultValue: 'Gemini' })
            : feedProvider === 'opencode'
                ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
              : feedProvider === 'devin'
                ? t('messageTypes.devin', { defaultValue: 'Devin' })
              : t('messageTypes.claude');
  const selectedProviderLabel = feedProviderLabel;

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <div className="relative flex h-full min-h-0 flex-col">
        <ChatRequestBar
          scrollContainerRef={scrollContainerRef}
          messagesRevision={chatMessages.length}
        />
        {provider === 'codex' && branchParent && branchParent.branchId === rewindSessionId && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-4 py-1.5 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5"><GitBranch size={13} /> Ветка диалога</span>
            <button type="button" onClick={() => onNavigateToSession?.(branchParent.parentId)}
              className="rounded-md px-2 py-1 font-medium text-violet-700 hover:bg-accent dark:text-violet-300">Исходный чат</button>
          </div>
        )}
        {showingPreview && (
          <div role="status" className="pointer-events-none absolute inset-x-0 top-2 z-10 mx-auto w-fit rounded-full border border-border bg-background px-3 py-1 text-xs text-muted-foreground shadow-sm">
            Сохранённая копия · Проверяю обновления…
          </div>
        )}
        <ChatMessagesPane
          scrollContainerRef={scrollContainerRef}
          onWheel={handleUserScrollGesture}
          onTouchMove={handleUserScrollGesture}
          isLoadingSessionMessages={isLoadingSessionMessages}
          isProcessing={isProcessing}
          hasActivityIndicator={hasActivityIndicator}
          chatMessages={chatMessages}
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={feedProvider}
          setProvider={(nextProvider) => setProvider(nextProvider as Provider)}
          textareaRef={textareaRef}
          claudeModel={claudeModel}
          setClaudeModel={setClaudeModel}
          cursorModel={cursorModel}
          setCursorModel={setCursorModel}
          codexModel={codexModel}
          setCodexModel={setCodexModel}
          opencodeModel={opencodeModel}
          setOpenCodeModel={setOpenCodeModel}
          devinModel={devinModel}
          setDevinModel={setDevinModel}
          geminiModel={geminiModel}
          setGeminiModel={setGeminiModel}
          providerModelCatalog={providerModelCatalog}
          providerModelActions={providerModelActions}
          providerModelsLoading={providerModelsLoading}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
          onPromptBrainPick={setPendingBrainProvider}
          isLoadingMoreMessages={isLoadingMoreMessages}
          isHistorySyncing={isHistorySyncing}
          hasMoreMessages={hasMoreMessages}
          onLoadOlderMessages={loadOlderMessagesNow}
          topSentinelRef={setTopSentinel}
          historyLoadError={historyLoadError}
          historyLoadErrorKind={historyLoadErrorKind}
          onRetryHistoryLoad={retryHistoryLoad}
          transcriptMissing={transcriptMissing}
          totalMessages={totalMessages}
          loadAllMessages={loadAllMessages}
          sessionMessagesCount={chatMessages.length}
          visibleMessages={visibleMessages}
          allMessagesLoaded={allMessagesLoaded}
          isLoadingAllMessages={isLoadingAllMessages}
          createDiff={createDiff}
          onFileOpen={onFileOpen}
          onShowSettings={onShowSettings}
          onGrantToolPermission={handleGrantToolPermission}
          showRawParameters={showRawParameters}
          showThinking={showThinking}
          onRewindToMessage={(provider === 'claude' || provider === 'devin') && rewindSessionId ? handleRewindToMessage : undefined}
          onCodexHistory={provider === 'codex' && rewindSessionId ? openCodexHistory : undefined}
          selectedProject={selectedProject}
        />

        {codexHistory?.sessionId === rewindSessionId && codexHistory && (
          <CodexHistoryDialog key={codexHistory.requestId} edit={codexHistory.edit}
            original={typeof codexHistory.message.content === 'string' ? codexHistory.message.content : ''}
            busy={codexHistoryBusy} error={codexHistoryError} sourceRunning={isProcessing}
            onCancel={() => setCodexHistory(null)} onConfirm={(text) => void confirmCodexHistory(text)} />
        )}

        {rewindTarget && (
          <RewindConfirmDialog
            text={typeof rewindTarget.content === 'string' ? rewindTarget.content : ''}
            busy={rewindBusy}
            error={rewindError}
            onCancel={cancelRewind}
            onConfirm={confirmRewind}
          />
        )}

        {disk && (
          <div role={disk.critical ? 'alert' : 'status'} data-storage-warning
            className={`mx-auto mb-1 w-full max-w-[54.25rem] rounded-lg border px-3 py-2 text-xs leading-relaxed ${disk.critical
              ? 'border-red-500/40 bg-red-500/10 text-red-800 dark:text-red-300'
              : 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300'}`}>
            {disk.text}
          </div>
        )}
        {runOutcome && <RunOutcomeBanner outcome={runOutcome} codex={feedProvider === 'codex'}
          blocked={disk?.critical ? 'Дождитесь освобождения места.'
            : queuedDrafts.length ? 'Проверьте очередь сообщений.'
            : input || attachedFiles.length ? 'В поле ввода уже есть черновик.' : undefined}
          onPrepare={sameConversation && conversationId === outcomeSessionId ? () => {
            setInput('Продолжи прерванную задачу. Сначала проверь, что уже выполнено и что сохранилось. Не повторяй выполненные действия. Если результат операции неизвестен, проверь его до повторного запуска. Соблюдай ранее согласованные ограничения.');
            requestAnimationFrame(() => textareaRef.current?.focus());
          } : undefined} />}

        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className={`pointer-events-none absolute left-0 right-0 z-20 flex justify-center ${hasActivityIndicator ? '-top-20' : '-top-12'}`}>
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-[30px] w-[30px] touch-manipulation items-center justify-center rounded-full border border-primary/40 bg-card text-primary shadow-[0_0_0_1px_hsl(var(--primary)/0.08),0_0_12px_hsl(var(--primary)/0.24)] transition-all duration-200 hover:border-primary/60 hover:bg-accent hover:shadow-[0_0_0_1px_hsl(var(--primary)/0.12),0_0_16px_hsl(var(--primary)/0.34)] active:scale-95"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          )}

          <ChatComposer
          contextHint={contextActions?.running ? contextActions.notice : contextActions?.warning}
          modesKey={modeKey}
          fast={fastMode}
          onToggleFast={canFast ? () => setFastFor(fastMode ? null : modeKey) : undefined}
          deliveryText={delivery?.text}
          runPanel={sameConversation && !pendingPermissionRequests.length && (plan.length > 0 || showPoll) ? (
            <div className="mx-auto mb-1 max-h-[min(40dvh,24rem)] max-w-[54.25rem] space-y-1 overflow-y-auto overscroll-contain">
              <RunPlan key={conversationId} steps={plan} />
              {showPoll && poll && <RunQuestion key={conversationId + ':' + poll.key} poll={poll}
                pending={Boolean(delivery?.pending && delivery.poll === poll.key)} onSubmit={answerQuestion} />}
            </div>
          ) : null}
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          activity={activityWithConnection}
          isLoading={isProcessing}
          onAbortSession={handleAbortSession}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={(mode) => selectPermissionMode(mode as PermissionMode)}
          providerLabel={selectedProviderLabel}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          handoffStatus={handoffStatus}
          onStartHandoff={canHandoff ? startHandoff : undefined}
          onCompactHere={canHandoff ? compactHere : undefined}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          queuedDrafts={queuedDrafts}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          onSendNowQueuedDraft={supportsSteer ? sendNowQueuedDraft : undefined}
          onMoveQueuedDraft={moveQueuedDraft}
          onClearQueuedDrafts={clearQueuedDrafts}
          attachedFiles={attachedFiles}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          uploadingFiles={uploadingFiles}
          isUploadingAttachments={isUploadingAttachments}
          fileErrors={fileErrors}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          onVoiceTranscript={handleVoiceTranscript}
          voiceTarget={voiceTarget}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
          isMobileSidebarOpen={isMobileSidebarOpen}
        />
        </div>
      </div>

      <CommandResultModal
        contextActions={contextActions}
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        onSelectProviderModel={selectProviderModel}
      />
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
