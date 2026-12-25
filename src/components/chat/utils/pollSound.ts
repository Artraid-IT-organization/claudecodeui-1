import type { NormalizedMessage } from '../../../stores/useSessionStore';
import { pollQuestions } from './runTools';

const storageKey = 'codex.pollSounds.v1';
const recent = new Set<string>();
let restored = false;

// Only live events enter here. Reopening transcript history or rendering a
// question again (e.g. after a permission dialog) must not replay its sound.
export function claimPollSound(
  event: NormalizedMessage,
  previous: NormalizedMessage[],
  runStartedAt?: number | null,
): boolean {
  if (event.provider !== 'codex' || event.parentToolUseId || !event.sessionId) return false;
  let tool = event;
  let note = '';
  if (event.isCommentary && event.content) {
    // Older workers send the options separately after an empty tool marker.
    for (let i = previous.length - 1; i >= 0; i--) {
      const row = previous[i];
      if (row.parentToolUseId) continue;
      if (row.role === 'user' || row.isCommentary) return false;
      if (row.kind === 'tool_use') {
        tool = row;
        note = event.content;
        break;
      }
    }
  }
  if (tool.kind !== 'tool_use' || tool.toolName?.split('.').pop() !== 'request_user_input_async') return false;
  if (note && pollQuestions(tool.toolInput).length) return false;
  if (!pollQuestions(tool.toolInput, note).length) return false;

  // The server replays live events after reload. Retain only opaque IDs in
  // this tab, never the questions or answers. Storage may be unavailable.
  const key = JSON.stringify([event.sessionId, runStartedAt, tool.toolId || tool.id || tool.timestamp]);
  if (!restored) {
    restored = true;
    try {
      const stored = JSON.parse(sessionStorage.getItem(storageKey) || '[]');
      if (Array.isArray(stored)) {
        for (const id of stored.slice(-128)) if (typeof id === 'string') recent.add(id);
      }
    } catch { /* Keep in-memory deduplication. */ }
  }
  if (recent.has(key)) return false;
  recent.add(key);
  if (recent.size > 128) recent.delete(recent.values().next().value!);
  try { sessionStorage.setItem(storageKey, JSON.stringify([...recent])); } catch { /* Storage blocked. */ }
  return true;
}
