import type { AccountUsage, UsageAccountKey, UsageLimit } from '../../../../shared/account-usage.js';
import { devinConnectionsDb } from '@/modules/database/index.js';
import { AppError, OPEN_REGISTRATION, isCodexAllowedForWebUser, isPlatformOwnerWebUser } from '@/shared/utils.js';
import { codexResetConfirmation, readCodexAccountLimits, redeemCodexReset } from './codex-account-limits.service.js';
import { readDevinAccountLimits } from './devin-account-limits.service.js';
import { readGeminiAccountLimits } from './gemini-account-limits.service.js';
import { devinConnectionsService } from './devin-connections.service.js';

const CODEX_SETTINGS = 'https://chatgpt.com/codex/settings/usage';
const DEVIN_SETTINGS = 'https://app.devin.ai/settings/usage';
const GEMINI_SETTINGS = 'https://one.google.com/';

const CODEX_PLANS: Record<string, string> = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro 100', promax: 'Pro 200',
  team: 'Business', business: 'Business', self_serve_business_prolite: 'Business · Pro',
  self_serve_business_usage_based: 'Business · гибкая оплата', ent26: 'Enterprise',
  enterprise_cbp_automation: 'Enterprise', enterprise_cbp_usage_based: 'Enterprise',
  enterprise: 'Enterprise', edu: 'Edu', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro',
};

const DEVIN_PLANS: Record<string, string> = {
  free: 'Free', pro: 'Pro', max: 'Max', team: 'Teams', teams: 'Teams', enterprise: 'Enterprise',
  'enterprise self-serve': 'Enterprise Self-Serve', 'enterprise contracted': 'Enterprise',
};

function windowLabel(minutes: number | null): string {
  if (minutes === 300) return 'Пятичасовой лимит';
  if (minutes === 1440) return 'Дневной лимит';
  if (minutes === 10080) return 'Недельный лимит';
  if (minutes === 43200) return 'Месячный лимит';
  if (minutes && minutes % 60 === 0) return `Лимит на ${minutes / 60} ч`;
  return minutes ? `Лимит на ${minutes} мин` : 'Лимит подписки';
}

function makeWindow(
  window: { percent: number; windowMinutes: number | null; resetsAt: string | null },
  id: string,
  scope: string | null = null,
): UsageLimit {
  return {
    id, scope, label: windowLabel(window.windowMinutes), unit: 'percent',
    used: window.percent, remaining: 100 - window.percent, total: 100, resetsAt: window.resetsAt,
  };
}

function resetAllowed(userId: number): boolean {
  return !OPEN_REGISTRATION || isPlatformOwnerWebUser(userId);
}

async function codexUsage(userId: number, refresh: boolean): Promise<AccountUsage> {
  if (!isCodexAllowedForWebUser(userId)) throw new AppError('Аккаунт недоступен.', { statusCode: 403 });
  const data = await readCodexAccountLimits(refresh);
  const resources: AccountUsage['resources'] = [];
  if (data.credits) resources.push({
    label: 'Платёжные кредиты',
    value: data.credits.unlimited ? 'Без ограничения'
      : data.credits.hasCredits === false ? 'Нет'
      : data.credits.balance ?? (data.credits.hasCredits ? 'Доступны' : 'Нет данных'),
  });
  const limits = data.limits.map((window, i) => makeWindow(window, `codex-${i}`));
  const reset = data.resetsAvailable === null ? null : {
    count: data.resetsAvailable,
    confirmation: resetAllowed(userId) && !data.error && limits.length ? codexResetConfirmation(data) : null,
    expiresAt: data.resetCredit?.expiresAt ?? null,
    windows: limits.map(({ label }) => label),
  };
  const blockedByWorkspace = data.spendControlReached || data.reachedType?.startsWith('workspace_');
  const quotaReached = data.usageAllowed === false || Boolean(data.reachedType);
  const paidReserve = data.credits?.unlimited || data.credits?.hasCredits;
  const availability: AccountUsage['availability'] = data.error ? 'unknown'
    : !data.available || blockedByWorkspace ? 'blocked'
    : quotaReached ? paidReserve ? 'limited' : data.credits?.hasCredits === false ? 'blocked' : 'limited'
    : data.usageAllowed === true ? 'ready' : 'unknown';
  const reason = data.error ?? (!data.available ? 'Требуется вход в Codex.'
    : blockedByWorkspace ? 'Достигнуто ограничение рабочего пространства ChatGPT.'
    : quotaReached ? (paidReserve ? 'Квота подписки исчерпана. Для поддерживаемых запросов доступны кредиты.'
      : 'Достигнут лимит включённой квоты.') : null);
  const noFiveHour = !data.error && data.fetchedAtMs && !data.limits.some((limit) => limit.windowMinutes === 300);
  const detail = noFiveHour
    ? data.planType === 'self_serve_business_prolite' && data.limits.some((limit) => limit.windowMinutes === 10080)
      ? 'Для этого аккаунта Codex возвращает недельное окно.'
      : 'Данных о пятичасовом окне пока нет.'
    : null;
  return {
    key: 'codex', provider: 'codex', account: data.email,
    plan: data.planType ? CODEX_PLANS[data.planType] ?? null : null,
    availability, reason, detail, limits: [
      ...limits,
      ...(data.spendControl ? [{ ...makeWindow(data.spendControl, 'codex-workspace-spend'), label: 'Бюджет участника', scope: 'Рабочее пространство' }] : []),
      ...data.additionalLimits.flatMap((bucket, i) => bucket.limits.map((window, j) =>
        makeWindow(window, `codex-extra-${i}-${j}`, bucket.label))),
    ],
    resources, fetchedAt: data.fetchedAtMs, stale: Boolean(data.error && data.fetchedAtMs),
    settingsUrl: CODEX_SETTINGS, reset,
  };
}

async function devinUsage(key: `devin:${number}`, refresh: boolean): Promise<AccountUsage> {
  const id = Number(key.slice(6));
  const connection = id === 0 ? devinConnectionsDb.pickAvailable() : devinConnectionsDb.getById(id);
  if (id !== 0 && !connection?.enabled) throw new AppError('Аккаунт Devin недоступен.', { statusCode: 404 });
  const data = await readDevinAccountLimits(connection?.xdg_data_home, refresh);
  const view = connection ? devinConnectionsService.listConnections().find((item) => item.id === connection.id) : null;
  const cooldown = view?.cooldownUntil ? Date.parse(view.cooldownUntil.replace(' ', 'T') + 'Z') : 0;
  const exhausted = data.limits.some((limit) => !limit.expired && limit.percent >= 100);
  const authFailed = view?.health === 'auth_failed' || data.error === 'auth' || data.error === 'credentials';
  const limited = exhausted || (!data.limits.length && Boolean(view?.paidQuotaExhausted)) || cooldown > Date.now();
  const plan = data.planName ? DEVIN_PLANS[data.planName.trim().toLowerCase()] ?? null : null;
  const availability = authFailed ? 'blocked' : limited ? 'limited'
    : data.error || !data.limits.length ? 'unknown' : 'ready';
  const retryAt = cooldown > Date.now() ? new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(cooldown) : null;
  const reason = authFailed ? 'Требуется авторизация аккаунта Devin.'
    : retryAt ? `Devin временно ограничил запросы. Повторная проверка после ${retryAt} UTC.`
    : limited ? 'Есть ограничение на платные запросы. Доступность бесплатных моделей зависит от аккаунта.'
    : data.error ? 'Devin не вернул данные о расходе.' : null;
  return {
    key, provider: 'devin', account: data.email ?? connection?.account_email ?? connection?.name ?? null,
    plan, availability, reason,
    detail: !data.limits.length && !data.error ? 'Devin не предоставил числовую квоту для этого аккаунта.' : null,
    limits: data.limits.map((window) => makeWindow(window, window.kind)),
    resources: [{ label: 'Баланс доп. расхода', value: data.overageBalanceUsd === undefined
      ? 'Нет данных' : new Intl.NumberFormat('ru', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(data.overageBalanceUsd) }],
    fetchedAt: data.fetchedAtMs, stale: data.stale === true, settingsUrl: DEVIN_SETTINGS, reset: null,
  };
}

async function geminiUsage(): Promise<AccountUsage> {
  const data = await readGeminiAccountLimits(false);
  const limits: UsageLimit[] = data.groups.flatMap((group, i) =>
    group.buckets.filter((bucket) => !bucket.disabled).map((bucket, j) => ({
      id: `gemini-${i}-${j}`, scope: group.name || null,
      label: bucket.window === 'weekly' ? 'Недельный лимит'
        : bucket.window === '5h' ? 'Пятичасовой лимит'
        : bucket.name || 'Лимит подписки',
      unit: 'percent',
      used: Math.round((1 - bucket.remainingFraction) * 100),
      remaining: Math.round(bucket.remainingFraction * 100),
      total: 100, resetsAt: bucket.resetsAt,
    })));
  const exhausted = limits.filter((limit) => limit.remaining === 0);
  const soonestReset = exhausted.map((limit) => limit.resetsAt).filter(Boolean).sort()[0] ?? null;
  const availability: AccountUsage['availability'] = data.error ? 'unknown'
    : !data.available ? 'blocked'
    : exhausted.length ? 'limited' : 'ready';
  const retryAt = soonestReset
    ? new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(Date.parse(soonestReset))
    : null;
  const reason = data.error ?? (!data.available ? 'Требуется вход в Antigravity CLI (agy login).'
    : exhausted.length ? `Включённая квота исчерпана.${retryAt ? ` Сброс: ${retryAt} UTC.` : ''}` : null);
  return {
    key: 'gemini', provider: 'gemini', account: data.email,
    plan: null, availability, reason,
    detail: data.error ? 'Antigravity CLI не вернул данные о расходе.' : null,
    limits,
    resources: data.groups.map((group) => ({
      label: group.name || 'Группа моделей',
      value: group.description.replace(/^Models within this group:\s*/i, '') || 'Нет данных',
    })),
    fetchedAt: data.fetchedAtMs, stale: Boolean(data.error && data.fetchedAtMs),
    settingsUrl: GEMINI_SETTINGS, reset: null,
  };
}

/** The user module uses this read for a single account selected in the sidebar. */
export function readAccountUsage(userId: number, key: UsageAccountKey, refresh: boolean): Promise<AccountUsage> {
  if (key === 'gemini') return geminiUsage();
  return key === 'codex' ? codexUsage(userId, refresh) : devinUsage(key, refresh);
}

let resetInFlight = false;

/** The user module calls this only after explicit confirmation on the account's Usage panel. */
export async function resetCodexUsage(userId: number, confirmation: string) {
  if (!resetAllowed(userId)) throw new AppError('Сброс доступен владельцу площадки.', { statusCode: 403 });
  if (resetInFlight) throw new AppError('Сброс уже выполняется.', { statusCode: 409 });
  resetInFlight = true;
  try {
    const outcome = await redeemCodexReset(confirmation);
    return { outcome, usage: await codexUsage(userId, true) };
  } finally {
    resetInFlight = false;
  }
}
