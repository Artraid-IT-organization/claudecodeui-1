import os from 'node:os';
import path from 'node:path';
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

/** Curated Antigravity catalog shipped as immutable CloudCLI defaults. */
export const GEMINI_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gemini-4-neon-high',
      label: 'Gemini Neon (High)',
      description: 'Flagship Gemini model in Antigravity; best all-round coding quality.',
    },
    { value: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
    { value: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
    { value: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
    { value: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
    { value: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
    { value: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
    { value: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
    { value: 'gemini-helium-high', label: 'Gemini Helium (High)' },
    { value: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
    { value: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
    { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)' },
    { value: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
    { value: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
    { value: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
    { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { value: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
    { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    { value: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
    { value: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  ],
  DEFAULT: 'gemini-4-neon-high',
};

const antigravityHome = (): string =>
  path.join(process.env.GEMINI_CLI_HOME?.trim() || path.join(os.homedir(), '.gemini'), 'antigravity-cli');

/**
 * agy writes a human-readable transcript per conversation at
 * brain/<conversation-id>/.system_generated/logs/transcript.jsonl.
 */
const transcriptPathFor = (conversationId: string): string =>
  path.join(antigravityHome(), 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

/** Provider registry model adapter for Antigravity models and session metadata. */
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
      const filePath = transcriptPathFor(safeSessionId);

      // The last PLANNER_RESPONSE record carries the model that produced it.
      const model = await new Promise<string | null>((resolve) => {
        let lastModel: string | null = null;
        const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
        const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
        reader.on('line', (line) => {
          try {
            const record = JSON.parse(line);
            if (record?.type === 'PLANNER_RESPONSE' && typeof record.model === 'string' && record.model.trim()) {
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
