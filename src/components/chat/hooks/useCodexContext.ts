import { useEffect, useRef, useState } from 'react';
import { authenticatedFetch } from '../../../utils/api';
import { safeLocalStorage } from '../utils/chatStorage';

type Action = 'compact' | 'handoff';
type Job = {
  requestId: string;
  action: Action;
  status: 'running' | 'failed' | 'done';
  error?: string;
  before?: number;
  after?: number;
  total?: number;
  draft?: string;
  title?: string;
  newSessionId?: string;
};
type Pending = { sessionId: string; action: Action; requestId: string; post: boolean };
const storageKey = (sid: string) => 'codex-context:' + sid;
const count = (value?: number) => value?.toLocaleString('ru-RU');

export function contextNotice(job: Job | null) {
  if (!job) return '';
  if (job.error) return job.error;
  if (job.status === 'running') return job.action === 'compact' ? 'Сжимаю контекст…' : 'Готовлю выжимку…';
  if (job.action === 'handoff') return 'Выжимка готова';
  return job.before && job.after
    ? 'Контекст после сжатия · ' + count(job.before) + ' → ' + count(job.after) + ' токенов'
    : 'Контекст сжат. Точный расход обновится после следующего ответа.';
}

export function useCodexContext(
  sessionId: string | null, busy: boolean, budget: Record<string, unknown> | null,
  update: (usage: Record<string, unknown>) => void,
  open: (id: string, title: string, draft: string) => void,
) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [result, setResult] = useState<{ sessionId: string; job: Job } | null>(null);
  const latest = useRef({ update, open, budget });
  latest.current = { update, open, budget };
  const active = pending?.sessionId === sessionId;
  const job = result?.sessionId === sessionId ? result.job : null;
  useEffect(() => {
    setResult(null);
    const saved = sessionId && safeLocalStorage.getItem(storageKey(sessionId));
    const [action, requestId] = (saved || '').split(':');
    setPending(sessionId && requestId && (action === 'compact' || action === 'handoff')
      ? { sessionId, action, requestId, post: false } : null);
  }, [sessionId]);

  useEffect(() => {
    if (!pending || !sessionId || pending.sessionId !== sessionId) return;
    let cancelled = false;
    let timer: number;
    let failures = 0;
    const poll = async (post: boolean) => {
      let next: Job;
      try {
        const response = await authenticatedFetch('/api/providers/sessions/' + encodeURIComponent(sessionId) + '/codex-context', post ? {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: pending.action, requestId: pending.requestId }),
        } : undefined);
        const body = await response.json();
        if (cancelled) return;
        if (response.status >= 500) throw new Error();
        if (!response.ok || body?.data?.requestId !== pending.requestId) {
          next = { ...pending, status: 'failed', error: body?.error?.message || 'Результат не подтверждён. Обновите чат и проверьте расход.' };
        } else {
          next = body.data;
          failures = 0;
        }
      } catch {
        if (cancelled) return;
        if (++failures < 6) {
          timer = window.setTimeout(() => void poll(false), 3000);
          return;
        }
        next = { ...pending, status: 'failed', error: 'Связь прервалась. Обновите страницу для проверки.' };
      }
      if (next.status === 'running') {
        timer = window.setTimeout(() => void poll(false), 1400);
        return;
      }
      if (!failures && safeLocalStorage.getItem(storageKey(sessionId)) === pending.action + ':' + pending.requestId) {
        safeLocalStorage.removeItem(storageKey(sessionId));
      }
      setResult({ sessionId, job: next });
      setPending(null);
      if (next.status !== 'done') return;
      if (next.after) latest.current.update({
        ...latest.current.budget, used: next.after, total: next.total ?? latest.current.budget?.total,
        contextEstimated: !next.total, contextWindow: next.total,
      });
      if (next.newSessionId && next.title && next.draft) latest.current.open(next.newSessionId, next.title, next.draft);
    };
    void poll(pending.post);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [pending, sessionId]);

  function start(action: Action) {
    if (!sessionId || busy || active) return;
    const requestId = crypto.randomUUID();
    safeLocalStorage.setItem(storageKey(sessionId), action + ':' + requestId);
    setResult(null);
    setPending({ sessionId, action, requestId, post: true });
  }
  const used = Number(budget?.used);
  const total = Number(budget?.contextWindow ?? budget?.total);
  const warning = !budget?.contextEstimated && total > 0 && used >= total * 0.8
    ? 'Контекст заполнен на ' + Math.min(100, Math.round(used / total * 100)) + '%' : '';
  return sessionId ? {
    start, busy, running: active, used, total, warning,
    notice: contextNotice(active ? { ...pending, status: 'running' } : job),
    failed: job?.status === 'failed',
  } : undefined;
}
export type ContextActions = ReturnType<typeof useCodexContext>;
