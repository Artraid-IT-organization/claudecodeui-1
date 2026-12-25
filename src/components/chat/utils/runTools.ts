import type { ChatMessage } from '../types/types';

export type PlanStep = { text: string; state: 'done' | 'current' | 'waiting' };
export type PollQuestion = { title: string; options: string[] };
export type RunPoll = { key: string; questions: PollQuestion[] };

function record(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return {}; }
  }
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
}
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function readPlan(input: unknown): PlanStep[] {
  const data = record(input);
  const list = data.plan ?? data.items ?? data.todos;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item): PlanStep[] => {
    const row = record(item);
    const label = text(row.step ?? row.text ?? row.content);
    if (!label) return [];
    const done = row.completed === true || row.status === 'completed';
    const current = row.status === 'inProgress' || row.status === 'in_progress';
    return [{ text: label, state: done ? 'done' : current ? 'current' : 'waiting' }];
  });
}

// Only explicit checkboxes in a public note are evidence of progress.
function checklist(note: string): PlanStep[] {
  const lines = note.replace(/^```[^\n]*\n[\s\S]*?^```/gm, '').split(/\r?\n/);
  return lines.flatMap((line): PlanStep[] => {
    const match = /^\s*[-*+]\s+\[([xX -])\]\s+(.+?)\s*$/.exec(line);
    if (!match) return [];
    return [{ text: match[2], state: match[1] === '-' ? 'current' : match[1] === ' ' ? 'waiting' : 'done' }];
  });
}

function readQuestions(input: unknown): PollQuestion[] {
  const data = record(input);
  const list = data.questions ?? record(data.arguments).questions;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const row = record(item);
    const title = text(row.title ?? row.question);
    const options = Array.isArray(row.options)
      ? row.options.map((value) => text(value) || text(record(value).label)).filter(Boolean) : [];
    return title ? [{ title, options: [...new Set(options)] }] : [];
  });
}

// Legacy SDKs may render options in the progress note following the tool call.
// Never turn an arbitrary list in an assistant's answer into an actionable poll.
function legacyQuestion(note: string): PollQuestion[] {
  const lines = note.trim().split(/\r?\n/);
  const first = lines.findIndex((line) => /^\s*[-•*]\s+/.test(line));
  if (first <= 0 || !lines.slice(first).every((line) => /^\s*[-•*]\s+/.test(line))) return [];
  const title = lines.slice(0, first).join('\n').trim();
  const options = lines.slice(first).map((line) => line.replace(/^\s*[-•*]\s+/, '').trim());
  return title && options.length > 1 ? [{ title, options }] : [];
}

export function pollQuestions(input: unknown, note = ''): PollQuestion[] {
  const structured = readQuestions(input);
  return structured.length ? structured : legacyQuestion(note);
}

export function currentRunTools(messages: ChatMessage[], end = messages.length) {
  let plan: PlanStep[] = [];
  let poll: RunPoll | null = null;
  let note = '';
  for (let i = end - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.type === 'user') break;
    if (message.parentToolUseId) continue;
    if (message.isCommentary) {
      note = message.content ?? '';
      if (!plan.length && note.includes('[')) plan = checklist(note);
    }
    if (!message.isToolUse) continue;
    const name = String(message.toolName ?? '').split('.').pop();
    if (!plan.length && ['TodoList', 'TodoWrite', 'update_plan'].includes(name ?? '')) {
      plan = readPlan(message.toolInput);
    }
    if (!poll && name === 'request_user_input_async') {
      const questions = pollQuestions(message.toolInput, note);
      if (questions.length) poll = { key: String(message.toolId || message.id || message.timestamp), questions };
    }
    note = '';
    if (poll && plan.length) break;
  }
  return { plan, poll };
}
