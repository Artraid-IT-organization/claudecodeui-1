import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useCodexAccount, useSelectedChatProvider } from '../../../../hooks/useCodexAccount';
import { api } from '../../../../utils/api';

import { UsageLimitsView, type UsageLimitsPayload, type UsageLimit } from './UsageLimitsView';

/**
 * Сервер берёт проценты у Anthropic (как `/usage`) и держит их минуту,
 * поэтому раз в две минуты — достаточно свежо и без лишних запросов.
 */
const REFRESH_INTERVAL_MS = 2 * 60 * 1000;
const EMPTY_RETRY_INTERVAL_MS = 30 * 1000;

// Показываем только два окна: пятичасовое и недельное. Лимит конкретной модели
// Егору не нужен («лимиты fable не нужно показывать, а вот 7 дней и 5 часов
// нужны»); сервер отдаёт все окна — отбор дело показа, а не источника.
const VISIBLE_KINDS = ['session', 'weekly_all'];
/**
 * Лимиты подписки Claude: окно на пять часов и недельное — как `/usage`.
 *
 * Числа даёт сервер (`GET /api/user/usage-limits`: официальный запрос по входу
 * именно этого пользователя, запасной путь — кэш CLI). Окно, которое уже
 * сбросилось, не показывается вовсе: лучше ничего, чем неверное число.
 * Показывается только при выбранном Claude — у Devin и Codex таких окон нет.
 */
function codexSeverity(percent: number): string {
  return percent >= 100 ? 'critical' : percent >= 75 ? 'warning' : 'normal';
}

/**
 * Панель «Расход»: окна выбранного помощника — 5 ч и неделя.
 *
 * Claude — `GET /api/user/usage-limits` (официальный запрос по входу).
 * Codex — `useCodexAccount` (`account/rateLimits/read` через app-server):
 * кроме процентов там `ordinaryUsageAllowed` и `credits`, то есть видно и
 * «подписка исчерпана», а не только проценты окон (инцидент Дениса 04.12.26:
 * работа стояла именно из-за credits, хотя окно было 97%, а не 100%).
 */
export default function SidebarUsageLimits() {
  const { t } = useTranslation('sidebar');
  const [payload, setPayload] = useState<UsageLimitsPayload | null>(null);
  const provider = useSelectedChatProvider();
  const isClaudeSelected = provider === 'claude';
  const isCodexSelected = provider === 'codex';
  const codexAccount = useCodexAccount();

  const load = useCallback(async () => {
    try {
      const response = await api.user.usageLimits();
      if (!response.ok) {
        return;
      }
      setPayload((await response.json()) as UsageLimitsPayload);
    } catch {
      // Расход — справочная величина: молчаливый пропуск лучше, чем ошибка
      // на весь экран из-за неё.
    }
  }, []);

  const rows = (payload?.limits ?? []).filter(
    (limit) => !limit.expired && VISIBLE_KINDS.includes(limit.kind),
  );
  const hasRows = rows.length > 0;

  useEffect(() => {
    void load();
  }, [load]);

  // Пусто — значит, ключ входа аккаунта просрочен (аккаунт долго простаивал) и
  // сервер не вправе его продлить. Ключ обновится сам с первым сообщением, и
  // тогда панель должна появиться за секунды, а не через две минуты.
  useEffect(() => {
    const timer = window.setInterval(
      () => void load(),
      hasRows ? REFRESH_INTERVAL_MS : EMPTY_RETRY_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [load, hasRows]);

  // Телефон усыпляет таймеры свёрнутого приложения: без этого после
  // возвращения на экран висит ответ, полученный до сна.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  // Codex: окна того же вида из `account/rateLimits/read` + флаг «работать
  // нельзя», который проценты окон сами по себе не показывают.
  if (isCodexSelected) {
    if (!codexAccount?.available) {
      return null;
    }
    const codexRows: UsageLimit[] = (codexAccount.limits ?? [])
      .filter((limit) => !limit.expired && VISIBLE_KINDS.includes(limit.kind))
      .map((limit) => ({
        kind: limit.kind,
        percent: limit.percent,
        severity: codexSeverity(limit.percent),
        resetsAt: limit.resetsAt,
        modelName: null,
        expired: limit.expired,
      }));
    // `hasCredits:false` сам по себе работу не останавливает — это платёжный
    // резерв ПОВЕРХ окон, а не сама квота (04.12: кредитов нет, но
    // ordinaryUsageAllowed=true и окна свободны). Блокирует только
    // usageAllowed=false / достигнутый лимит; отсутствие кредитов тогда —
    // пояснение «запасного ресурса нет», а не самостоятельная тревога.
    const blocked = codexAccount.usageAllowed === false || Boolean(codexAccount.reachedType);
    const banner = blocked
      ? codexAccount.credits?.hasCredits === false
        ? t('usage.codexBlockedNoCredits', { defaultValue: 'Лимит Codex исчерпан, кредитов для продолжения нет — работа до сброса окна' })
        : t('usage.codexBlocked', { defaultValue: 'Лимит Codex исчерпан — работа недоступна до сброса' })
      : null;
    if (codexRows.length === 0 && !banner) {
      return null;
    }
    return (
      <UsageLimitsView
        rows={codexRows}
        fetchedAtMs={codexAccount.fetchedAtMs}
        t={t}
        banner={banner}
      />
    );
  }

  if (!isClaudeSelected || !hasRows) {
    return null;
  }

  return <UsageLimitsView rows={rows} fetchedAtMs={payload?.fetchedAtMs ?? null} t={t} />;
}
