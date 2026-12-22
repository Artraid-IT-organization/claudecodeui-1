import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { sessionsDb } from '@/modules/database/index.js';
import {
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
};

const GEMINI_TMP_ROOT = path.join(os.homedir(), '.gemini', 'tmp');
const GEMINI_PROJECTS_JSON = path.join(os.homedir(), '.gemini', 'projects.json');

/**
 * Reads ~/.gemini/projects.json: maps each project slug under tmp/ back to the
 * real workspace path. Format is defensive-parsed — keys/values vary by version
 * (slug→path map or list of {root|path|name} entries).
 */
async function loadProjectPathMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const raw = JSON.parse(await fsp.readFile(GEMINI_PROJECTS_JSON, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'string' && value.startsWith('/')) {
          map.set(key, value);
        } else if (value && typeof value === 'object') {
          const entry = value as Record<string, unknown>;
          const root = typeof entry.root === 'string' ? entry.root
            : typeof entry.path === 'string' ? entry.path : null;
          if (root?.startsWith('/')) {
            map.set(key, root);
          }
        }
      }
    } else if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const record = entry as Record<string, unknown>;
        const name = typeof record.name === 'string' ? record.name
          : typeof record.slug === 'string' ? record.slug : null;
        const root = typeof record.root === 'string' ? record.root
          : typeof record.path === 'string' ? record.path : null;
        if (name && root?.startsWith('/')) {
          map.set(name, root);
        }
      }
    }
  } catch {
    // Missing registry — fall back to .project_root per directory.
  }
  return map;
}

/**
 * Fallback: each tmp/<project>/ folder carries a .project_root file with the
 * real workspace path.
 */
async function readProjectRootFile(projectDir: string): Promise<string | null> {
  try {
    const content = await fsp.readFile(path.join(projectDir, '.project_root'), 'utf8');
    const trimmed = content.trim();
    return trimmed.startsWith('/') ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Reads the metadata header plus the first user message from a session file.
 */
async function processSessionFile(filePath: string): Promise<ParsedSession | null> {
  const fileStream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  let sessionId: string | null = null;
  let sessionName: string | undefined;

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

      // Metadata header record.
      if (!sessionId && typeof record.sessionId === 'string') {
        sessionId = record.sessionId;
        continue;
      }

      if (record.type === 'user') {
        const content = record.content;
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
              .map((part: unknown) => (part && typeof part === 'object'
                ? String((part as Record<string, unknown>).text ?? '')
                : typeof part === 'string' ? part : ''))
              .filter(Boolean)
              .join('\n')
            : '';
        const firstLine = text.trim().split('\n')[0];
        sessionName = normalizeSessionName(firstLine, 'Untitled Gemini Session');
        break;
      }
    }
  } finally {
    lineReader.close();
    fileStream.close();
  }

  if (!sessionId) {
    return null;
  }

  return { sessionId, projectPath: '', sessionName };
}

/**
 * Session indexer for Gemini CLI transcript artifacts.
 */
export class GeminiSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'gemini' as const;

  /**
   * Scans Gemini chats and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    const projectPaths = await loadProjectPathMap();
    let processed = 0;

    const files = await findFilesRecursivelyCreatedAfter(GEMINI_TMP_ROOT, '.jsonl', since ?? null);

    for (const filePath of files) {
      const parsed = await processSessionFile(filePath);
      if (!parsed) {
        continue;
      }

      const projectDir = path.dirname(path.dirname(filePath));
      const projectPath = projectPaths.get(path.basename(projectDir))
        ?? await readProjectRootFile(projectDir)
        ?? projectDir;
      const timestamps = await readFileTimestamps(filePath);
      sessionsDb.createSession(
        parsed.sessionId,
        this.provider,
        projectPath,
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
   * Parses and upserts one Gemini session file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!(filePath.endsWith('.jsonl') || filePath.endsWith('.json'))) {
      return null;
    }

    const parsed = await processSessionFile(filePath);
    if (!parsed) {
      return null;
    }

    const projectDir = path.dirname(path.dirname(filePath));
    const projectPaths = await loadProjectPathMap();
    const projectPath = projectPaths.get(path.basename(projectDir))
      ?? await readProjectRootFile(projectDir)
      ?? projectDir;
    const timestamps = await readFileTimestamps(filePath);
    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath
    );
  }
}

