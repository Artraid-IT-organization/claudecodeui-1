import { compactMonitor } from './codex-compact-monitor.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry, dispatchChatQueues } from '@/modules/websocket/index.js';
import { getRequestRuntimeContext } from '@/shared/request-context.js';
import { getWebUserWorkspaceRoot } from '@/shared/web-user-paths.js';
import {
  AppError, isCodexAllowedForWebUser, isPlatformOwnerWebUser, OPEN_REGISTRATION,
  readObjectRecord, resolveScopedWorkingDirectory,
} from '@/shared/utils.js';
import { withCodexAppServer } from './codex-account-limits.service.js';

type Action = 'compact' | 'handoff';
type Job = {
  requestId: string;
  action: Action;
  status: 'running' | 'done' | 'failed';
  error?: string;
  before?: number;
  after?: number;
  total?: number;
  draft?: string;
  title?: string;
  newSessionId?: string;
};
const jobs = new Map<string, Job>();

function sourceChat(sessionId: string) {
  const source = sessionsDb.getSessionById(sessionId);
  const user = getRequestRuntimeContext()?.userId;
  if (!source || source.provider !== 'codex' || !isCodexAllowedForWebUser(user)) {
    throw new AppError('Чат Codex не найден.', { statusCode: 404 });
  }
  const root = OPEN_REGISTRATION && !isPlatformOwnerWebUser(Number(user))
    ? getWebUserWorkspaceRoot(Number(user)) : null;
  const cwd = resolveScopedWorkingDirectory(source.project_path, root);
  if (!source.project_path || !cwd || (root && cwd !== path.resolve(source.project_path))) {
    throw new AppError('Нет доступа к папке чата.', { statusCode: 403 });
  }
  return { source, cwd, key: JSON.stringify([user, sessionId, source.provider_session_id]) };
}

export function contextJob(sessionId: string) {
  return jobs.get(sourceChat(sessionId).key) ?? null;
}

const prompt = 'ВЫЖИМКА для переноса в новый чат. Ответь только текстом на русском до 1500 слов. Не используй инструменты. Сохрани цель, ограничения, решения, проверенные результаты, файлы, незавершённые задачи и следующий шаг. Не включай секреты и персональные данные. Отдели прежние поручения от текущих.';

async function runContext(action: Action, threadId: string, cwd: string, source: ReturnType<typeof sourceChat>['source']) {
  const monitor = compactMonitor(threadId);
  return withCodexAppServer('codexcontext', async (call) => {
    const resumed = await call('thread/resume', { threadId, cwd, excludeTurns: true, approvalPolicy: 'never' });
    if (readObjectRecord(resumed.thread)?.id !== threadId) throw new Error('Thread mismatch');
    const turns = await call('thread/turns/list', { threadId, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 });
    const head = Array.isArray(turns.data) && readObjectRecord(turns.data[0]);
    if (!head || !head.id || head.status === 'inProgress') throw new Error('Thread unavailable');
    if (action === 'compact') {
      monitor.start();
      await call('thread/compact/start', { threadId });
      await monitor.done;
      return monitor.counts();
    }

    const result = await call('thread/sample', { threadId, expectedTurnId: head.id, prompt, disableMcp: true });
    if (result.sourceTurnId !== head.id || typeof result.text !== 'string' || !result.text.trim()) {
      throw new Error('No summary');
    }
    const newSessionId = randomUUID();
    const title = 'Продолжение · ' + (source.custom_name || 'Codex').replace(/^Продолжение · /, '');
    getConnection().transaction(() => {
      sessionsDb.createAppSession(newSessionId, 'codex', cwd, title);
      if (source.server_scope) sessionsDb.setSessionServerScope(newSessionId, source.server_scope);
      if (source.model) sessionsDb.setSessionModel(newSessionId, source.model);
      if (source.effort) sessionsDb.setSessionEffort(newSessionId, source.effort);
    })();
    return { newSessionId, title, draft: 'Выжимка предыдущего чата для справки\n\n' + result.text.trim() + '\n\n' };
  }, { timeoutMs: 300_000, onNote: monitor.onNote, onFailure: monitor.onFailure });
}

export function startContextJob(sessionId: string, action: Action, requestId: string) {
  const { source, key, cwd } = sourceChat(sessionId);
  const previous = jobs.get(key);
  if (previous?.requestId === requestId) return previous;
  if (previous?.status === 'running') throw new AppError('В этом чате уже идёт работа с контекстом.', { statusCode: 409 });
  if (!source.provider_session_id) throw new AppError('Сначала дождитесь первого ответа Codex.', { statusCode: 409 });
  const release = chatRunRegistry.reserveContext(sessionId);
  if (!release) throw new AppError('Дождитесь завершения текущей задачи.', { statusCode: 409 });
  const job: Job = { requestId, action, status: 'running' };
  jobs.set(key, job);
  void runContext(action, source.provider_session_id, cwd, source).then(
    (result) => Object.assign(job, result, { status: 'done' }),
    () => {
      job.status = 'failed';
      job.error = action === 'compact' ? 'Codex не подтвердил сжатие. Проверьте расход перед повтором.' : 'Не удалось подготовить выжимку. Попробуйте ещё раз.';
    },
  ).finally(() => {
    release();
    setTimeout(() => { if (jobs.get(key) === job) jobs.delete(key); }, 15 * 60_000).unref();
    dispatchChatQueues();
  });
  return job;
}
