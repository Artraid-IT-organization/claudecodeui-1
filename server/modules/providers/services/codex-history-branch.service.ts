import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { getRequestRuntimeContext } from '@/shared/request-context.js';
import { getWebUserWorkspaceRoot } from '@/shared/web-user-paths.js';
import {
  AppError, isCodexAllowedForWebUser, isPlatformOwnerWebUser, OPEN_REGISTRATION, resolveScopedWorkingDirectory,
} from '@/shared/utils.js';
import { CodexSessionsProvider } from '../list/codex/codex-sessions.provider.js';
import { codexHome, withCodexAppServer } from './codex-account-limits.service.js';

type BranchInput = { sessionId: string; requestId: string; messageId: string; editedText: string | null };
type Attachment = { path?: string; name?: string; data?: string; mimeType?: string };
type BranchResult = { sessionId: string; title: string; draft: string | null };
type NativeTurn = { id: string; status: string };

const inFlight = new Set<string>();

function unavailable() {
  return new AppError('Codex не подтвердил точку разветвления. Обновите историю и попробуйте снова.', {
    statusCode: 409, code: 'CODEX_BRANCH_UNAVAILABLE',
  });
}

/** Providers create an independent Codex chat at a verified native turn boundary. */
export async function branchCodexHistory(input: BranchInput): Promise<BranchResult> {
  const { sessionId, requestId, messageId, editedText } = input;
  const source = sessionsDb.getSessionById(sessionId);
  const userId = getRequestRuntimeContext()?.userId;
  const numericUser = Number(userId ?? NaN);
  if (!source || source.provider !== 'codex' || !isCodexAllowedForWebUser(userId)) {
    throw new AppError('Диалог Codex не найден.', { statusCode: 404 });
  }
  const scopeRoot = OPEN_REGISTRATION && !isPlatformOwnerWebUser(numericUser)
    ? getWebUserWorkspaceRoot(numericUser) : null;
  const cwd = resolveScopedWorkingDirectory(source.project_path, scopeRoot);
  if (!source.project_path || !cwd || (scopeRoot && cwd !== path.resolve(source.project_path))) {
    throw new AppError('Папка диалога вне вашего рабочего пространства.', { statusCode: 403 });
  }
  const title = `Ветка · ${source.custom_name?.replace(/^Ветка · /, '') || 'Codex'}`;
  const requestHash = createHash('sha256').update(JSON.stringify([sessionId, messageId, editedText, userId])).digest('hex');
  const existing = sessionsDb.getCodexBranch(requestId);
  if (existing?.request_hash === requestHash && sessionsDb.getSessionById(requestId)) {
    return { sessionId: requestId, title, draft: null };
  }
  if (existing || sessionsDb.getSessionById(requestId) || inFlight.has(requestId)) {
    throw new AppError('Операция уже выполняется или идентификатор занят.', { statusCode: 409 });
  }
  if (!source.provider_session_id || !source.jsonl_path) throw unavailable();
  if (editedText !== null && chatRunRegistry.isProcessing(sessionId)) {
    throw new AppError('Остановите текущий ход или дождитесь его завершения перед отправкой правки.', { statusCode: 409 });
  }

  inFlight.add(requestId);
  try {
    const history = await new CodexSessionsProvider().fetchHistory(sessionId);
    const targetIndex = history.messages.findIndex((entry) => entry.id === messageId && entry.role === 'user');
    if (targetIndex === -1) throw unavailable();
    const target = history.messages[targetIndex];
    const targetTurn = messageId.slice('codex-turn-'.length);
    const originalAttachments = [...(target.images as Attachment[] ?? []), ...(target.files as Attachment[] ?? [])];
    const attachments = originalAttachments.filter((attachment) => Boolean(attachment.path));
    if (editedText !== null && attachments.length !== originalAttachments.length) {
      throw new AppError('Это сообщение содержит встроенные вложения. Создайте ветку и приложите их заново.', { statusCode: 409 });
    }
    const fork = await withCodexAppServer('codexfork', async (call) => {
      const threadId = source.provider_session_id as string;
      let cursor: string | null = null;
      let found = false;
      let previous: NativeTurn | undefined;
      do {
        const page = await call('thread/turns/list', { threadId, cursor, sortDirection: 'desc', itemsView: 'notLoaded', limit: 100 });
        const turns = page.data as NativeTurn[] | undefined;
        for (const turn of turns ?? []) {
          if (found) { previous = turn; break; }
          if (turn.id === targetTurn) found = true;
        }
        cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
      } while (cursor && !previous);
      if (!found || previous?.status === 'inProgress') throw unavailable();
      if (!previous) return null;

      const result = await call('thread/fork', { threadId, lastTurnId: previous.id, excludeTurns: true, cwd });
      const thread = result.thread as { id?: string; path?: string | null } | undefined;
      if (!thread?.id || thread.id === threadId || !thread.path) throw unavailable();
      const [rollout, home] = await Promise.all([realpath(thread.path), realpath(codexHome())]);
      if (!rollout.startsWith(path.join(home, 'sessions') + path.sep)) throw unavailable();
      const head = await call('thread/turns/list', { threadId: thread.id, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 });
      if ((head.data as NativeTurn[] | undefined)?.[0]?.id !== previous.id) throw unavailable();
      return { id: thread.id, rollout };
    }).catch((error: unknown) => {
      if (error instanceof AppError) throw error;
      console.warn('[Codex] Не удалось создать ветку истории:', error instanceof Error ? error.message : String(error));
      throw unavailable();
    });

    getConnection().transaction(() => {
      sessionsDb.createAppSession(requestId, 'codex', cwd, title);
      const inherited = fork ? history.messages.slice(0, targetIndex).filter(({ id }) => !id.startsWith('stored_')) : [];
      sessionsDb.saveCodexBranch(requestId, sessionId, targetTurn, requestHash, JSON.stringify(attachments), JSON.stringify(inherited));
      if (source.server_scope) sessionsDb.setSessionServerScope(requestId, source.server_scope);
      if (source.model) sessionsDb.setSessionModel(requestId, source.model);
      if (source.effort) sessionsDb.setSessionEffort(requestId, source.effort);
      if (fork) {
        sessionsDb.assignProviderSessionId(requestId, fork.id);
        sessionsDb.setJsonlPathIfMissing(requestId, fork.rollout);
      }
      if (editedText !== null) sessionsDb.setPendingFirstMessage(requestId, editedText);
    })();
    return { sessionId: requestId, title, draft: editedText === null ? target.content ?? null : null };
  } finally {
    inFlight.delete(requestId);
  }
}
