import fsSync from 'node:fs';
import readline from 'node:readline';

import { chatMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { classifyCodexError } from '@/modules/providers/list/codex/codex-errors.js';
import { parseFilesInputTag, toImageAttachments } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  createNormalizedMessage,
  generateMessageId,
  readCodexContextTokenUsage,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';

const PROVIDER = 'codex';

type CodexHistoryResult = {
  messages: AnyRecord[];
  tokenUsage?: AnyRecord | null;
};

const transcriptReads = new Map<string, { signature: string; bytes: number; read: Promise<CodexHistoryResult> }>();
const MAX_CACHED_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_SINGLE_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_TRANSCRIPTS = 32;

async function loadCodexTranscript(sessionId: string): Promise<CodexHistoryResult> {
  const transcript = sessionsDb.getSessionById(sessionId)?.jsonl_path;
  if (!transcript) return { messages: [] };

  const file = await fsSync.promises.stat(transcript);
  const signature = JSON.stringify([transcript, file.ino, file.size, file.mtimeMs, file.ctimeMs]);
  const cached = transcriptReads.get(sessionId);
  transcriptReads.delete(sessionId);
  if (cached?.signature === signature) {
    transcriptReads.set(sessionId, cached);
    return cached.read;
  }

  const read = getCodexSessionMessages(sessionId, transcript);
  const entry = { signature, bytes: file.size, read };
  transcriptReads.set(sessionId, entry);
  const remove = () => {
    if (transcriptReads.get(sessionId) === entry) transcriptReads.delete(sessionId);
  };
  void read.then(() => {
    if (file.size > MAX_CACHED_SINGLE_TRANSCRIPT_BYTES) remove();
  }, remove);
  let bytes = Array.from(transcriptReads.values()).reduce((sum, value) => sum + value.bytes, 0);
  for (const [key, value] of transcriptReads) {
    if (transcriptReads.size <= MAX_CACHED_TRANSCRIPTS && bytes <= MAX_CACHED_TRANSCRIPT_BYTES) break;
    if (key === sessionId) break;
    transcriptReads.delete(key);
    bytes -= value.bytes;
  }
  return read;
}

function isVisibleCodexUserMessage(payload: AnyRecord | null | undefined): boolean {
  if (!payload || payload.type !== 'user_message') {
    return false;
  }

  if (payload.kind && payload.kind !== 'plain') {
    return false;
  }

  return typeof payload.message === 'string' && (
    payload.message.trim().length > 0
    || (Array.isArray(payload.images) && payload.images.length > 0)
    || (Array.isArray(payload.local_images) && payload.local_images.length > 0)
  );
}

/**
 * Маркеры служебных вставок, которые Codex кладёт в rollout как
 * `response_item{message, role:'user'}` рядом с настоящим промптом.
 * С SDK 0.172 события `user_message` больше нет — промпт существует
 * только в такой записи, и отличить его от инъекций можно только по
 * началу текста (проверено на живых rollout 0.146/0.172).
 */
const CODEX_INJECTED_USER_PREFIXES = [
  '<environment_context',
  '# AGENTS.md instructions',
  '<user_instructions',
  '<INSTRUCTIONS',
  '<skills_instructions',
  '>>> ',
  'The active permission profile',
  'Assess the exact planned action',
  'Host notice:',
  'The following is the Codex agent history',
  'Reviewed Codex session id:',
  '<no retained transcript',
  'The Codex agent has requested',
] as const;

function isCodexInjectedUserText(text: string): boolean {
  const trimmed = text.trimStart();
  return CODEX_INJECTED_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * Извлекает видимый человеку текст из `response_item{message, role:'user'}`.
 * Служебные части (env_context, инструкции, служебные маркеры транскрипта)
 * вырезаются; если после фильтрации ничего не осталось — это не сообщение.
 * Возвращает null для полностью служебной записи.
 */
function extractCodexVisibleUserText(content: unknown): string | null {
  if (!Array.isArray(content)) {
    const text = typeof content === 'string' ? content : '';
    return text.trim() && !isCodexInjectedUserText(text) ? text : null;
  }

  const parts: string[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const record = readObjectRecord(content[index]);
    if (record?.type !== 'input_text' || typeof record.text !== 'string') continue;
    // The CLI emits these triples for local images. Only remove a wrapper
    // with a real adjacent image block and its matching closing part.
    const image = readObjectRecord(content[index + 1]);
    const closing = readObjectRecord(content[index + 2]);
    if (
      /^<image name=\[Image #\d+\] path=[^\n]+>$/u.test(record.text.trim())
      && (image?.type === 'input_image' || image?.type === 'local_image')
      && closing?.type === 'input_text' && typeof closing.text === 'string' && closing.text.trim() === '</image>'
    ) {
      index += 2;
      continue;
    }
    if (!isCodexInjectedUserText(record.text)) parts.push(record.text);
  }

  const text = parts.join('\n').trim();
  return text ? parts.join('\n') : null;
}

/**
 * Изображения из `response_item{message, role:'user'}` нового формата:
 * части `input_image`/`local_image` с путями на диск.
 */
function extractCodexResponseItemUserImages(
  content: unknown,
): Array<{ path?: string; data?: string }> | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const attachments: Array<{ path?: string; data?: string }> = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as AnyRecord;
    if (record.type !== 'input_image' && record.type !== 'local_image') {
      continue;
    }
    const candidate = typeof record.path === 'string'
      ? record.path
      : typeof record.image_url === 'string'
        ? record.image_url
        : '';
    if (!candidate.trim()) {
      continue;
    }
    if (candidate.startsWith('data:')) {
      attachments.push({ data: candidate });
    } else {
      attachments.push(...toImageAttachments([candidate]));
    }
  }
  return attachments.length > 0 ? attachments : undefined;
}

/**
 * Окно дедупликации старого и нового представления промпта: в rollout SDK
 * до ~0.16x промпт записан И как `event_msg/user_message`, И как
 * `response_item{message,user}` с почти одинаковой меткой. Совпадение
 * текста в пределах минуты — копия, а не повторная отправка.
 */
const CODEX_USER_MESSAGE_DEDUPE_MS = 60_000;

/**
 * Reads the image attachments Codex records on `user_message` events.
 * Turns sent with `local_image` input items land in `local_images` as file
 * paths (verified against real rollout JSONL); the `images` array can carry
 * base64 data URLs, which are passed through as inline `data` attachments so
 * the UI can preview them without a file lookup.
 *
 * Exported for tests.
 */
export function extractCodexUserImages(
  payload: AnyRecord | null | undefined,
): Array<{ path?: string; data?: string }> | undefined {
  if (!payload) {
    return undefined;
  }

  const candidates = [
    ...(Array.isArray(payload.local_images) ? payload.local_images : []),
    ...(Array.isArray(payload.images) ? payload.images : []),
  ];

  const attachments: Array<{ path?: string; data?: string }> = [];
  for (const entry of candidates) {
    if (typeof entry !== 'string' || !entry.trim()) {
      continue;
    }
    if (entry.startsWith('data:')) {
      attachments.push({ data: entry });
    } else {
      attachments.push(...toImageAttachments([entry]));
    }
  }

  return attachments.length > 0 ? attachments : undefined;
}

function extractCodexTextContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : '';
  }

  return content
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return '';
      }

      const record = item as AnyRecord;
      if (
        (record.type === 'input_text' || record.type === 'output_text' || record.type === 'text')
        && typeof record.text === 'string'
      ) {
        return record.text;
      }

      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractCodexToolOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }

  if (!Array.isArray(output)) {
    return output == null ? '' : JSON.stringify(output);
  }

  return output
    .map((item) => {
      const record = readObjectRecord(item);
      return typeof record?.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('');
}

function readRunningExecOutput(output: string): { cellId: string; content: string } | null {
  const runningCell = /Script running with cell ID\s+(\S+)/i.exec(output);
  if (!runningCell) {
    return null;
  }

  const outputMarker = /\r?\nOutput:\r?\n/i.exec(output);
  return {
    cellId: runningCell[1],
    content: outputMarker ? output.slice((outputMarker.index || 0) + outputMarker[0].length) : '',
  };
}

function decodeJavaScriptStringLiteral(literal: string): string {
  if (literal.startsWith('"')) {
    try {
      return JSON.parse(literal) as string;
    } catch {
      return literal.slice(1, -1);
    }
  }

  return literal
    .slice(1, -1)
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([\\'`])/g, '$1');
}

function extractNestedCodexCommands(source: string): string[] {
  const commands: string[] = [];
  const commandPattern = /(?:["']command["']|\bcommand)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;
  for (const match of source.matchAll(commandPattern)) {
    commands.push(decodeJavaScriptStringLiteral(match[1]));
  }

  if (commands.length === 0) {
    const arrayPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([\s\S]*?)\]\s*;/g;
    const stringPattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g;

    for (const arrayMatch of source.matchAll(arrayPattern)) {
      const arrayName = arrayMatch[1];
      if (!new RegExp(`\\b${arrayName}\\.map\\s*\\(`).test(source)) {
        continue;
      }
      for (const stringMatch of arrayMatch[2].matchAll(stringPattern)) {
        commands.push(decodeJavaScriptStringLiteral(stringMatch[1]));
      }
    }
  }

  return commands;
}

/**
 * Newer Codex rollouts persist the orchestration wrapper (`exec`) instead of
 * the nested tool name. Recover the useful UI-level operation so history does
 * not degrade into rows labelled only "exec / Parameters".
 */
function translateCodexExecInput(input: unknown): { toolName: string; toolInput: string } | null {
  const source = typeof input === 'string' ? input : String(input || '');
  if (/\btools\.(?:shell_command|exec_command)\s*\(/.test(source)) {
    const commands = extractNestedCodexCommands(source);
    if (commands.length > 0) {
      return {
        toolName: 'Bash',
        toolInput: JSON.stringify({ command: commands.join('\n') }),
      };
    }
  }

  return null;
}

function humanizeCodexToolName(toolName: string): string {
  return toolName
    .replace(/__/g, ' ')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

type CodexSubagentRecord = {
  toolCallId: string;
  message: AnyRecord;
  agentPath?: string;
  isComplete: boolean;
};

function parseCodexSubagentMessage(payload: AnyRecord): {
  author: string;
  messageType: string;
  result: string;
} | null {
  const text = extractCodexTextContent(payload.content);
  const header = /Message Type:\s*([^\r\n]+)[\s\S]*?Sender:\s*([^\r\n]+)[\s\S]*?Payload:\s*\r?\n([\s\S]*)/i.exec(text);
  const author = readNonEmptyString(payload.author) || header?.[2]?.trim();
  if (!author) {
    return null;
  }

  return {
    author,
    messageType: header?.[1]?.trim().toUpperCase() || 'MESSAGE',
    result: header?.[3]?.trim() || '',
  };
}

const CODEX_COLLABORATION_CONTROL_TOOLS = new Set([
  'followup_task',
  'interrupt_agent',
  'list_agents',
  'send_message',
  'wait_agent',
]);

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function getCodexSessionMessages(sessionId: string, sessionFilePath: string): Promise<CodexHistoryResult> {
  try {
    const messages: AnyRecord[] = [];
    let tokenUsage: AnyRecord | null = null;
    const ignoredToolCallIds = new Set<string>();
    const execToolCallIds = new Set<string>();
    const execCallByCellId = new Map<string, string>();
    const waitCallToExecCall = new Map<string, string>();
    const pendingExecOutput = new Map<string, string>();
    const completedExecCalls = new Set<string>();
    const subagentsByCallId = new Map<string, CodexSubagentRecord>();
    const subagentsByPath = new Map<string, CodexSubagentRecord>();
    // Уже отданные тексты пользовательских сообщений: response_item-копия
    // промпта в старом формате дублирует event_msg/user_message.
    const recentUserTexts = new Map<string, { kind: 'event' | 'response'; at: number; turnId: string | null; index: number }>();
    let turnId: string | null = null;
    let firstUserInTurn = true;
    let turnStartedAt: string | null = null;
    let lineNumber = 0;
    let taggedMessageCount = 0;
    const fileStream = fsSync.createReadStream(sessionFilePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      lineNumber += 1;
      if (!line.trim()) {
        continue;
      }

      try {
        const entry = JSON.parse(line) as AnyRecord;
        if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload?.info) {
          tokenUsage = readCodexContextTokenUsage(entry.payload.info) ?? tokenUsage;
        }

        if (
          entry.type === 'event_msg'
          && entry.payload?.type === 'sub_agent_activity'
          && entry.payload.kind === 'started'
        ) {
          const eventId = readNonEmptyString(entry.payload.event_id);
          const agentPath = readNonEmptyString(entry.payload.agent_path);
          const subagent = eventId ? subagentsByCallId.get(eventId) : undefined;
          if (subagent && agentPath) {
            subagent.agentPath = agentPath;
            subagentsByPath.set(agentPath, subagent);
          }
        }

        if (entry.type === 'event_msg' && entry.payload?.type === 'task_started') {
          turnId = readNonEmptyString(entry.payload.turn_id) ?? null;
          turnStartedAt = entry.timestamp;
          firstUserInTurn = true;
        } else if (entry.type === 'turn_context' && typeof entry.payload?.turn_id === 'string'
          && entry.payload.turn_id !== turnId) {
          turnId = entry.payload.turn_id;
          turnStartedAt = entry.timestamp;
          firstUserInTurn = true;
        }

        const userEvent = entry.type === 'event_msg' && isVisibleCodexUserMessage(entry.payload as AnyRecord);
        const responseUser = entry.type === 'response_item'
          && entry.payload?.type === 'message' && entry.payload.role === 'user';
        const userText = userEvent ? String(entry.payload.message)
          : responseUser ? extractCodexVisibleUserText(entry.payload.content) : null;
        const images = userEvent ? extractCodexUserImages(entry.payload as AnyRecord)
          : responseUser ? extractCodexResponseItemUserImages(entry.payload.content) : undefined;
        if (userText || images?.length) {
          const key = userText?.trim() ?? '';
          const reported = recentUserTexts.get(key);
          const at = Date.parse(entry.timestamp);
          const kind = userEvent ? 'event' : 'response';
          const dualWrite = reported && reported.kind !== kind && reported.turnId === turnId
            && (!Number.isFinite(at) || !Number.isFinite(reported.at)
              || Math.abs(at - reported.at) <= CODEX_USER_MESSAGE_DEDUPE_MS);
          if (dualWrite) {
            if (images?.length && !messages[reported.index].images?.length) messages[reported.index].images = images;
            recentUserTexts.delete(key);
          } else {
            messages.push({
              type: 'user',
              uuid: firstUserInTurn && turnId ? `codex-turn-${turnId}` : undefined,
              timestamp: entry.timestamp,
              message: { role: 'user', content: userText ?? '' },
              nativeTurnStartedAt: firstUserInTurn && turnId ? turnStartedAt : undefined,
              images,
            });
            firstUserInTurn = false;
            recentUserTexts.set(key, { kind, at, turnId, index: messages.length - 1 });
          }
        }

        if (entry.type === 'event_msg' && (entry.payload?.type === 'task_complete' || entry.payload?.type === 'turn_aborted')) {
          turnId = null;
          turnStartedAt = null;
          firstUserInTurn = true;
        }

        if (
          entry.type === 'response_item' &&
          entry.payload?.type === 'message' &&
          entry.payload.role === 'assistant'
        ) {
          const textContent = extractCodexTextContent(entry.payload.content);
          if (textContent.trim()) {
            messages.push({
              // Codex uses commentary for the same progress narration Claude
              // exposes as work/thinking. It must not split the work stretch
              // into a sequence of apparent final answers.
              type: entry.payload.phase === 'commentary' ? 'thinking' : 'assistant',
              isCommentary: entry.payload.phase === 'commentary',
              timestamp: entry.timestamp,
              message: {
                role: 'assistant',
                content: textContent,
              },
            });
          }
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'reasoning') {
          const summaryText = Array.isArray(entry.payload.summary)
            ? entry.payload.summary
                .map((item: AnyRecord) => item?.text)
                .filter(Boolean)
                .join('\n')
            : '';

          if (summaryText.trim()) {
            messages.push({
              type: 'thinking',
              timestamp: entry.timestamp,
              message: {
                role: 'assistant',
                content: summaryText,
              },
            });
          }
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'agent_message') {
          const agentMessage = parseCodexSubagentMessage(entry.payload as AnyRecord);
          if (agentMessage && agentMessage.messageType === 'FINAL_ANSWER' && agentMessage.result) {
            let subagent = subagentsByPath.get(agentMessage.author);
            if (!subagent) {
              const fallbackCallId = entry.payload.id || generateMessageId('codex-subagent');
              const taskName = agentMessage.author.split('/').filter(Boolean).pop() || 'agent';
              const taskMessage: AnyRecord = {
                uuid: fallbackCallId,
                type: 'tool_use',
                timestamp: entry.timestamp,
                toolName: 'Task',
                toolInput: JSON.stringify({
                  subagent_type: 'Codex',
                  description: humanizeCodexToolName(taskName),
                }),
                toolCallId: fallbackCallId,
              };
              messages.push(taskMessage);
              subagent = {
                toolCallId: fallbackCallId,
                message: taskMessage,
                agentPath: agentMessage.author,
                isComplete: false,
              };
              subagentsByCallId.set(fallbackCallId, subagent);
              subagentsByPath.set(agentMessage.author, subagent);
            }

            if (!subagent.isComplete) {
              messages.push({
                type: 'tool_result',
                timestamp: entry.timestamp,
                toolCallId: subagent.toolCallId,
                output: agentMessage.result,
              });
              subagent.isComplete = true;
            }
          }
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'function_call') {
          let toolName = entry.payload.name;
          let toolInput = entry.payload.arguments;

          if (toolName === 'spawn_agent') {
            let taskName = 'agent';
            try {
              const args = JSON.parse(String(entry.payload.arguments || '{}')) as AnyRecord;
              taskName = readNonEmptyString(args.task_name) || taskName;
            } catch {
              // The activity event can still provide the canonical agent path.
            }

            const taskMessage: AnyRecord = {
              uuid: entry.payload.call_id,
              type: 'tool_use',
              timestamp: entry.timestamp,
              toolName: 'Task',
              toolInput: JSON.stringify({
                subagent_type: 'Codex',
                description: humanizeCodexToolName(taskName),
              }),
              toolCallId: entry.payload.call_id,
            };
            messages.push(taskMessage);
            subagentsByCallId.set(entry.payload.call_id, {
              toolCallId: entry.payload.call_id,
              message: taskMessage,
              isComplete: false,
            });
            ignoredToolCallIds.add(entry.payload.call_id);
            continue;
          }

          if (toolName === 'wait') {
            try {
              const args = JSON.parse(String(entry.payload.arguments || '{}')) as AnyRecord;
              const cellId = String(args.cell_id || '');
              const execCallId = execCallByCellId.get(cellId);
              if (execCallId) {
                waitCallToExecCall.set(entry.payload.call_id, execCallId);
              }
            } catch {
              // Suppress the orchestration wait even when its payload is malformed.
            }
            ignoredToolCallIds.add(entry.payload.call_id);
            continue;
          }

          if (CODEX_COLLABORATION_CONTROL_TOOLS.has(toolName)) {
            ignoredToolCallIds.add(entry.payload.call_id);
            continue;
          }

          if (toolName === 'shell_command') {
            toolName = 'Bash';
            try {
              const args = JSON.parse(entry.payload.arguments) as AnyRecord;
              toolInput = JSON.stringify({ command: args.command });
            } catch {
              // Keep original arguments when parsing fails.
            }
          }

          messages.push({
            type: 'tool_use',
            timestamp: entry.timestamp,
            toolName,
            toolInput,
            toolCallId: entry.payload.call_id,
          });
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'function_call_output') {
          const waitExecCallId = waitCallToExecCall.get(entry.payload.call_id);
          if (waitExecCallId) {
            const output = extractCodexToolOutput(entry.payload.output);
            const runningOutput = readRunningExecOutput(output);
            const accumulatedOutput = `${pendingExecOutput.get(waitExecCallId) || ''}${runningOutput?.content ?? output}`;
            pendingExecOutput.set(waitExecCallId, accumulatedOutput);

            if (!runningOutput && !completedExecCalls.has(waitExecCallId)) {
              messages.push({
                type: 'tool_result',
                timestamp: entry.timestamp,
                toolCallId: waitExecCallId,
                output: accumulatedOutput,
              });
              completedExecCalls.add(waitExecCallId);
            }
            continue;
          }

          const subagent = subagentsByCallId.get(entry.payload.call_id);
          if (subagent) {
            const output = extractCodexToolOutput(entry.payload.output);
            try {
              const taskPath = readNonEmptyString((JSON.parse(output) as AnyRecord).task_name);
              if (taskPath) {
                subagent.agentPath = taskPath;
                subagentsByPath.set(taskPath, subagent);
              }
            } catch {
              // The sub_agent_activity event normally supplies the path.
            }
            continue;
          }

          if (ignoredToolCallIds.has(entry.payload.call_id)) {
            continue;
          }

          messages.push({
            type: 'tool_result',
            timestamp: entry.timestamp,
            toolCallId: entry.payload.call_id,
            output: extractCodexToolOutput(entry.payload.output),
          });
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'custom_tool_call') {
          let toolName = entry.payload.name || 'custom_tool';
          const input = entry.payload.input || '';
          let toolInput = input;

          if (toolName === 'exec') {
            const translated = translateCodexExecInput(input);
            if (translated) {
              toolName = translated.toolName;
              toolInput = translated.toolInput;
            }
            messages.push({
              type: 'tool_use',
              timestamp: entry.timestamp,
              toolName,
              toolInput,
              toolCallId: entry.payload.call_id,
            });
            execToolCallIds.add(entry.payload.call_id);
            continue;
          }

          if (toolName === 'apply_patch') {
            const fileMatch = String(input).match(/\*\*\* Update File: (.+)/);
            const filePath = fileMatch ? fileMatch[1].trim() : 'unknown';
            const lines = String(input).split('\n');
            const oldLines: string[] = [];
            const newLines: string[] = [];

            for (const lineContent of lines) {
              if (lineContent.startsWith('-') && !lineContent.startsWith('---')) {
                oldLines.push(lineContent.slice(1));
              } else if (lineContent.startsWith('+') && !lineContent.startsWith('+++')) {
                newLines.push(lineContent.slice(1));
              }
            }

            messages.push({
              type: 'tool_use',
              timestamp: entry.timestamp,
              toolName: 'Edit',
              toolInput: JSON.stringify({
                file_path: filePath,
                old_string: oldLines.join('\n'),
                new_string: newLines.join('\n'),
              }),
              toolCallId: entry.payload.call_id,
            });
          } else {
            messages.push({
              type: 'tool_use',
              timestamp: entry.timestamp,
              toolName,
              toolInput: input,
              toolCallId: entry.payload.call_id,
            });
          }
        }

        if (entry.type === 'response_item' && entry.payload?.type === 'custom_tool_call_output') {
          if (ignoredToolCallIds.has(entry.payload.call_id)) {
            continue;
          }

          const output = extractCodexToolOutput(entry.payload.output);
          if (execToolCallIds.has(entry.payload.call_id)) {
            const runningOutput = readRunningExecOutput(output);
            if (runningOutput) {
              execCallByCellId.set(runningOutput.cellId, entry.payload.call_id);
              pendingExecOutput.set(entry.payload.call_id, runningOutput.content);
              continue;
            }
            completedExecCalls.add(entry.payload.call_id);
          }

          messages.push({
            type: 'tool_result',
            timestamp: entry.timestamp,
            toolCallId: entry.payload.call_id,
            output,
          });
        }
      } catch {
        // Skip malformed lines.
      } finally {
        for (let index = taggedMessageCount; index < messages.length; index += 1) {
          messages[index].uuid ??= `codex-rollout:${sessionId}:${lineNumber}:${index - taggedMessageCount}`;
        }
        taggedMessageCount = messages.length;
      }
    }

    messages.sort(
      (a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime(),
    );
    return { messages, tokenUsage };
  } catch (error) {
    throw new Error('Unable to read the Codex transcript', { cause: error });
  }
}

/**
 * Correlates new Codex messages with the only native turn that began during
 * their dispatched run. Legacy rows without an unambiguous run window retain
 * text-based recovery, so upgrades cannot erase native-only history.
 */
function mergeStoredUserMessages(sessionId: string, normalized: NormalizedMessage[]): void {
  const stored = chatMessagesDb.listUserMessages(sessionId);
  if (stored.length === 0) return;

  const nativeTurns = normalized
    .filter((message) => message.role === 'user' && typeof message.nativeTurnStartedAt === 'string')
    .map((message) => ({ message, at: Date.parse(String(message.nativeTurnStartedAt)) }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((left, right) => left.at - right.at);
  const matches = new Map<NormalizedMessage, typeof stored>();
  const exactTurns = new Map(nativeTurns.map(({ message }) => [message.id, message]));
  for (const row of stored) {
    if (row.nativeTurnId) {
      const exact = exactTurns.get(`codex-turn-${row.nativeTurnId}`);
      if (exact) matches.set(exact, [...(matches.get(exact) ?? []), row]);
      continue;
    }
    if (!row.runStartedAt || row.dispatchStarted === false) continue;
    const since = Date.parse(row.runStartedAt);
    const until = row.runFinishedAt ? Date.parse(row.runFinishedAt) : Infinity;
    let start = 0;
    let end = nativeTurns.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (nativeTurns[middle].at < since) start = middle + 1;
      else end = middle;
    }
    const first = nativeTurns[start];
    const second = nativeTurns[start + 1];
    if (!first || first.at > until || (second && second.at <= until)) {
      continue;
    }
    matches.set(first.message, [...(matches.get(first.message) ?? []), row]);
  }

  const matched = new Set<string>();
  for (const [candidate, rows] of matches) {
    if (rows.length !== 1) continue;
    const [row] = rows;
    candidate.clientMessageId = row.messageKey.slice(2);
    candidate.content = row.content ?? candidate.content;
    candidate.images = row.images?.length ? row.images : candidate.images;
    candidate.files = row.files?.length ? row.files : candidate.files;
    matched.add(row.messageKey);
  }

  const transcriptCounts = new Map<string, number>();
  for (const msg of normalized) {
    if (msg.role === 'user' && !msg.clientMessageId && typeof msg.content === 'string') {
      transcriptCounts.set(msg.content, (transcriptCounts.get(msg.content) ?? 0) + 1);
    }
  }

  const storedByText = new Map<string, typeof stored>();
  for (const row of stored) {
    if (matched.has(row.messageKey)) continue;
    const text = row.content ?? '';
    if (!text.trim() && !row.images?.length && !row.files?.length) {
      continue;
    }
    const list = storedByText.get(text) ?? [];
    list.push(row);
    storedByText.set(text, list);
  }

  const additions: NormalizedMessage[] = [];
  for (const [text, rows] of storedByText) {
    const deficit = rows.length - (transcriptCounts.get(text) ?? 0);
    // Берём самые поздние из принятых — если часть копий в транскрипте есть,
    // недостающие по смыслу последние.
    for (const row of rows.slice(Math.max(0, rows.length - deficit))) {
      additions.push(createNormalizedMessage({
        id: `stored_${row.messageKey}`,
        sessionId,
        timestamp: row.timestamp ?? undefined,
        provider: PROVIDER,
        kind: 'text',
        role: 'user',
        content: text,
        clientMessageId: row.messageKey.slice(2),
        images: row.images,
        files: row.files,
      }));
    }
  }
  if (additions.length === 0) {
    return;
  }

  additions.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const addition of additions) {
    const ts = Date.parse(addition.timestamp);
    let index = normalized.length;
    if (Number.isFinite(ts)) {
      const found = normalized.findIndex((msg) => {
        const msgTs = Date.parse(msg.timestamp);
        return Number.isFinite(msgTs) && msgTs > ts;
      });
      index = found === -1 ? normalized.length : found;
    }
    normalized.splice(index, 0, addition);
  }
}

export class CodexSessionsProvider implements IProviderSessions {
  /**
   * Normalizes a persisted Codex JSONL entry.
   *
   * Live Codex SDK events are transformed before they reach normalizeMessage(),
   * while history entries already use a compact message/tool shape from projects.js.
   */
  private normalizeHistoryEntry(raw: AnyRecord, sessionId: string | null): NormalizedMessage[] {
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('codex');

    // Живое размышление приходит из transformCodexEvent с ролью assistant и
    // флагом в message.isReasoning — без этой проверки оно уходило обычным
    // текстом (Егор 29.09.26: размышления крупными заголовками посреди ответа,
    // блоком «Ход работы · размышления» — только после перезагрузки).
    if (
      raw.type === 'thinking'
      || raw.phase === 'commentary'
      || raw.isReasoning
      || raw.message?.isReasoning
    ) {
      const thinkingContent = typeof raw.message?.content === 'string'
        ? raw.message.content
        : '';
      if (!thinkingContent.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: thinkingContent,
        isCommentary: Boolean(raw.isCommentary || raw.phase === 'commentary'),
      })];
    }

    if (raw.message?.role === 'user') {
      const content = typeof raw.message.content === 'string'
        ? raw.message.content
        : Array.isArray(raw.message.content)
          ? raw.message.content
              .map((part: string | AnyRecord) => typeof part === 'string' ? part : part?.text || '')
              .filter(Boolean)
              .join('\n')
          : String(raw.message.content || '');
      const parsedFiles = parseFilesInputTag(content);
      const rawImages = Array.isArray(raw.images) && raw.images.length > 0 ? raw.images : undefined;
      const files = parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined;
      if (!parsedFiles.text.trim() && !rawImages && !files) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'user',
        content: parsedFiles.text,
        images: rawImages,
        files,
        nativeTurnStartedAt: raw.nativeTurnStartedAt,
      })];
    }

    if (raw.message?.role === 'assistant') {
      const content = typeof raw.message.content === 'string'
        ? raw.message.content
        : Array.isArray(raw.message.content)
          ? raw.message.content
              .map((part: string | AnyRecord) => typeof part === 'string' ? part : part?.text || '')
              .filter(Boolean)
              .join('\n')
          : '';
      if (!content.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content,
      })];
    }

    if (raw.type === 'tool_use' || raw.toolName) {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName || 'Unknown',
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
      })];
    }

    if (raw.type === 'tool_result') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: Boolean(raw.isError),
      })];
    }

    return [];
  }

  /**
   * Normalizes either a Codex history entry or a transformed live SDK event.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    if (raw.message?.role || raw.type === 'tool_use') {
      return this.normalizeHistoryEntry(raw, sessionId);
    }

    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('codex');

    if (raw.type === 'item') {
      switch (raw.itemType) {
        case 'agent_message':
          if (raw.phase === 'commentary') {
            return [createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'thinking',
              content: raw.message?.content || '',
              isCommentary: true,
            })];
          }
          return [createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: raw.message?.content || '',
          })];
        case 'reasoning':
          return [createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'thinking',
            content: raw.message?.content || '',
          })];
        case 'command_execution':
          return [
            createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: 'Bash',
              toolInput: { command: raw.command },
              toolId: baseId,
            }),
            // The chat UI attaches output only from a separate tool_result.
            // Keeping it as an extra field on tool_use made live Codex commands
            // look permanently running and hid their output until history reload.
            createNormalizedMessage({
              id: `${baseId}_result`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: baseId,
              content: typeof raw.output === 'string' ? raw.output : '',
              isError: raw.status === 'failed'
                || (typeof raw.exitCode === 'number' && raw.exitCode !== 0),
            }),
          ];
        case 'file_change':
          return [
            createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: 'FileChanges',
              toolInput: raw.changes,
              toolId: baseId,
            }),
            createNormalizedMessage({
              id: `${baseId}_result`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: baseId,
              content: raw.status === 'failed' ? 'File changes failed' : 'File changes applied',
              isError: raw.status === 'failed',
            }),
          ];
        case 'mcp_tool_call':
          return [
            createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: raw.tool || 'MCP',
              toolInput: raw.arguments,
              toolId: baseId,
              server: raw.server,
            }),
            createNormalizedMessage({
              id: `${baseId}_result`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: baseId,
              content: raw.error?.message
                || extractCodexToolOutput(raw.result?.content ?? raw.result),
              isError: raw.status === 'failed' || Boolean(raw.error),
            }),
          ];
        case 'web_search':
          return [createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'WebSearch',
            toolInput: { query: raw.query },
            toolId: baseId,
          })];
        case 'todo_list':
          return [createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'TodoList',
            toolInput: { items: raw.items, description: 'План задачи обновлён' },
            toolId: baseId,
          })];
        case 'error': {
          const classified = classifyCodexError(raw.message?.content || 'Unknown error');
          return [createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'error',
            content: classified.message,
            errorCode: classified.code,
            errorDetail: classified.raw !== classified.message ? classified.raw : undefined,
          })];
        }
        default:
          return [createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: raw.itemType || 'Unknown',
            toolInput: raw.item || raw,
            toolId: baseId,
          })];
      }
    }

    if (raw.type === 'turn_complete') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'complete',
      })];
    }
    if (raw.type === 'turn_failed') {
      const classified = classifyCodexError(raw.error?.message || 'Turn failed');
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'error',
        content: classified.message,
        errorCode: classified.code,
        errorDetail: classified.raw !== classified.message ? classified.raw : undefined,
      })];
    }

    return [];
  }

  /**
   * Loads Codex JSONL history and keeps token usage metadata when projects.js
   * provides it.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;

    let result: CodexHistoryResult;
    try {
      // Load full history first so `total` reflects frontend-normalized messages,
      // not raw JSONL records.
      result = await loadCodexTranscript(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[CodexProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    const { messages: rawMessages, tokenUsage } = result;

    const normalized: NormalizedMessage[] = [];
    for (const raw of rawMessages) {
      normalized.push(...this.normalizeHistoryEntry(raw, sessionId));
    }

    // A paginated Codex fork stores its inherited context outside the new
    // rollout. The app keeps the visible prefix at the verified cut.
    const snapshot = sessionsDb.getCodexInheritedMessages(sessionId);
    const inherited = snapshot ? JSON.parse(snapshot) as NormalizedMessage[] : [];
    const inheritedIds = new Set(inherited.filter(({ id }) => id.startsWith('codex-turn-')).map(({ id }) => id));
    let overlap = -1;
    normalized.forEach(({ id }, index) => { if (inheritedIds.has(id)) overlap = index; });
    if (overlap >= 0) {
      // Legacy forks can copy the ancestor turns into their own rollout.
      // Skip the inherited continuation through its first new user turn.
      const next = normalized.findIndex(({ id }, index) => index > overlap && id.startsWith('codex-turn-'));
      normalized.splice(0, next === -1 ? normalized.length : next);
    }

    // Страховка истории: промпты, принятые платформой (chat_messages), которых
    // в транскрипте провайдера нет (SDK 0.172 их не пишет до фикса парсера;
    // ран, умерший до записи rollout). Добавляем только ДЕФИЦИТ по тексту —
    // легитимные повторные одинаковые сообщения сохраняются, технический дубль
    // невозможен: копия идёт из журнала принятых, не из эвристики схожести.
    try {
      mergeStoredUserMessages(sessionId, normalized);
    } catch (mergeError) {
      console.warn(`[CodexProvider] подмешивание сохранённых промптов не сработало (${sessionId}):`, mergeError);
    }

    const withPrefix = inherited.map((message) => ({ ...message, sessionId })).concat(normalized);

    const toolResultMap = new Map<string, NormalizedMessage>();
    for (const msg of withPrefix) {
      if (msg.kind === 'tool_result' && msg.toolId) {
        toolResultMap.set(msg.toolId, msg);
      }
    }
    for (const msg of withPrefix) {
      if (msg.kind === 'tool_use' && msg.toolId && toolResultMap.has(msg.toolId)) {
        const toolResult = toolResultMap.get(msg.toolId);
        if (toolResult) {
          msg.toolResult = { content: toolResult.content, isError: toolResult.isError };
        }
      }
    }

    let total = 0;
    for (const msg of withPrefix) {
      if (msg.kind !== 'tool_result') {
        total += 1;
      }
    }
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(withPrefix, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      tokenUsage,
    };
  }
}
