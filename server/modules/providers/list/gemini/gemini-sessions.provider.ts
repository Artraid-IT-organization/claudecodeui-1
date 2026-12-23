import os from 'node:os';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import fs from 'node:fs';
import readline from 'node:readline';

import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  createNormalizedMessage,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';

const PROVIDER = 'gemini' as const;
const GEMINI_TMP_ROOT = path.join(os.homedir(), '.gemini', 'tmp');

type GeminiMessageRecord = {
  id?: string;
  timestamp?: string;
  type?: string;
  content?: unknown;
  displayContent?: unknown;
  toolCalls?: Array<{
    id?: string;
    name?: string;
    displayName?: string;
    args?: Record<string, unknown>;
    result?: unknown;
    status?: string;
  }>;
  thoughts?: Array<{ subject?: string; description?: string; timestamp?: string }>;
};

/**
 * Renders a Gemini PartListUnion content payload to plain text: strings pass
 * through, part objects contribute their `text` field, binary parts are
 * dropped (they were already consumed by the agent).
 */
function partListToText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') {
        return part;
      }
      const record = part && typeof part === 'object' ? (part as AnyRecord) : null;
      return typeof record?.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Gemini CLI records its environment and hook setup with the same role as a human prompt. */
export function geminiUserText(record: GeminiMessageRecord): string {
  const text = partListToText(record.displayContent).trim() || partListToText(record.content).trim();
  return text.startsWith('<session_context>') || text.startsWith('<hook_context>') ? '' : text;
}

/**
 * Finds the session file under ~/.gemini/tmp/<project>/chats/. The filename
 * only carries the first 8 chars of the session id, so the metadata record
 * inside the file confirms the match.
 */
async function findGeminiSessionFile(sessionId: string): Promise<string | null> {
  const idPrefix = sessionId.slice(0, 8);
  if (!idPrefix || idPrefix.includes('/') || idPrefix.includes('\\')) {
    return null;
  }

  let projectDirs: import('node:fs').Dirent[] = [];
  try {
    projectDirs = await readdir(GEMINI_TMP_ROOT, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory()) {
      continue;
    }
    const chatsDir = path.join(GEMINI_TMP_ROOT, projectDir.name, 'chats');
    let files: string[] = [];
    try {
      files = await readdir(chatsDir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.startsWith('session-') || !name.includes(idPrefix)
        || !(name.endsWith('.jsonl') || name.endsWith('.json'))) {
        continue;
      }
      const filePath = path.join(chatsDir, name);
      try {
        const firstLine = await new Promise<string>((resolve) => {
          const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
          const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
          reader.once('line', (line) => {
            // close() emits 'close' synchronously. Resolve the header before the EOF fallback.
            resolve(line);
            reader.close();
            stream.close();
          });
          reader.once('close', () => resolve(''));
          stream.once('error', () => resolve(''));
        });
        const meta = JSON.parse(firstLine) as AnyRecord;
        if (meta?.sessionId === sessionId) {
          return filePath;
        }
      } catch {
        // Not a parseable record — keep looking.
      }
    }
  }

  return null;
}

/**
 * Reads a session file into ordered message records, honoring the rewind and
 * content-patch control records Gemini writes when a conversation is edited.
 */
async function loadGeminiRecords(filePath: string): Promise<GeminiMessageRecord[]> {
  const records: GeminiMessageRecord[] = [];
  const indexById = new Map<string, number>();

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of reader) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: AnyRecord;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (typeof parsed.$rewindTo === 'string') {
      const cut = indexById.get(parsed.$rewindTo);
      if (cut !== undefined) {
        for (const [id, idx] of Array.from(indexById.entries())) {
          if (idx >= cut) {
            indexById.delete(id);
          }
        }
        records.length = cut;
      } else {
        indexById.clear();
        records.length = 0;
      }
      continue;
    }

    const patch = readObjectRecord(parsed.$patch);
    if (patch && typeof patch.id === 'string') {
      const targetIndex = indexById.get(patch.id);
      if (targetIndex !== undefined && 'content' in patch) {
        records[targetIndex].content = patch.content;
      }
      continue;
    }

    // Records without a message id are the metadata header or $set metadata
    // updates — not conversation messages.
    if (typeof parsed.id !== 'string') {
      continue;
    }

    indexById.set(parsed.id, records.length);
    records.push(parsed as GeminiMessageRecord);
  }

  return records;
}

export class GeminiSessionsProvider implements IProviderSessions {
  /**
   * Normalizes live Gemini CLI stream-json events. Persisted history is
   * normalized from session records in fetchHistory().
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);

    if (raw?.type === 'message' && raw.role === 'assistant' && typeof raw.content === 'string' && raw.content) {
      return [createNormalizedMessage({
        kind: 'stream_delta',
        content: raw.content,
        sessionId,
        provider: PROVIDER,
      })];
    }

    if (typeof rawMessage === 'string' && rawMessage.trim()) {
      return [createNormalizedMessage({
        kind: 'stream_delta',
        content: rawMessage,
        sessionId,
        provider: PROVIDER,
      })];
    }

    return [];
  }

  /**
   * Fetches and paginates Gemini session history from its JSONL record file.
   *
   * Pagination follows the shared tail contract (`sliceTailPage`): offset 0 is
   * the most recent page, matching every other provider.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    // The session file on disk is named after the provider-native id, not
    // the app-facing session id this method is addressed with.
    const providerSessionId = options.providerSessionId ?? sessionId;

    try {
      const filePath = await findGeminiSessionFile(providerSessionId);
      if (!filePath) {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      }

      const records = await loadGeminiRecords(filePath);
      const allNormalized = this.normalizeGeminiRecords(records, sessionId);
      const total = allNormalized.length;
      const { page, hasMore } = sliceTailPage(allNormalized, limit, offset);

      return {
        messages: page,
        total,
        hasMore,
        offset,
        limit,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[GeminiProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
  }

  /**
   * Converts Gemini session message records into normalized messages. Tool
   * results ride inside each gemini record's toolCalls, so tool_use messages
   * get their result attached directly.
   *
   * Public so tests can drive history normalization with synthetic records.
   */
  normalizeGeminiRecords(records: GeminiMessageRecord[], sessionId: string | null): NormalizedMessage[] {
    const messages: NormalizedMessage[] = [];

    for (const record of records) {
      const timestamp = typeof record.timestamp === 'string' ? record.timestamp : new Date().toISOString();

      if (record.type === 'user') {
        const rawText = geminiUserText(record);
        if (!rawText) continue;
        const parsedImages = parseImagesInputTag(rawText);
        const parsedFiles = parseFilesInputTag(parsedImages.text);
        const text = parsedFiles.text.trim();
        const images = parsedImages.attachments.length > 0 ? parsedImages.attachments : undefined;
        const files = parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined;
        if (!text && !images && !files) {
          continue;
        }
        messages.push(createNormalizedMessage({
          id: record.id,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'text',
          role: 'user',
          content: text,
          images,
          files,
        }));
        continue;
      }

      if (record.type === 'gemini') {
        if (Array.isArray(record.thoughts)) {
          for (const thought of record.thoughts) {
            const text = [thought.subject, thought.description].filter(Boolean).join('\n');
            if (!text.trim()) {
              continue;
            }
            messages.push(createNormalizedMessage({
              id: record.id,
              sessionId,
              timestamp: typeof thought.timestamp === 'string' ? thought.timestamp : timestamp,
              provider: PROVIDER,
              kind: 'thinking',
              content: text,
            }));
          }
        }

        const text = partListToText(record.content).trim();
        if (text) {
          messages.push(createNormalizedMessage({
            id: record.id,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
          }));
        }

        if (Array.isArray(record.toolCalls)) {
          for (const toolCall of record.toolCalls) {
            const resultText = partListToText(toolCall.result);
            const toolMessage = createNormalizedMessage({
              id: toolCall.id,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: toolCall.displayName || toolCall.name || 'Unknown Tool',
              toolInput: toolCall.args ?? {},
              toolId: toolCall.id || null,
            });
            if (resultText || toolCall.status === 'error') {
              toolMessage.toolResult = {
                content: resultText,
                isError: toolCall.status === 'error',
              };
            }
            messages.push(toolMessage);
          }
        }
        continue;
      }

      if (record.type === 'error' || record.type === 'warning' || record.type === 'info') {
        const text = partListToText(record.content).trim();
        if (!text) {
          continue;
        }
        messages.push(createNormalizedMessage({
          id: record.id,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: record.type === 'error' ? 'error' : 'status',
          content: text,
        }));
      }
    }

    return messages;
  }
}
