// providerRegistry: used by server/index.ts to reach provider runtimes for
// survivor reattach (Devin supervisor links after a service restart).
export { providerRegistry } from './provider.registry.js';

export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';
// Survivor status: prevents a second run while a detached Claude/Codex process
// from the previous web-server generation still owns the chat.
export {
  getSurvivorPhase,
  getSurvivorProvider,
  hasCompletedCodexJournal,
  isRecordedAgentAlive,
  isSurvivorRunning,
  listSurvivors,
  stopRecordedAgents,
  stopSurvivor,
} from './list/claude/survivor-runs.js';
export { getLiveLimits, recordRateLimitEvent } from './services/usage-limits.store.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// clampDevinModelForUser: модуль websocket приводит выбор модели Devin к
// разрешённому пользователю перед запуском хода (chat-websocket.service).
export { clampDevinModelForUser } from './services/devin-model-policy.js';
// resolvePinnedProjectBrain/clampProjectProviderModel: создание сессии
// наследует последний мозг привязанной папки, websocket приводит модель
// claude-чата вкладки к допустимой при отправке.
export {
  resolvePinnedProjectBrain,
  clampProjectProviderModel,
  resolvePinnedSessionProvider,
} from './services/project-provider-policy.js';
// describeDevinFailureForUser: причина сбоя хода Devin словами человека —
// журнал chat_runs и плашка в ленте (chat-websocket.service).
export { describeDevinFailureForUser } from './services/devin-connections.service.js';

// sessionsService: модуль обновлений (updates) создаёт через него чат-разбор.
// resolveEffectiveProvider: the websocket gateway asks it before every run —
// a guest without Claude access is silently served by the corporate Devin.
export { sessionsService, resolveEffectiveProvider } from './services/sessions.service.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';
export { broadcastSessionUpserted } from './services/sessions-watcher.service.js';
export { autoGroupProjectSessions } from './services/session-auto-group.service.js';
export { startSessionActivitySync, stopSessionActivitySync } from './services/session-activity-sync.service.js';

// readCodexAccountLimits: used by the user module for the Codex account row and its limits.
export { readCodexAccountLimits } from './services/codex-account-limits.service.js';

// readDevinAccountLimits: used by the user module for the Devin account row and its daily/weekly quota.
export { readDevinAccountLimits } from './services/devin-account-limits.service.js';
// readDevinAccount: used by the user module for the Devin account row in the account menu.
// Вход во второй аккаунт Devin из чата (кнопка «Добавить аккаунт»).
// codexHome / resolveCodexBinary: handoff module writes a Codex-bound brief with Codex itself.
export { codexHome, resolveCodexBinary } from './services/codex-account-limits.service.js';

// Потребитель: `handoff` — «Продолжить в новом чате» выгружает беседу Devin
// построчным файлом формата переписки Claude и скрывает служебные беседы
// разового вызова `devin -p`. askDevinOnce — тот же разовый вызов для
// выжимки переноса (имена чатов Devin им пишет сам синхронизатор).
export { exportDevinTranscript } from './list/devin/devin-transcript.js';
export { hideDevinSessionsInDirectory } from './list/devin/devin-chain.js';
export { askDevinOnce } from './list/devin/devin-model.js';
export { readAccountUsage, resetCodexUsage } from './services/account-usage.service.js';

// Applied by WebSocket dispatch so the runtime acknowledges the same permissions as the composer.
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
