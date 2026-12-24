import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import readline from 'node:readline';

import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  createNormalizedMessage,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';

const PROVIDER = 'gemini' as const;

const antigravityHome = (): string =>
  path.join(process.env.GEMINI_CLI_HOME?.trim() || path.join(os.homedir(), '.gemini'), 'antigravity-cli');

export type GeminiTranscriptRecord = {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: unknown;
  model?: string;
  thinking?: string;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, unknown>;
  }>;
};

/**
 * agy writes a human-readable transcript per conversation at
 * ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/
 * transcript.jsonl. The directory name IS the provider session id.
 */
export const transcriptPathFor = (conversationId: string): string =>
  path.join(antigravityHome(), 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

/**
 * Extracts the human prompt out of a USER_INPUT record. agy wraps it in
 * <USER_REQUEST>…</USER_REQUEST> and appends machine metadata blocks
 * (<ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>, …).
 */
export function geminiUserText(record: GeminiTranscriptRecord): string {
  const content = typeof record.content === 'string' ? record.content : '';
  if (!content.trim()) {
    return '';
  }

  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
  const text = (request ? request[1] : content)
    // Drop any metadata tags that shipped outside or without the wrapper.
    .replace(/<[A-Z_]+>[\s\S]*?<\/[A-Z_]+>/g, '')
    .trim();
  return text.startsWith('<session_context>') || text.startsWith('<hook_context>') ? '' : text;
}

/** Reads a transcript file into ordered step records. */
async function loadTranscriptRecords(filePath: string): Promise<GeminiTranscriptRecord[]> {
  const records: GeminiTranscriptRecord[] = [];

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of reader) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed) as GeminiTranscriptRecord);
    } catch {
      // Skip malformed lines.
    }
  }

  return records;
}

export class GeminiSessionsProvider implements IProviderSessions {
  /**
   * Normalizes live agy stream-json records. Persisted history is normalized
   * from transcript step records in fetchHistory().
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);

    if (raw?.event === 'step_update') {
      const step = readObjectRecord(raw.step_update);
      if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
        return [createNormalizedMessage({
          kind: 'stream_delta',
          content: step.text_delta,
          sessionId,
          provider: PROVIDER,
        })];
      }
      return [];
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
   * Fetches and paginates conversation history from the transcript file.
   *
   * Pagination follows the shared tail contract (`sliceTailPage`): offset 0 is
   * the most recent page, matching every other provider.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    // The transcript directory on disk is named after the provider-native id,
    // not the app-facing session id this method is addressed with.
    const providerSessionId = options.providerSessionId ?? sessionId;

    try {
      const filePath = transcriptPathFor(providerSessionId);
      const records = await loadTranscriptRecords(filePath);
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
   * Converts transcript step records into normalized messages. GENERIC steps
   * carry tool output; they are attached to the tool_use message emitted for
   * the pending tool call, oldest first.
   *
   * Public so tests can drive history normalization with synthetic records.
   */
  normalizeGeminiRecords(records: GeminiTranscriptRecord[], sessionId: string | null): NormalizedMessage[] {
    const messages: NormalizedMessage[] = [];
    const pendingToolUse: NormalizedMessage[] = [];

    for (const record of records) {
      const timestamp = typeof record.created_at === 'string' ? record.created_at : new Date().toISOString();
      const stepId = typeof record.step_index === 'number' ? `step-${record.step_index}` : undefined;

      if (record.type === 'USER_INPUT') {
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
          id: stepId,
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

      if (record.type === 'PLANNER_RESPONSE') {
        if (typeof record.thinking === 'string' && record.thinking.trim()) {
          messages.push(createNormalizedMessage({
            id: stepId ? `${stepId}-thinking` : undefined,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'thinking',
            content: record.thinking.trim(),
          }));
        }

        const text = typeof record.content === 'string' ? record.content.trim() : '';
        if (text) {
          messages.push(createNormalizedMessage({
            id: stepId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
          }));
        }

        if (Array.isArray(record.tool_calls)) {
          record.tool_calls.forEach((toolCall, index) => {
            const toolMessage = createNormalizedMessage({
              id: stepId ? `${stepId}-tool-${index}` : undefined,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: toolCall.name || 'Unknown Tool',
              toolInput: toolCall.args ?? {},
              toolId: stepId ? `${stepId}-tool-${index}` : undefined,
            });
            pendingToolUse.push(toolMessage);
            messages.push(toolMessage);
          });
        }
        continue;
      }

      if (record.type === 'GENERIC') {
        // Tool output — attach to the oldest tool call awaiting a result.
        const content = typeof record.content === 'string' ? record.content.trim() : '';
        const target = pendingToolUse.shift();
        if (target) {
          target.toolResult = { content, isError: false };
        } else if (content) {
          messages.push(createNormalizedMessage({
            id: stepId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: null,
            content,
            isError: false,
          }));
        }
        continue;
      }

      if (record.type === 'SYSTEM_MESSAGE') {
        continue;
      }

      if (record.type === 'error_message' || record.type === 'ERROR_MESSAGE') {
        const text = typeof record.content === 'string' ? record.content.trim() : '';
        if (!text) {
          continue;
        }
        messages.push(createNormalizedMessage({
          id: stepId,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'error',
          content: text,
        }));
      }
    }

    return messages;
  }
}
