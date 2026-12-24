import { execFile } from 'node:child_process';

import { readObjectRecord } from '@/shared/utils.js';

/**
 * Gemini (Antigravity CLI) quota, read from `agy usage --json`.
 *
 * agy reports quota as groups of buckets: "Gemini Models" and
 * "Claude and GPT models", each with a weekly bucket and a 5-hour bucket
 * (the 5-hour one is disabled while the weekly is exhausted). The CLI asks
 * the Google meter directly, so the read itself does not spend quota.
 */

export type GeminiUsageBucket = {
  id: string;
  name: string;
  window: string;
  /** 0..1; 0 means the bucket is exhausted. */
  remainingFraction: number;
  resetsAt: string | null;
  disabled: boolean;
};

export type GeminiUsageGroup = {
  name: string;
  description: string;
  buckets: GeminiUsageBucket[];
};

export type GeminiAccountLimits = {
  available: boolean;
  email: string | null;
  groups: GeminiUsageGroup[];
  fetchedAtMs: number | null;
  error?: string;
};

const CACHE_TTL_MS = 2 * 60 * 1000;
let cached: { checkedAt: number; value: GeminiAccountLimits } | null = null;

function execFileText(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function parseUsageJson(stdout: string): GeminiUsageGroup[] {
  const payload = readObjectRecord(JSON.parse(stdout));
  const command = readObjectRecord(payload?.command);
  const data = readObjectRecord(command?.data);
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  return groups.map((group: any) => ({
    name: group.name ?? '',
    description: group.description ?? '',
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket: any) => ({
      id: bucket.id ?? '',
      name: bucket.name ?? '',
      window: bucket.window ?? '',
      remainingFraction: typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : 0,
      resetsAt: bucket.reset_time ?? null,
      disabled: bucket.disabled === true,
    })),
  }));
}

async function signedInEmail(): Promise<string | null> {
  try {
    const stdout = await execFileText('agy', ['login', '--status'], 30_000);
    const match = /Signed in as\s+(\S+@\S+)/.exec(stdout);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Quota groups of the signed-in Antigravity account, cached for two minutes
 * like the Codex reader (the sidebar polls Usage panels once a minute).
 */
export async function readGeminiAccountLimits(refresh = false): Promise<GeminiAccountLimits> {
  if (cached && Date.now() - cached.checkedAt < (refresh ? 5_000 : cached.value.error ? 15_000 : CACHE_TTL_MS)) {
    return cached.value;
  }
  const email = await signedInEmail();
  try {
    const stdout = await execFileText('agy', ['usage', '--json'], 60_000);
    const groups = parseUsageJson(stdout);
    const value: GeminiAccountLimits = {
      available: Boolean(email), email, groups, fetchedAtMs: Date.now(),
    };
    cached = { checkedAt: Date.now(), value };
    return value;
  } catch (error) {
    const value: GeminiAccountLimits = {
      available: Boolean(email), email, groups: [], fetchedAtMs: Date.now(),
      error: error instanceof Error ? error.message : 'agy usage failed',
    };
    cached = { checkedAt: Date.now(), value };
    return value;
  }
}

