import os from 'node:os';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import readline from 'node:readline';
import fs from 'node:fs';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  sanitizeLeafDirectoryName,
} from '@/shared/utils.js';

/** Curated Gemini catalog shipped as immutable CloudCLI defaults. */
export const GEMINI_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'auto', label: 'Auto', description: 'Let Gemini CLI choose the best model for the task.' },
    {
      value: 'gemini-3.1-pro-preview',
      label: 'Gemini 3.1 Pro Preview',
      description: 'Strongest reasoning model; available with Google AI Pro/Ultra access.',
    },
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { value: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
    { value: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite' },
  ],
  DEFAULT: 'auto',
};

const GEMINI_TMP_ROOT = path.join(os.homedir(), '.gemini', 'tmp');

/**
 * Gemini session files live at ~/.gemini/tmp/<project>/chats/session-<ts>-<id8>.jsonl;
 * the filename only carries the first 8 chars of the session id, so the match
 * is confirmed by the metadata record inside the file.
 */
const findGeminiSessionFile = async (sessionId: string): Promise<string | null> => {
  const idPrefix = sessionId.slice(0, 8);
  if (!idPrefix || idPrefix.includes('/') || idPrefix.includes('\\')) {
    return null;
  }

  try {
    const projectDirs = await readdir(GEMINI_TMP_ROOT, { withFileTypes: true });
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
      const candidate = files.find(
        (name) => name.startsWith('session-') && name.includes(idPrefix)
          && (name.endsWith('.jsonl') || name.endsWith('.json')),
      );
      if (!candidate) {
        continue;
      }
      const filePath = path.join(chatsDir, candidate);

      // Confirm by the metadata record's sessionId — the 8-char filename
      // prefix can collide across projects.
      const confirmed = await new Promise<boolean>((resolve) => {
        const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
        const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let settled = false;
        const done = (value: boolean) => {
          if (settled) return;
          settled = true;
          reader.close();
          stream.close();
          resolve(value);
        };
        reader.on('line', (line) => {
          try {
            const record = JSON.parse(line);
            if (typeof record?.sessionId === 'string') {
              done(record.sessionId === sessionId);
            }
          } catch {
            // Keep scanning lines until a parseable metadata record appears.
          }
        });
        reader.on('close', () => done(false));
        stream.on('error', () => done(false));
      });
      if (confirmed) {
        return filePath;
      }
    }
  } catch {
    return null;
  }

  return null;
};

/** Provider registry model adapter for Gemini predefined models and session metadata. */
export class GeminiProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return GEMINI_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(GEMINI_PREDEFINED_MODELS);
    }

    try {
      const safeSessionId = sanitizeLeafDirectoryName(sessionId, 'gemini session id');
      const filePath = await findGeminiSessionFile(safeSessionId);
      if (!filePath) {
        return buildDefaultProviderCurrentActiveModel(GEMINI_PREDEFINED_MODELS);
      }

      // Last 'gemini' message record carries the model that produced it.
      const model = await new Promise<string | null>((resolve) => {
        let lastModel: string | null = null;
        const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
        const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
        reader.on('line', (line) => {
          try {
            const record = JSON.parse(line);
            if (record?.type === 'gemini' && typeof record.model === 'string' && record.model.trim()) {
              lastModel = record.model.trim();
            }
          } catch {
            // Skip malformed lines.
          }
        });
        reader.on('close', () => resolve(lastModel));
        stream.on('error', () => resolve(null));
      });

      if (model) {
        return { model };
      }
    } catch {
      // Fall through to the curated default when session metadata cannot be read.
    }

    return buildDefaultProviderCurrentActiveModel(GEMINI_PREDEFINED_MODELS);
  }
}
