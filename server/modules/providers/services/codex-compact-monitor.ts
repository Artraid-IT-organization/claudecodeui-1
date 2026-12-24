import { readObjectRecord } from '@/shared/utils.js';

// The empty RPC response only acknowledges scheduling. Require completion
// of the compaction item and of the same native turn before reporting success.
export function compactMonitor(threadId: string) {
  let turnId = '';
  let compacted = false;
  let started = false;
  let before: number | undefined;
  let after: number | undefined;
  let total: number | undefined;
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  void done.catch(() => {});
  return {
    start() { started = true; },
    done,
    counts: () => ({ before, after, total }),
    onFailure: reject,
    onNote(method: string, params: Record<string, unknown>) {
      if (params.threadId !== threadId) return;
      const turn = readObjectRecord(params.turn);
      if (method === 'thread/tokenUsage/updated') {
        const usage = readObjectRecord(params.tokenUsage);
        const used = Number(readObjectRecord(usage?.last)?.totalTokens);
        const window = Number(usage?.modelContextWindow);
        if (Number.isFinite(window) && window > 0) total = window;
        if (!Number.isFinite(used) || used <= 0) return;
        if (!started) before = used;
        else if (turnId && params.turnId === turnId) after = used;
      }
      if (!started) return;
      if (method === 'turn/started' && !turnId && typeof turn?.id === 'string') turnId = turn.id;
      if (!turnId) return;
      if (method === 'item/completed' && params.turnId === turnId &&
          readObjectRecord(params.item)?.type === 'contextCompaction') compacted = true;
      if (method === 'turn/completed' && turn?.id === turnId) {
        if (compacted && turn.status === 'completed') resolve();
        else reject(new Error('Compaction not confirmed'));
      }
    },
  };
}
