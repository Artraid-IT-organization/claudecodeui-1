import { useTranslation } from 'react-i18next';
import { ActivityIcon } from 'lucide-react';

type TokenUsageSummaryProps = {
  usage: Record<string, unknown> | null;
  onClick?: () => void;
};

const formatTokenCount = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }

  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }

  if (value >= 10_000) {
    return `${Math.round(value / 1_000)}K`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }

  return value.toLocaleString();
};

const readUsageNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export default function TokenUsageSummary({ usage, onClick }: TokenUsageSummaryProps) {
  const { t } = useTranslation('chat');
  const breakdown =
    usage?.breakdown && typeof usage.breakdown === 'object'
      ? usage.breakdown as Record<string, unknown>
      : null;
  const inputTokens = readUsageNumber(usage?.inputTokens ?? breakdown?.input);
  const outputTokens = readUsageNumber(usage?.outputTokens ?? breakdown?.output);
  const usedTokens = readUsageNumber(usage?.used) || inputTokens + outputTokens;

  const total = readUsageNumber(usage?.contextWindow ?? usage?.total);
  const percent = total > 0 && !usage?.contextEstimated && usedTokens > 0
    ? Math.min(100, Math.round((usedTokens / total) * 100)) : null;
  const description = percent === null
    ? t('input.tokensUsed', { count: usedTokens, defaultValue: 'Токенов: ' + usedTokens.toLocaleString('ru-RU') })
    : `Контекст заполнен на ${percent}% · ${usedTokens.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')} токенов`;

  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:gap-2 sm:px-2.5"
      title={description}
      aria-label={description + '. Показать расход токенов'}
    >
      <span className="grid h-5 w-5 place-items-center rounded-md bg-primary/10 text-primary">
        <ActivityIcon className="h-3.5 w-3.5" />
      </span>
      {percent !== null && <span className={`font-medium tabular-nums ${percent >= 90 ? 'text-red-500' : percent >= 70 ? 'text-amber-500' : 'text-foreground'}`}>{percent}%</span>}
      <span className={percent === null ? 'font-medium text-foreground' : 'hidden lg:inline'}>
        {formatTokenCount(usedTokens)}{percent !== null && ' / ' + formatTokenCount(total)}
      </span>
    </button>
  );
}
