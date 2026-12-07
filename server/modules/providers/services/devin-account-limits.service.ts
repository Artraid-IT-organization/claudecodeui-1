import { execFile } from 'node:child_process';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

import TOML from '@iarna/toml';

import { getDevinDataDir, resolveDevinCliCommand } from '@/shared/utils.js';

/**
 * Devin subscription account and its quota windows, read from the same
 * Codeium-family endpoint the `devin` CLI uses for `/usage`:
 * `POST <api_server_url>/exa.seat_management_pb.SeatManagementService/GetUserStatus`
 * with the machine credential (`<XDG_DATA_HOME>/devin/credentials.toml`,
 * installed by `devin auth login` or by the Connection Layer admin page).
 *
 * Devin's planStatus reports REMAINING percents (`dailyQuotaRemainingPercent`,
 * `weeklyQuotaRemainingPercent`) and reset times as unix seconds — there is
 * no 5-hour window at all, daily and weekly only. The panel shows "used"
 * percents, so values are inverted here (100 - remaining).
 *
 * This is a read-only metering call: it does not spend the quota it shows.
 * The credential is only read from disk and sent to its own API server —
 * never logged, never returned to the client.
 */

type DevinUsageWindow = {
  /** `daily` = 24 h quota window, `weekly` = 7-day quota window. */
  kind: 'daily' | 'weekly';
  /** Percent of the window already spent (0-100). */
  percent: number;
  resetsAt: string | null;
  windowMinutes: number;
  expired: boolean;
};

export type DevinAccountLimits = {
  available: boolean;
  email: string | null;
  planName: string | null;
  fetchedAtMs: number | null;
  limits: DevinUsageWindow[];
  overageBalanceUsd?: number;
  stale?: boolean;
  error?: 'credentials' | 'auth' | 'provider';
};

/** A fresh read at most this often: the panel polls every two minutes. */
const CACHE_TTL_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 8 * 1000;

const EMPTY: DevinAccountLimits = {
  available: false, email: null, planName: null, fetchedAtMs: null, limits: [],
};

const cacheByDataDir = new Map<string, { key: string; checkedAtMs: number; value: DevinAccountLimits }>();
const inFlight = new Map<string, Promise<DevinAccountLimits>>();

const execFileAsync = promisify(execFile);
let versionCheck: { command: string; expiresAt: number; result: Promise<string | null> } | null = null;

function readCliVersion(): Promise<string | null> {
  const command = resolveDevinCliCommand();
  if (versionCheck?.command === command && versionCheck.expiresAt > Date.now()) return versionCheck.result;
  const result = execFileAsync(command, ['--version'], { timeout: 3_000, maxBuffer: 8_192 })
    .then(({ stdout }) => /^devin(?:-cli)?\s+([0-9]+(?:\.[0-9]+){1,3}(?:[-+][\w.-]+)?)/im.exec(stdout)?.[1] ?? null)
    .catch(() => null);
  versionCheck = { command, expiresAt: Date.now() + CACHE_TTL_MS, result };
  return result;
}

type DevinCredentials = { apiKey: string; apiServerUrl: string };

/** Reads the Devin CLI credential file; null when absent or keyless. */
async function readCredentials(dataDir: string): Promise<DevinCredentials | null> {
  try {
    const raw = await readFile(path.join(dataDir, 'credentials.toml'), 'utf-8');
    const parsed = TOML.parse(raw) as {
      windsurf_api_key?: unknown;
      api_server_url?: unknown;
    };
    const apiKey = typeof parsed.windsurf_api_key === 'string' ? parsed.windsurf_api_key.trim() : '';
    const apiServerUrl = typeof parsed.api_server_url === 'string' ? parsed.api_server_url.trim() : '';
    if (!apiKey || !apiServerUrl) {
      return null;
    }
    return { apiKey, apiServerUrl };
  } catch {
    return null;
  }
}

function readUnixSeconds(value: unknown): number | null {
  const seconds = typeof value === 'string' ? Number(value) : value;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function toWindow(
  kind: 'daily' | 'weekly',
  remainingPercent: unknown,
  resetAtUnix: unknown,
  hidden: boolean,
  nowMs: number,
): DevinUsageWindow | null {
  if (hidden || typeof remainingPercent !== 'number' || !Number.isFinite(remainingPercent)) {
    return null;
  }
  const resetAtSec = readUnixSeconds(resetAtUnix);
  const resetsAtMs = resetAtSec !== null ? resetAtSec * 1000 : Number.NaN;
  // planStatus отдаёт ОСТАТОК квоты — в показ переводим как «израсходовано».
  const usedPercent = Math.max(0, Math.min(100, 100 - remainingPercent));
  return {
    kind,
    percent: usedPercent,
    resetsAt: Number.isFinite(resetsAtMs) ? new Date(resetsAtMs).toISOString() : null,
    windowMinutes: kind === 'daily' ? 1440 : 10080,
    expired: Number.isFinite(resetsAtMs) ? resetsAtMs <= nowMs : false,
  };
}

function isHidden(...flags: unknown[]): boolean {
  return flags.some((flag) => flag === true);
}

/** Разбор ответа GetUserStatus отдельно от сети — чтобы проверять его тестом. */
export function parseDevinAccountUsage(body: unknown, nowMs: number): DevinAccountLimits {
  const userStatus = (body as { userStatus?: unknown } | null)?.userStatus;
  if (!userStatus || typeof userStatus !== 'object') {
    return { ...EMPTY };
  }
  const status = userStatus as {
    email?: unknown;
    planStatus?: {
      planInfo?: { planName?: unknown; hideDailyQuota?: unknown; hideWeeklyQuota?: unknown; devinInfo?: { hideDailyQuota?: unknown; hideWeeklyQuota?: unknown } | null };
      dailyQuotaRemainingPercent?: unknown;
      weeklyQuotaRemainingPercent?: unknown;
      dailyQuotaResetAtUnix?: unknown;
      weeklyQuotaResetAtUnix?: unknown;
      overageBalanceMicros?: unknown;
    } | null;
    teamConfig?: { hideDailyQuota?: unknown; hideWeeklyQuota?: unknown } | null;
  };
  const plan = status.planStatus;
  if (!plan || typeof plan !== 'object') {
    return { ...EMPTY };
  }

  const limits = [
    toWindow(
      'daily',
      plan.dailyQuotaRemainingPercent,
      plan.dailyQuotaResetAtUnix,
      isHidden(plan.planInfo?.hideDailyQuota, plan.planInfo?.devinInfo?.hideDailyQuota, status.teamConfig?.hideDailyQuota),
      nowMs,
    ),
    toWindow(
      'weekly',
      plan.weeklyQuotaRemainingPercent,
      plan.weeklyQuotaResetAtUnix,
      isHidden(plan.planInfo?.hideWeeklyQuota, plan.planInfo?.devinInfo?.hideWeeklyQuota, status.teamConfig?.hideWeeklyQuota),
      nowMs,
    ),
  ].filter((window): window is DevinUsageWindow => window !== null);

  const planName = plan.planInfo?.planName;
  const micros = typeof plan.overageBalanceMicros === 'string' && /^-?\d+$/.test(plan.overageBalanceMicros)
    ? Number(plan.overageBalanceMicros) : plan.overageBalanceMicros;
  return {
    available: true,
    email: typeof status.email === 'string' && status.email ? status.email : null,
    planName: typeof planName === 'string' && planName ? planName : null,
    fetchedAtMs: nowMs,
    limits,
    ...(typeof micros === 'number' && Number.isSafeInteger(micros) ? { overageBalanceUsd: micros / 1_000_000 } : {}),
  };
}

/**
 * Devin account (email, plan) and its daily/weekly quota windows for the
 * credential at `getDevinDataDir(xdgDataHome)`. Cached per data dir for a
 * minute with the last good answer kept on failures — same contract as the
 * Claude/Codex readers. `available: false` when there is no credential file.
 *
 * Consumer: user module (GET /api/user/devin-account) - the "Расход" panel.
 */
export async function readDevinAccountLimits(xdgDataHome?: string | null, refresh = false): Promise<DevinAccountLimits> {
  const dataDir = getDevinDataDir(xdgDataHome);
  const credentialPath = path.join(dataDir, 'credentials.toml');
  const metadata = await stat(credentialPath).catch(() => null);
  if (!metadata) {
    cacheByDataDir.delete(dataDir);
    return { ...EMPTY, error: 'credentials' };
  }
  const key = `${credentialPath}:${metadata.ino}:${metadata.mtimeMs}:${metadata.size}`;
  const cached = cacheByDataDir.get(dataDir);
  const previous = cached?.key === key ? cached : null;
  if (previous && Date.now() - previous.checkedAtMs < (refresh ? 5_000 : CACHE_TTL_MS)) return previous.value;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const request = queryDevinUsage(dataDir)
    .then((fresh) => {
      const value = fresh.error === 'provider' && previous?.value.fetchedAtMs
        ? { ...previous.value, stale: true, error: fresh.error } : fresh;
      cacheByDataDir.set(dataDir, { key, checkedAtMs: Date.now(), value });
      return value;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

async function queryDevinUsage(dataDir: string): Promise<DevinAccountLimits> {
  const credentials = await readCredentials(dataDir);
  if (!credentials) return { ...EMPTY, error: 'credentials' };
  // The seat service validates client metadata against the installed CLI version.
  const version = await readCliVersion();
  if (!version) return { ...EMPTY, error: 'provider' };
  try {
    const response = await fetch(
      `${credentials.apiServerUrl.replace(/\/+$/, '')}/exa.seat_management_pb.SeatManagementService/GetUserStatus`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.apiKey}`,
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
        },
        body: JSON.stringify({
          metadata: {
            apiKey: credentials.apiKey,
            ideName: 'devin-cli',
            ideVersion: version,
            extensionName: 'devin-cli',
            extensionVersion: version,
          },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (response.status === 401 || response.status === 403) return { ...EMPTY, error: 'auth' };
    if (response.ok) {
      const parsed = parseDevinAccountUsage(await response.json(), Date.now());
      if (parsed.available) return parsed;
    }
  } catch {
    // The caller can show a timestamped last observation after a provider failure.
  }
  return { ...EMPTY, error: 'provider' };
}
