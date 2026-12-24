import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';

import { wrapInAgentRoom } from '@/shared/agent-rooms.js';
import type { ProviderModelOption } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * Codex subscription account and its usage windows, read from Codex itself.
 *
 * Why the app-server and not the chat stream: Codex writes `rate_limits` into
 * its session files only after a turn, so until someone chats the numbers
 * would be missing or hours old. `codex app-server` answers
 * `account/rateLimits/read` from the ChatGPT backend on demand - it reads the
 * meter, it does not spend the quota it shows - and `account/read` gives the
 * signed-in email and plan. It also refreshes the login through the same
 * ~/.codex/auth.json the chat runtime uses, so there is still exactly one
 * token chain on this machine (a second copy of a Codex login elsewhere would
 * rotate it away - that is why the login here is its own, not a copied file).
 */

type CodexUsageWindow = {
  /** `session` = 5-hour window, `weekly_all` = 7-day window (same kinds as Claude's). */
  kind: string;
  percent: number;
  resetsAt: string | null;
  windowMinutes: number | null;
  expired: boolean;
};

type CodexCredits = {
  /** `false` = платёжный ресурс подписки исчерпан (инцидент 04.12.26 у Дениса). */
  hasCredits: boolean | null;
  unlimited: boolean;
  balance: string | null;
};

type CodexAccountLimits = {
  available: boolean;
  email: string | null;
  planType: string | null;
  fetchedAtMs: number | null;
  limits: CodexUsageWindow[];
  /** Платёжные кредиты аккаунта; `null` — Codex не сообщил. */
  credits: CodexCredits | null;
  /** `ordinaryUsageAllowed` из app-server: можно ли сейчас работать вообще. */
  usageAllowed: boolean | null;
  /** Какой лимит достигнут (`rateLimitReachedType`), пока не сброшен. */
  reachedType: string | null;
  /** Бесплатные ресет-кредиты от OpenAI («Full reset»), сколько доступно. */
  resetsAvailable: number | null;
  resetCredit: { id: string; expiresAt: string | null } | null;
  accountBinding: string | null;
  additionalLimits: Array<{ label: string; limits: CodexUsageWindow[] }>;
  spendControlReached: boolean;
  spendControl: CodexUsageWindow | null;
  error?: string;
};

type RateLimitWindowPayload = {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
};

type RateLimitSnapshotPayload = {
  limitId?: string | null;
  limitName?: string | null;
  normalModelSlug?: string | null;
  spendControlReached?: boolean | null;
  individualLimit?: { remainingPercent: number; resetsAt: number } | null;
  primary?: RateLimitWindowPayload | null;
  secondary?: RateLimitWindowPayload | null;
  credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
};

type JsonRpcMessage = {
  method?: string;
  params?: Record<string, unknown>;
  id?: number;
  result?: Record<string, unknown>;
  error?: { message?: string };
};

/** A fresh read at most this often: the panel polls, the backend is not ours to hammer. */
const CACHE_TTL_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;

let cached: { key: string; checkedAt: number; value: CodexAccountLimits } | null = null;
const inFlight = new Map<string, Promise<CodexAccountLimits>>();

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

/**
 * The same native binary @openai/codex-sdk runs for chats, so the limits
 * reader never drifts to another Codex version than the one chatting.
 * Falls back to `codex` on PATH when the platform package is not installed.
 */
export function resolveCodexBinary(): string {
  try {
    const sdkRequire = createRequire(import.meta.url);
    const codexRequire = createRequire(sdkRequire.resolve('@openai/codex/package.json'));
    const platformPackage = `@openai/codex-${process.platform}-${process.arch}`;
    const vendorRoot = path.join(path.dirname(codexRequire.resolve(`${platformPackage}/package.json`)), 'vendor');
    const triple = process.platform === 'linux'
      ? `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-musl`
      : `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`;
    const binary = path.join(vendorRoot, triple, 'bin', 'codex');
    if (existsSync(binary)) {
      return binary;
    }
  } catch {
    // Platform package missing - PATH below.
  }
  return 'codex';
}

function windowKind(minutes: number | null | undefined): string {
  if (minutes === 300) return 'session';
  if (minutes === 10080) return 'weekly_all';
  return 'other';
}

function toUsageWindow(window: RateLimitWindowPayload | null | undefined, now: number): CodexUsageWindow | null {
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) {
    return null;
  }
  const resetsAtMs = typeof window.resetsAt === 'number' ? window.resetsAt * 1000 : Number.NaN;
  return {
    kind: windowKind(window.windowDurationMins),
    percent: Math.max(0, Math.min(100, window.usedPercent)),
    resetsAt: Number.isFinite(resetsAtMs) ? new Date(resetsAtMs).toISOString() : null,
    windowMinutes: window.windowDurationMins ?? null,
    expired: Number.isFinite(resetsAtMs) ? resetsAtMs <= now : false,
  };
}

/** Providers use the same short-lived app-server for account reads and native history operations. */
export async function withCodexAppServer<T>(
  purpose: string,
  action: (call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>,
  options?: {
    timeoutMs: number;
    onNote: (method: string, params: Record<string, unknown>) => void;
    onFailure: (error: Error) => void;
  },
): Promise<T> {
  const room = wrapInAgentRoom(resolveCodexBinary(), ['app-server'], {
    ...process.env, CODEX_HOME: codexHome(),
  }, purpose);
  const child = spawn(room.command, room.args, { env: room.env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }>();
  let nextId = 0;
  let failure: Error | null = null;
  const fail = (error: Error) => {
    failure = error;
    options?.onFailure(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', () => fail(new Error('Codex завершил соединение.')));
  const timer = setTimeout(() => fail(new Error('Codex не ответил вовремя.')), options?.timeoutMs ?? REQUEST_TIMEOUT_MS);
  lines.on('line', (line) => {
    let message: JsonRpcMessage;
    try { message = JSON.parse(line) as JsonRpcMessage; } catch { return; }
    if (message.method) {
      if (message.id == null) options?.onNote(message.method, message.params ?? {});
      else send({ id: message.id, error: { code: -32601, message: 'Unsupported request' } });
      return;
    }
    if (typeof message.id !== 'number') return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message ?? 'Codex отклонил запрос.'));
    else request.resolve(message.result ?? {});
  });
  const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const call = (method: string, params?: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (failure) {
      reject(failure);
      return;
    }
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

  try {
    await call('initialize', { clientInfo: { name: 'cloudcli', version: '1' }, ...(options && { capabilities: { experimentalApi: true } }) });
    send({ method: 'initialized' });
    return await action(call);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill();
  }
}

const EMPTY: CodexAccountLimits = {
  available: false, email: null, planType: null, fetchedAtMs: null, limits: [],
  credits: null, usageAllowed: null, reachedType: null, resetsAvailable: null,
  resetCredit: null, accountBinding: null, additionalLimits: [], spendControlReached: false, spendControl: null,
};

function windows(snapshot: RateLimitSnapshotPayload | undefined, now: number) {
  return [toUsageWindow(snapshot?.primary, now), toUsageWindow(snapshot?.secondary, now)]
    .filter((window): window is CodexUsageWindow => window !== null);
}

/** The providers adapter and reset handler use this to preserve the account and bucket boundaries. */
export function parseCodexUsage(accountRead: Record<string, unknown>, usage: Record<string, unknown>, now: number): CodexAccountLimits {
  const account = accountRead.account as { type?: string; email?: string | null; planType?: string } | null;
  if (account?.type !== 'chatgpt') return EMPTY;
  const routing = accountRead.workspaceRouting as { chatgptAccountId?: string } | null;
  const accountId = routing?.chatgptAccountId ?? usage.accountId;
  if (usage.accountId && routing?.chatgptAccountId && usage.accountId !== routing.chatgptAccountId) {
    return { ...EMPTY, available: true, error: 'Codex вернул лимиты другого аккаунта.' };
  }
  const buckets = (usage.rateLimitsByLimitId ?? {}) as Record<string, RateLimitSnapshotPayload>;
  const snapshot = buckets.codex ?? usage.rateLimits as RateLimitSnapshotPayload | undefined;
  const spendControl = snapshot?.individualLimit;
  const resets = usage.rateLimitResetCredits as {
    availableCount?: number;
    credits?: Array<{ id: string; expiresAt?: number | null; status: string; resetType: string }> | null;
  } | null;
  const credit = resets?.credits?.find((item) =>
    item.id && item.status === 'available' && item.resetType === 'codexRateLimits'
    && (!item.expiresAt || item.expiresAt * 1000 > now));
  return {
    ...EMPTY,
    available: true,
    email: account.email ?? null,
    planType: snapshot?.planType ?? account.planType ?? null,
    fetchedAtMs: snapshot ? now : null,
    limits: windows(snapshot, now),
    additionalLimits: Object.entries(buckets).flatMap(([id, bucket]) => {
      if (id === 'codex' || bucket.limitId === 'codex') return [];
      const limits = windows(bucket, now);
      return limits.length ? [{ label: bucket.limitName || bucket.normalModelSlug || 'Отдельная квота Codex', limits }] : [];
    }),
    credits: snapshot?.credits ? {
      hasCredits: snapshot.credits.hasCredits ?? null,
      unlimited: snapshot.credits.unlimited === true,
      balance: snapshot.credits.balance ?? null,
    } : null,
    usageAllowed: typeof usage.ordinaryUsageAllowed === 'boolean' ? usage.ordinaryUsageAllowed : null,
    reachedType: snapshot?.rateLimitReachedType ?? null,
    spendControlReached: snapshot?.spendControlReached === true,
    spendControl: spendControl ? toUsageWindow({ usedPercent: 100 - spendControl.remainingPercent, resetsAt: spendControl.resetsAt }, now) : null,
    resetsAvailable: typeof resets?.availableCount === 'number' ? resets.availableCount : null,
    resetCredit: credit ? { id: credit.id, expiresAt: credit.expiresAt ? new Date(credit.expiresAt * 1000).toISOString() : null } : null,
    accountBinding: typeof accountId === 'string' ? accountId : null,
  };
}

async function queryAppServer(): Promise<CodexAccountLimits> {
  try {
    return await withCodexAppServer('codexlim', async (call) => {
      const account = await call('account/read', { refreshToken: false });
      try {
        return parseCodexUsage(account, await call('account/rateLimits/read'), Date.now());
      } catch {
        return { ...parseCodexUsage(account, {}, Date.now()), error: 'Codex не вернул данные о расходе.' };
      }
    });
  } catch {
    return { ...EMPTY, error: 'Не удалось связаться с Codex.' };
  }
}

type CodexModelList = {
  models: Pick<ProviderModelOption, 'value' | 'effort' | 'serviceTiers'>[];
  defaultId: string;
};

/** Normalize the account catalog for the Codex picker and runtime effort validation. */
export function parseCodexModelList(data: unknown): CodexModelList | null {
  if (!Array.isArray(data)) return null;
  const models: CodexModelList['models'] = [];
  let defaultId: string | undefined;
  for (const row of data) {
    const model = readObjectRecord(row);
    const id = readOptionalString(model?.id);
    if (!model || !id || model.hidden) continue;
    if (model.isDefault) defaultId ??= id;

    // Older servers omit the field. An explicit empty list, however, must
    // override any historical effort choices for the same model.
    const option: CodexModelList['models'][number] = { value: id };
    if (Array.isArray(model.supportedReasoningEfforts)) {
      const values: NonNullable<ProviderModelOption['effort']>['values'] = [];
      for (const entry of model.supportedReasoningEfforts) {
        const level = readObjectRecord(entry);
        const value = readOptionalString(level?.reasoningEffort);
        if (!value || value === 'default' || value.length > 32 || values.some((v) => v.value === value)) continue;
        const description = readOptionalString(level?.description);
        values.push(description ? { value, description } : { value });
      }
      const preferred = readOptionalString(model.defaultReasoningEffort);
      option.effort = values.some((v) => v.value === preferred) ? { values, default: preferred } : { values };
    }
    const fast = Array.isArray(model.serviceTiers)
      ? model.serviceTiers.some((tier) => (readObjectRecord(tier)?.id ?? tier) === 'priority')
      : Array.isArray(model.additionalSpeedTiers) && model.additionalSpeedTiers.includes('fast');
    if (fast) {
      option.serviceTiers = ['priority'];
    }
    models.push(option);
  }
  return models.length ? { models, defaultId: defaultId ?? models[0].value } : null;
}

const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
let modelListCache: { at: number; list: CodexModelList } | null = null;
let modelListInFlight: Promise<CodexModelList | null> | null = null;

/** One short-lived app-server: `model/list` returns the models this login may use. */
async function queryModelList(): Promise<CodexModelList | null> {
  try {
    return await withCodexAppServer('codexmod', async (call) => {
      const result = await call('model/list', {});
      return parseCodexModelList(result.data);
    });
  } catch {
    return null;
  }
}

/**
 * Models the signed-in Codex account accepts, from Codex itself (10 min cache).
 * A ChatGPT login refuses API-only models (29.09.26: `gpt-5.4` → 400 "not
 * supported when using Codex with a ChatGPT account"), so the picker must not
 * offer them. `null` - no login or no answer: the caller keeps its catalog.
 *
 * Consumer: codex-models.provider.ts (model picker catalog).
 */
export async function readCodexModelList(): Promise<CodexModelList | null> {
  if (!existsSync(path.join(codexHome(), 'auth.json'))) {
    return null;
  }
  if (modelListCache && Date.now() - modelListCache.at < MODEL_LIST_TTL_MS) {
    return modelListCache.list;
  }
  if (!modelListInFlight) {
    modelListInFlight = queryModelList()
      .then((list) => {
        if (list) modelListCache = { at: Date.now(), list };
        return list ?? modelListCache?.list ?? null;
      })
      .finally(() => {
        modelListInFlight = null;
      });
  }
  return modelListInFlight;
}

/**
 * Codex account (email, plan) and its 5-hour / weekly windows, cached for two
 * minutes with one read in flight at a time. Without ~/.codex/auth.json it
 * answers `available: false` at once, without starting Codex.
 *
 * Consumer: user module (GET /api/user/codex-account) - the sidebar account
 * switcher and the "Расход" panel.
 */
export async function readCodexAccountLimits(refresh = false): Promise<CodexAccountLimits> {
  let key: string;
  try {
    const authPath = path.join(codexHome(), 'auth.json');
    const stat = statSync(authPath);
    key = `${authPath}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    cached = null;
    return EMPTY;
  }
  if (cached?.key === key && Date.now() - cached.checkedAt < (refresh ? 5_000 : cached.value.error ? 15_000 : CACHE_TTL_MS)) {
    return cached.value;
  }
  const existing = inFlight.get(key);
  if (existing) return existing;
  const request = queryAppServer()
    .then((fresh) => {
      const previous = cached?.key === key ? cached.value : null;
      const value = !fresh.fetchedAtMs && previous?.fetchedAtMs && fresh.error
        ? { ...previous, error: fresh.error } : fresh;
      cached = { key, checkedAt: Date.now(), value };
      return value;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

/** The providers Usage adapter exposes only an opaque account-and-credit confirmation. */
export function codexResetConfirmation(usage: CodexAccountLimits): string | null {
  if (!usage.accountBinding || !usage.resetCredit || !usage.resetsAvailable) return null;
  return createHash('sha256')
    .update(JSON.stringify([usage.accountBinding, usage.resetCredit.id, usage.resetsAvailable]))
    .digest('hex');
}

/** The Usage service checks the confirmed snapshot again before redeeming its specific credit. */
export async function redeemCodexReset(confirmation: string): Promise<string> {
  try {
    return await withCodexAppServer('codexlim', async (call) => {
      const account = await call('account/read', { refreshToken: false });
      const usage = parseCodexUsage(account, await call('account/rateLimits/read'), Date.now());
      if (!usage.resetCredit || codexResetConfirmation(usage) !== confirmation) return 'changed';
      // Stable across retries, concurrent web processes, and restarts.
      const digest = createHash('sha256').update(JSON.stringify([usage.accountBinding, usage.resetCredit.id])).digest('hex');
      const idempotencyKey = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      const result = await call('account/rateLimitResetCredit/consume', { idempotencyKey, creditId: usage.resetCredit.id });
      return typeof result.outcome === 'string' ? result.outcome : 'unknown';
    });
  } catch {
    return 'unknown';
  } finally {
    await Promise.allSettled(inFlight.values());
    cached = null;
  }
}
