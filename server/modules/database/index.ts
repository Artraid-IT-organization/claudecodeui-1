export { scheduleBackupMaintenance } from './backup-maintenance.js';
export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
// chatGroupsDb: used by Providers (группировка чатов по словам) and WebSocket (session_upserted несёт группу).
export { chatGroupsDb } from '@/modules/database/repositories/chat-groups.js';
// chatMessageQueueDb: used by WebSocket to keep the chat message queue server-side (survives restarts, dispatched without an open tab).
export { chatMessageQueueDb, type StoredQueuedChatMessage } from '@/modules/database/repositories/chat-message-queue.js';
// chatRunsDb: журнал ходов — терминальный исход каждого хода на диске (WebSocket: реестр, подписка; server/index.ts: сверка при старте).
export { chatRunsDb, type StoredChatRun, type StoredRunPendingMessage } from '@/modules/database/repositories/chat-runs.js';
export { chatMessagesDb, type StoredChatMessage } from '@/modules/database/repositories/chat-messages.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { invitesDb } from '@/modules/database/repositories/invites.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
export { devinConnectionsDb, type DevinConnectionRow, type DevinConnectionHealth } from '@/modules/database/repositories/devin-connections.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
export { promptPresetsDb } from '@/modules/database/repositories/prompt-presets.js';
export { messageFeedbackDb } from '@/modules/database/repositories/message-feedback.js';
export type { MessageFeedbackRow, MessageFeedbackUpsert } from '@/modules/database/repositories/message-feedback.js';
export { userDb } from '@/modules/database/repositories/users.js';
export { voiceTranscriptsDb } from '@/modules/database/repositories/voice-transcripts.js';
export type { StoredVoiceTranscript, VoiceTranscriptTarget } from '@/modules/database/repositories/voice-transcripts.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
