import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { applyUpdate, watchAppUpdates } from '../../lib/appUpdate';

export default function AppUpdateNotice() {
  const [update, setUpdate] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => watchAppUpdates(setUpdate), []);
  if (!update || dismissed === update) return null;
  return (
    <div
      role="status"
      className="absolute left-1/2 top-14 z-40 flex w-max max-w-[96%] -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-background py-1 pl-3 pr-1 text-sm text-foreground shadow-lg"
    >
      <span>Доступна новая версия</span>
      <button type="button" className="flex items-center gap-1 rounded-lg bg-primary px-2 py-1.5 text-primary-foreground" onClick={applyUpdate}>
        <RefreshCw size={14} /> Обновить
      </button>
      <button type="button" className="rounded-lg p-2 hover:bg-muted" aria-label="Отложить обновление" onClick={() => setDismissed(update)}>
        <X size={16} />
      </button>
    </div>
  );
}
