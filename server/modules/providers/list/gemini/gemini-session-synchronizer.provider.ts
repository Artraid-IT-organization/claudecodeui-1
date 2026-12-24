import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import {
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

import { geminiUserText } from './gemini-sessions.provider.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
};

const antigravityHome = (): string =>
  path.join(process.env.GEMINI_CLI_HOME?.trim() || path.join(os.homedir(), '.gemini'), 'antigravity-cli');

const brainRoot = (): string => path.join(antigravityHome(), 'brain');
const summariesDbPath = (): string => path.join(antigravityHome(), 'conversation_summaries.db');

const fileUriToPath = (uri: string): string | null => {
  if (!uri.startsWith('file://')) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(uri.slice('file://'.length));
    return decoded.startsWith('/') ? decoded : null;
  } catch {
    return null;
  }
};

/**
 * workspace_uris is a JSON array of file:// URIs; the first one is the
 * conversation's working directory.
 */
function workspaceUrisToPath(raw: unknown): string | null {
  let uris: unknown = raw;
  if (typeof raw === 'string') {
    try {
      uris = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(uris)) {
    return null;
  }
  for (const uri of uris) {
    const parsed = typeof uri === 'string' ? fileUriToPath(uri) : null;
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

/**
 * conversation_summaries.db indexes every agy conversation: id, title and
 * workspace URIs. It is owned by the running CLI — open readonly and treat
 * any failure as "no index".
 */
function loadConversationIndex(): Map<string, { title: string; projectPath: string }> {
  const map = new Map<string, { title: string; projectPath: string }>();
  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(summariesDbPath(), { readonly: true, fileMustExist: true });
    const rows = db.prepare(
      'SELECT conversation_id, title, workspace_uris FROM conversation_summaries',
    ).all() as Array<{ conversation_id: string; title: string; workspace_uris: string }>;
    for (const row of rows) {
      map.set(row.conversation_id, {
        title: typeof row.title === 'string' ? row.title : '',
        projectPath: workspaceUrisToPath(row.workspace_uris) ?? '',
      });
    }
  } catch {
    // Missing or locked index — synchronizer still works off transcripts.
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return map;
}

/**
 * Reads the first user prompt from a transcript file — the session title
 * when the summaries index has none.
 */
async function readFirstUserText(filePath: string): Promise<string | null> {
  const fileStream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  try {
    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (record.type === 'USER_INPUT') {
        const text = geminiUserText(record);
        if (text) {
          return text;
        }
      }
    }
  } finally {
    lineReader.close();
    fileStream.close();
  }

  return null;
}

const conversationIdFromTranscript = (filePath: string): string | null => {
  // brain/<id>/.system_generated/logs/transcript.jsonl → <id>
  const rel = path.relative(brainRoot(), filePath);
  const first = rel.split(path.sep)[0];
  return first && first !== '..' && first !== '.' ? first : null;
};

/**
 * Session indexer for Antigravity transcript artifacts.
 */
export class GeminiSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'gemini' as const;

  /**
   * Scans agy transcripts and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const index = loadConversationIndex();
    let processed = 0;

    const files = await findFilesRecursivelyCreatedAfter(brainRoot(), 'transcript.jsonl', since ?? null);

    for (const filePath of files) {
      const parsed = await this.parseTranscript(filePath, index);
      if (!parsed) {
        continue;
      }

      const timestamps = await readFileTimestamps(filePath);
      sessionsDb.createSession(
        parsed.sessionId,
        this.provider,
        parsed.projectPath,
        parsed.sessionName,
        timestamps.createdAt,
        timestamps.updatedAt,
        filePath
      );
      processed += 1;
    }

    return processed;
  }

  /**
   * Parses and upserts one agy transcript file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (path.basename(filePath) !== 'transcript.jsonl') {
      return null;
    }

    const parsed = await this.parseTranscript(filePath, loadConversationIndex());
    if (!parsed) {
      return null;
    }

    const timestamps = await readFileTimestamps(filePath);
    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath
    );
  }

  private async parseTranscript(
    filePath: string,
    index: Map<string, { title: string; projectPath: string }>,
  ): Promise<ParsedSession | null> {
    const sessionId = conversationIdFromTranscript(filePath);
    if (!sessionId) {
      return null;
    }

    const indexed = index.get(sessionId);
    const projectPath = indexed?.projectPath || '';

    let sessionName = indexed?.title?.trim() || undefined;
    if (!sessionName) {
      const firstText = await readFirstUserText(filePath);
      sessionName = firstText
        ? normalizeSessionName(firstText.split('\n')[0], 'Untitled Gemini Session')
        : undefined;
    }

    // Revisit the file on the next change, once it contains a human prompt.
    if (!sessionName) {
      return null;
    }

    return { sessionId, projectPath, sessionName };
  }
}
