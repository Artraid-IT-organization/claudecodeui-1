/** Persisted and broadcast outcomes. Unknown means there is no evidence for retry or success. */
export type RunTerminalStatus = 'completed' | 'failed' | 'aborted' | 'interrupted' | 'unknown';

export function isRunTerminalStatus(value: unknown): value is RunTerminalStatus {
  return value === 'completed' || value === 'failed' || value === 'aborted' || value === 'interrupted' || value === 'unknown';
}
