import type { RunTerminalStatus } from '../../../../../shared/run-status.js';
import { readObjectRecord } from '@/shared/utils.js';

/** Shared by the live Codex runtime and survivor journal reader. A worker exit can corroborate a turn, but a zero exit alone only proves the stream closed. */
export function codexTerminalEvidence(value: unknown): Exclude<RunTerminalStatus, 'interrupted' | 'unknown'> | null {
  const event = readObjectRecord(value);
  if (!event) return null;

  if (event.type === 'worker.completed') {
    if (event.aborted === true) return 'aborted';
    return typeof event.exitCode === 'number' && event.exitCode !== 0 ? 'failed' : null;
  }
  if (event.type === 'turn.aborted') return 'aborted';
  if (event.type === 'turn.failed' || event.type === 'worker.error') return 'failed';
  if (
    event.type === 'turn.completed'
    || event.type === 'result'
    || event.kind === 'result'
    || readObjectRecord(event.msg)?.type === 'task_complete'
  ) return 'completed';
  return null;
}
