import { ArrowLeft, ExternalLink, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { AccountUsage, UsageLimit } from '../../../../../shared/account-usage';

const stateLabel = {
  ready: 'Доступен',
  limited: 'С ограничениями',
  blocked: 'Недоступен',
  unknown: 'Статус неизвестен',
};

export const usageStateColor = {
  ready: 'bg-emerald-500',
  limited: 'bg-amber-500',
  blocked: 'bg-rose-500',
  unknown: 'bg-muted-foreground/50',
};

const number = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });
const shortDate = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
const exactDate = new Intl.DateTimeFormat('ru', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  second: '2-digit', timeZoneName: 'short',
});

function LimitRow({ limit, now }: { limit: UsageLimit; now: number }) {
  const progress = limit.total && limit.total > 0 ? Math.max(0, Math.min(100, limit.used / limit.total * 100)) : null;
  const resetAt = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN;
  const minutes = Math.ceil((resetAt - now) / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const countdown = minutes <= 0 ? 'Ожидаем обновления'
    : days ? `Через ${days} д ${hours % 24} ч`
    : hours ? `Через ${hours} ч ${minutes % 60} мин` : `Через ${minutes} мин`;
  const value = (amount: number) => limit.unit === 'percent' ? `${number.format(amount)}%` : `${number.format(amount)} ${limit.unit}`;
  const tone = progress !== null && progress >= 100 ? 'bg-rose-500'
    : progress !== null && progress >= 80 ? 'bg-amber-500' : 'bg-violet-500 dark:bg-violet-400';
  return (
    <div className="space-y-1.5">
      {limit.scope && <div className="text-[11px] text-muted-foreground">{limit.scope}</div>}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-[13px] font-semibold">{limit.label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">Использовано <strong className="font-semibold text-foreground">{value(limit.used)}</strong></span>
      </div>
      {progress !== null && (
        <div role="progressbar" aria-label={`${limit.scope ?? ''} ${limit.label}, использовано`.trim()}
          aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100} className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className={`h-full rounded-full ${tone}`} style={{ width: `${progress}%` }} />
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-x-2 text-[11px] leading-relaxed text-muted-foreground">
        <span>{limit.remaining === null ? 'Остаток неизвестен' : `Осталось ${value(limit.remaining)}`}</span>
        {Number.isFinite(resetAt) ? <time dateTime={limit.resetsAt ?? undefined} title={exactDate.format(resetAt)}>{countdown} · {exactDate.format(resetAt)}</time>
          : <span>Время сброса неизвестно</span>}
      </div>
    </div>
  );
}

type Props = {
  usage: AccountUsage | undefined;
  account: string;
  provider: string;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onClose: () => void;
  onBack?: () => void;
  confirming: boolean;
  onConfirming: (value: boolean) => void;
  onReset: (confirmation: string) => Promise<string>;
};

const actionStyle = 'inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50';

export default function AccountUsagePanel(props: Props) {
  const { usage, account, provider, loading, error, onRefresh, onClose, onBack, confirming, onConfirming, onReset } = props;
  const [now, setNow] = useState(Date.now);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [confirmedReset, setConfirmedReset] = useState<AccountUsage['reset']>(null);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  async function redeem() {
    if (working || !confirmedReset?.confirmation) return;
    setWorking(true);
    try {
      setResult(await onReset(confirmedReset.confirmation));
      onConfirming(false);
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      <header className="flex items-start gap-2 border-b border-border/70 px-3.5 py-3">
        {onBack && <button type="button" className={actionStyle} onClick={onBack} aria-label="К списку аккаунтов"><ArrowLeft size={15} /></button>}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">Usage · {provider}</h2>
          <div className="mt-0.5 truncate text-xs text-muted-foreground" title={usage?.account ?? account}>
            {usage?.account ?? account}{usage?.plan ? ` · ${usage.plan}` : ''}
          </div>
        </div>
        <button type="button" className={actionStyle} onClick={onRefresh} disabled={loading || working} aria-label="Обновить Usage">
          <RefreshCw size={15} className={loading ? 'animate-spin' : undefined} />
        </button>
        <button type="button" className={actionStyle} onClick={onClose} aria-label="Закрыть Usage"><X size={16} /></button>
      </header>
      <div className="space-y-3.5 px-4 py-3.5">
        {!usage && <p role="status" className="text-xs text-muted-foreground">{error ?? 'Загружаем данные аккаунта…'}</p>}
        {usage && (
          <>
            <div>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-1 text-[11px] font-semibold">
                <span className={`h-1.5 w-1.5 rounded-full ${usageStateColor[usage.availability]}`} />
                {stateLabel[usage.availability]}
              </span>
              {usage.reason && <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{usage.reason}</p>}
            </div>
            {usage.limits.map((limit) => <LimitRow key={limit.id} limit={limit} now={now} />)}
            {usage.detail && <p className="text-xs leading-relaxed text-muted-foreground">{usage.detail}</p>}
            {(usage.resources.length > 0 || usage.reset) && (
              <dl className="space-y-2 rounded-lg bg-muted/50 p-2.5 text-xs">
                {usage.resources.map(({ label, value }) => (
                  <div key={label} className="flex items-baseline justify-between gap-3"><dt className="text-muted-foreground">{label}</dt><dd className="text-right font-medium">{value}</dd></div>
                ))}
                {usage.reset && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">Бесплатные сбросы</dt><dd className="font-semibold tabular-nums">{usage.reset.count}</dd>
                  </div>
                )}
              </dl>
            )}
            {usage.reset && usage.reset.count > 0 && !confirming && (
              usage.reset.confirmation
                ? <button type="button" className="rounded-md border border-border px-2.5 py-1.5 text-xs font-semibold hover:bg-accent"
                    onClick={() => { setConfirmedReset(usage.reset); setResult(null); onConfirming(true); }}>Сбросить лимит</button>
                : <p className="text-xs leading-relaxed text-muted-foreground">Владелец подписки может проверить условия и применить сброс в кабинете Codex.</p>
            )}
            {confirming && confirmedReset && (
              <section className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
                <h3 className="text-xs font-semibold">Подтвердить бесплатный сброс</h3>
                <p className="break-words text-xs">Аккаунт {usage.account ?? account}. Доступные окна · {confirmedReset.windows.join(', ').toLowerCase()}.</p>
                <p className="text-xs text-muted-foreground">При успешном сбросе будет использован 1 сброс, останется {confirmedReset.count - 1}. Подходящие окна общего аккаунта обновятся для всех пользователей.</p>
                {usage.limits.filter((limit) => !limit.scope).every((limit) => limit.used <= 20) && (
                  <p className="text-xs text-muted-foreground">Чтобы применить сброс, в одном из покрываемых окон должно остаться меньше 80%.</p>
                )}
                {confirmedReset.expiresAt && <p className="text-xs text-muted-foreground">Сброс доступен до {shortDate.format(new Date(confirmedReset.expiresAt))}.</p>}
                <div className="flex flex-wrap justify-end gap-2">
                  <button type="button" className={actionStyle} onClick={() => onConfirming(false)} disabled={working}>Отмена</button>
                  <button type="button" className="rounded-md bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
                    onClick={() => void redeem()} disabled={working}>{working ? 'Выполняется…' : 'Подтвердить сброс'}</button>
                </div>
              </section>
            )}
            {(result || error) && <p role="status" className="text-xs leading-relaxed text-muted-foreground">{result ?? error}</p>}
          </>
        )}
      </div>
      {usage && (
        <footer className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/70 px-4 py-2.5 text-[11px] text-muted-foreground">
          <span>{usage.fetchedAt ? `${usage.stale || error ? 'Последние данные' : 'Обновлено'} · ${shortDate.format(usage.fetchedAt)}` : 'Данные пока недоступны'}</span>
          <a href={usage.settingsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-violet-700 hover:underline dark:text-violet-300">
            Кабинет {provider}<ExternalLink size={11} />
          </a>
        </footer>
      )}
    </>
  );
}
