import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge } from 'lucide-react';

import { cn } from '../../../../lib/utils';
import { Dialog, DialogContent, DialogTitle } from '../../../../shared/view/ui';
import type { CodexAccount, CodexUsageWindow } from '../../../../hooks/useCodexAccount';

const WINDOW_LABELS: Record<string, string> = {
  session: '5 часов',
  weekly_all: 'Неделя',
};

const severityClass = (percent: number): string =>
  percent >= 100 ? 'bg-destructive' : percent >= 75 ? 'bg-amber-500' : 'bg-primary';

function formatResetAt(resetsAt: string | null): { inWords: string | null; exact: string | null } {
  if (!resetsAt) {
    return { inWords: null, exact: null };
  }
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) {
    return { inWords: null, exact: null };
  }
  const left = at - Date.now();
  if (left <= 0) {
    return { inWords: null, exact: null };
  }
  const minutes = Math.round(left / 60000);
  const inWords =
    minutes < 60
      ? `${minutes} мин`
      : minutes < 60 * 24
        ? `${Math.round(minutes / 60)} ч`
        : `${Math.round(minutes / (60 * 24))} дн`;
  const exact = new Date(at).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
  return { inWords, exact };
}

/**
 * Тонкая кнопка в сайдбаре («Codex» + худшее окно) → модалка по центру экрана
 * с расходом подписки: 5-часовое и недельное окно, сброс, кредиты и флаг
 * «работать нельзя» (инцидент 04.12.26: процент окна ≠ доступность).
 */
export default function CodexUsageDialog({ account }: { account: CodexAccount }) {
  const { t } = useTranslation('sidebar');
  const [open, setOpen] = useState(false);

  const windows = (account.limits ?? []).filter(
    (limit) => !limit.expired && WINDOW_LABELS[limit.kind],
  );
  const worst = windows.reduce<number>((max, limit) => Math.max(max, limit.percent), 0);
  const blocked = account.usageAllowed === false || Boolean(account.reachedType);
  const noCredits = account.credits?.hasCredits === false;

  const fetchedLabel = account.fetchedAtMs
    ? t('usage.codexFetchedAt', {
        defaultValue: 'Обновлено {{time}} назад',
        time: `${Math.max(0, Math.round((Date.now() - account.fetchedAtMs) / 60000))} мин`,
      })
    : null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full flex-shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5 text-[11px] transition-colors hover:bg-accent/50"
        title={t('usage.codexOpen', { defaultValue: 'Расход подписки Codex — подробнее' })}
      >
        <Gauge className={cn('h-3.5 w-3.5 flex-shrink-0', blocked ? 'text-destructive' : 'text-muted-foreground')} />
        <span className="text-foreground">Codex</span>
        <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
          <div className={cn('h-full rounded-full', severityClass(worst))} style={{ width: `${worst}%` }} />
        </div>
        <span className="flex-shrink-0 tabular-nums text-muted-foreground">{worst}%</span>
        {blocked && (
          <span className="flex-shrink-0 text-[10px] font-medium text-destructive">
            {t('usage.codexBlockedShort', { defaultValue: 'стоп' })}
          </span>
        )}
      </button>

      <DialogContent className="w-[calc(100vw-2rem)] max-w-sm p-5 sm:max-w-md">
        <DialogTitle className="text-base font-semibold">
          {t('usage.codexTitle', { defaultValue: 'Расход Codex' })}
        </DialogTitle>
        {(account.planType || account.email) && (
          <p className="mt-0.5 text-xs text-muted-foreground">
            {[account.planType, account.email].filter(Boolean).join(' · ')}
          </p>
        )}

        {blocked && (
          <p className="mt-3 rounded-md bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive">
            {noCredits
              ? t('usage.codexBlockedNoCredits', { defaultValue: 'Лимит Codex исчерпан, кредитов для продолжения нет — работа до сброса окна' })
              : t('usage.codexBlocked', { defaultValue: 'Лимит Codex исчерпан — работа недоступна до сброса' })}
          </p>
        )}

        <div className="mt-4 space-y-4">
          {windows.map((limit: CodexUsageWindow) => {
            const { inWords, exact } = formatResetAt(limit.resetsAt);
            return (
              <div key={limit.kind}>
                <div className="mb-1 flex items-baseline justify-between text-sm">
                  <span className="text-foreground">
                    {WINDOW_LABELS[limit.kind] ?? limit.kind}
                  </span>
                  <span className="tabular-nums text-muted-foreground">{limit.percent}%</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn('h-full rounded-full transition-[width]', severityClass(limit.percent))}
                    style={{ width: `${limit.percent}%` }}
                  />
                </div>
                {inWords && (
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {t('usage.codexResetsAt', {
                      defaultValue: 'Сброс через {{time}} ({{exact}})',
                      time: inWords,
                      exact: exact ?? '',
                    })}
                  </p>
                )}
              </div>
            );
          })}
          {windows.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('usage.codexNoData', { defaultValue: 'Окон расхода нет — лимиты не задействованы' })}
            </p>
          )}
        </div>

        <div className="mt-4 space-y-1 border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
          {noCredits && !blocked && (
            <p>{t('usage.codexNoCredits', { defaultValue: 'Платёжных кредитов сверх окон нет' })}</p>
          )}
          {(account.resetsAvailable ?? 0) > 0 && (
            <p>
              {t('usage.codexResetsAvailable', {
                defaultValue: 'Бесплатных сбросов лимита: {{count}}',
                count: account.resetsAvailable ?? 0,
              })}
            </p>
          )}
          {fetchedLabel && <p className="text-muted-foreground/70">{fetchedLabel}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
