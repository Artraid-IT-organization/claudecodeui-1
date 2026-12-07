import { Activity, Check, ChevronsUpDown, Users, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { AccountUsage, UsageAccountKey } from '../../../../../shared/account-usage';
import { switchChatProvider, useSelectedChatProvider } from '../../../../hooks/useCodexAccount';
import { selectDevinConnection, useDevinConnections, useSelectedDevinConnectionId } from '../../../../hooks/useDevinConnectionPicker';
import { authenticatedFetch } from '../../../../utils/api';
import AccountUsagePanel, { usageStateColor } from './AccountUsagePanel';
import SidebarUsageLimits from './SidebarUsageLimits';

type Props = {
  accountLabel: string;
  accountEmail: string | null;
  sessionId: string | null;
  sessionProvider: string | null;
};

type Account = { key: UsageAccountKey; provider: 'Codex' | 'Devin'; title: string; limited?: boolean; blocked?: boolean };
type Load = { data?: AccountUsage; pending?: boolean; error?: string; checkedAt?: number };

const accountStateLabel = { ready: 'Доступен', limited: 'С ограничениями', blocked: 'Недоступен', unknown: 'Статус неизвестен' };

const resetMessages: Record<string, string> = {
  reset: 'Лимиты обновлены. Использован один бесплатный сброс.',
  alreadyRedeemed: 'Этот сброс уже применён. Данные обновлены.',
  nothingToReset: 'Codex не нашёл окна, подходящего для сброса. Обычно для сброса должно остаться меньше 80% хотя бы в одном из покрываемых окон.',
  noCredit: 'У аккаунта закончились бесплатные сбросы.',
  changed: 'Условия изменились. Проверьте обновлённые данные перед повторным подтверждением.',
  unknown: 'Codex не подтвердил результат. Проверьте остаток сбросов перед повтором.',
};

export default function SidebarAccountSwitcher({ accountLabel, accountEmail, sessionId, sessionProvider }: Props) {
  const selectedProvider = useSelectedChatProvider();
  const selectedDevin = useSelectedDevinConnectionId();
  const { connections, reload } = useDevinConnections();
  const [actual, setActual] = useState<{ sessionId: string; id: number } | null>(null);
  const [panel, setPanel] = useState<UsageAccountKey | 'accounts' | 'claude' | null>(null);
  const [fromList, setFromList] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [loads, setLoads] = useState<Partial<Record<UsageAccountKey, Load>>>({});
  const loadRef = useRef(loads);
  const root = useRef<HTMLDivElement>(null);
  const portal = useRef<HTMLDivElement>(null);
  const lastTrigger = useRef<HTMLButtonElement | null>(null);
  const [position, setPosition] = useState({ left: 12, bottom: 12, width: 360, maxHeight: 560 });

  const setLoad = useCallback((key: UsageAccountKey, value: Load) => {
    loadRef.current = { ...loadRef.current, [key]: value };
    setLoads(loadRef.current);
  }, []);

  const load = useCallback(async (key: UsageAccountKey, refresh = false) => {
    const previous = loadRef.current[key];
    if (previous?.pending || (!refresh && previous?.checkedAt && Date.now() - previous.checkedAt < 45_000)) return;
    const pending = { ...previous, pending: true };
    setLoad(key, pending);
    try {
      const response = await authenticatedFetch(`/api/user/account-usage/${encodeURIComponent(key)}${refresh ? '?refresh=1' : ''}`);
      if (!response.ok) throw new Error();
      const data = await response.json() as AccountUsage;
      if (loadRef.current[key] === pending) setLoad(key, { data, checkedAt: Date.now() });
    } catch {
      if (loadRef.current[key] === pending) {
        setLoad(key, { data: previous?.data, error: 'Не удалось обновить Usage. Попробуйте ещё раз.', checkedAt: Date.now() });
      }
    }
  }, [setLoad]);

  useEffect(() => {
    void load('codex');
  }, [load]);

  useEffect(() => {
    if (sessionProvider !== 'devin' || !sessionId) return;
    const controller = new AbortController();
    let pending = false;
    const sync = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const response = await authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/usage-account`, { signal: controller.signal });
        if (!response.ok || controller.signal.aborted) return;
        const { data } = await response.json();
        if (!controller.signal.aborted) setActual(data.connectionId ? { sessionId, id: data.connectionId } : null);
      } catch {
        // Keep the last observed account for this session during a transient failure.
      } finally {
        pending = false;
      }
    };
    void sync();
    const timer = window.setInterval(() => void sync(), 5_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [sessionProvider, sessionId]);

  const codex = loads.codex?.data;
  const accounts: Account[] = connections.map((connection) => {
    const email = connection.accountEmail;
    return {
      key: `devin:${connection.id}`, provider: 'Devin',
      title: email && connections.filter((item) => item.accountEmail === email).length > 1
        ? `${email} · ${connection.name}` : email ?? connection.name,
      blocked: connection.health === 'auth_failed',
      limited: connection.paidQuotaExhausted,
    };
  });
  if (!accounts.length) accounts.push({ key: 'devin:0', provider: 'Devin', title: 'Корпоративный аккаунт' });
  if (codex?.account || (codex && codex.availability !== 'blocked') || sessionProvider === 'codex' || selectedProvider === 'codex') {
    accounts.unshift({ key: 'codex', provider: 'Codex', title: codex?.account ?? 'Общий аккаунт' });
  }

  const shownProvider = sessionProvider ?? selectedProvider;
  const effectiveDevin = sessionProvider === 'devin' && actual?.sessionId === sessionId ? actual.id : null;
  const configuredKey = `devin:${selectedDevin ?? 0}`;
  const effectiveKey = `devin:${effectiveDevin ?? selectedDevin ?? 0}`;
  const active = shownProvider === 'codex' ? accounts.find(({ key }) => key === 'codex')
    : shownProvider === 'devin' ? accounts.find(({ key }) => key === effectiveKey) ??
        (effectiveDevin ? { key: effectiveKey as UsageAccountKey, provider: 'Devin' as const, title: 'Последний использованный аккаунт' }
          : { key: 'devin:0' as const, provider: 'Devin' as const, title: 'Автовыбор аккаунта' })
      : undefined;
  const activeKey = active?.key;

  useEffect(() => {
    if (activeKey) void load(activeKey);
    if (!panel || panel === 'accounts' || panel === 'claude') return;
    void load(panel);
    const reloadVisible = () => { if (document.visibilityState === 'visible') void load(panel); };
    const timer = window.setInterval(reloadVisible, 60_000);
    document.addEventListener('visibilitychange', reloadVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', reloadVisible);
    };
  }, [activeKey, panel, load]);

  const close = useCallback((restoreFocus = false) => {
    setPanel(null);
    setConfirming(false);
    if (restoreFocus) lastTrigger.current?.focus();
  }, []);

  useEffect(() => {
    if (!panel) return;
    const place = () => {
      const rect = root.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(Math.max(rect.width, 368), window.innerWidth - 24);
      setPosition({
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        bottom: Math.max(12, window.innerHeight - rect.top + 8),
        width,
        maxHeight: Math.max(96, rect.top - 20),
      });
    };
    place();
    portal.current?.focus({ preventScroll: true });
    const pointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !portal.current?.contains(target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (confirming) setConfirming(false);
      else close(true);
    };
    document.addEventListener('pointerdown', pointer);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', pointer);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
    };
  }, [panel, close, confirming]);

  function open(next: NonNullable<typeof panel>, trigger?: HTMLButtonElement) {
    if (trigger) lastTrigger.current = trigger;
    setFromList(!trigger);
    setConfirming(false);
    if (next === panel) close();
    else setPanel(next);
    if (next === 'accounts') {
      void reload();
      void load('codex');
    }
  }

  function select(account: Account) {
    if (account.key === 'codex') switchChatProvider('codex');
    else selectDevinConnection(Number(account.key.slice(6)));
    close(true);
  }

  const preview = accounts.find(({ key }) => key === panel) ?? (active?.key === panel ? active : undefined);
  const activeUsage = activeKey ? loads[activeKey]?.data : undefined;
  const activeState = activeUsage?.availability ?? (active?.blocked ? 'blocked' : active?.limited ? 'limited' : 'unknown');

  async function reset(confirmation: string) {
    try {
      const response = await authenticatedFetch('/api/user/account-usage/codex/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation }),
      });
      if (response.status === 409) return 'Сброс уже выполняется. Обновите Usage, чтобы проверить результат.';
      if (!response.ok) return resetMessages.unknown;
      const { outcome, usage } = await response.json() as { outcome: string; usage: AccountUsage };
      setLoad('codex', { data: usage, checkedAt: Date.now() });
      return resetMessages[outcome] ?? resetMessages.unknown;
    } catch {
      return resetMessages.unknown;
    }
  }

  return (
    <div ref={root} className="flex items-stretch gap-1 rounded-xl border border-border/80 bg-card p-1 shadow-sm">
      <button type="button" onClick={(event) => open('accounts', event.currentTarget)} aria-label="Аккаунты"
        aria-haspopup="dialog" aria-expanded={panel === 'accounts'}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-violet-500/10 text-violet-700 dark:text-violet-300"><Users size={15} /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-semibold">{active?.provider ?? accountLabel}</span>
          <span className="block truncate text-[11px] text-muted-foreground" title={active?.title ?? accountEmail ?? undefined}>
            {active?.title ?? accountEmail ?? 'Выбрать аккаунт'}
          </span>
        </span>
        <ChevronsUpDown size={13} className="shrink-0 text-muted-foreground" />
      </button>
      <button type="button" onClick={(event) => open(activeKey ?? 'claude', event.currentTarget)}
        aria-haspopup="dialog" aria-expanded={Boolean(panel && panel !== 'accounts')}
        className="relative flex shrink-0 items-center gap-1.5 rounded-lg border border-border/60 px-2 text-[11px] font-semibold hover:bg-accent">
        <Activity size={14} className="text-violet-700 dark:text-violet-300" /> Usage
        {active && <span className={`h-1.5 w-1.5 rounded-full ${usageStateColor[activeState]}`} />}
      </button>
      {panel && createPortal(
        <div ref={portal} role="dialog" aria-label={panel === 'accounts' ? 'Аккаунты AI-провайдеров' : 'Usage аккаунта'} tabIndex={-1}
          className="fixed z-[9999] overflow-auto overscroll-contain rounded-xl border border-border bg-popover text-popover-foreground shadow-xl outline-none"
          style={position}>
          {panel === 'accounts' ? (
            <>
              <header className="flex items-center justify-between border-b border-border/70 px-4 py-2.5">
                <h2 className="text-sm font-semibold">Аккаунты</h2>
                <button type="button" onClick={() => close(true)} aria-label="Закрыть аккаунты" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><X size={16} /></button>
              </header>
              <ul className="space-y-0.5 p-2">
                {accountEmail && (
                  <li className="flex items-stretch gap-1 rounded-lg hover:bg-accent/60">
                    <button type="button" onClick={() => { switchChatProvider('claude'); close(true); }} aria-pressed={selectedProvider === 'claude'}
                      className="min-w-0 flex-1 rounded-lg px-4 py-2 text-left">
                      <span className="block text-xs font-semibold">{accountLabel}</span>
                      <span className="block truncate text-xs text-muted-foreground" title={accountEmail}>{accountEmail}</span>
                    </button>
                    <button type="button" onClick={() => open('claude')} aria-label={`Usage ${accountLabel}`}
                      className="my-1 mr-1 rounded-md px-2 text-xs font-medium text-violet-700 hover:bg-violet-500/10 dark:text-violet-300">Usage</button>
                  </li>
                )}
                {accounts.map((account) => {
                  const accountUsage = loads[account.key]?.data;
                  const state = accountUsage?.availability ?? (account.blocked ? 'blocked' : account.limited ? 'limited' : 'unknown');
                  const chosen = account.key === 'codex' ? selectedProvider === 'codex'
                    : selectedProvider === 'devin' && account.key === configuredKey;
                  const used = Boolean(effectiveDevin && account.key === effectiveKey);
                  return (
                    <li key={account.key} className="flex items-stretch gap-1 rounded-lg hover:bg-accent/60">
                      <button type="button" onClick={() => select(account)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left" aria-pressed={chosen}>
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${usageStateColor[state]}`} title={accountStateLabel[state]} />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-semibold">{account.provider}{used && <span className="ml-1.5 font-normal text-muted-foreground">· в этом чате</span>}</span>
                          <span className="block truncate text-xs text-muted-foreground" title={account.title}>{account.title}</span>
                          {(state === 'blocked' || state === 'limited') && <span className="block truncate text-[10px] text-muted-foreground">{accountStateLabel[state]}</span>}
                        </span>
                        {chosen && <Check size={15} className="shrink-0 text-emerald-600 dark:text-emerald-400" />}
                      </button>
                      <button type="button" onClick={() => open(account.key)} aria-label={`Usage ${account.provider} · ${account.title}`}
                        className="my-1 mr-1 rounded-md px-2 text-xs font-medium text-violet-700 hover:bg-violet-500/10 dark:text-violet-300">Usage</button>
                    </li>
                  );
                })}
              </ul>
              <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/70 px-4 py-2.5 text-[11px] text-muted-foreground">
                <span>Выбор аккаунта для следующих запросов</span>
                {selectedDevin && <button type="button" onClick={() => { selectDevinConnection(0); close(true); }}
                  className="font-medium text-violet-700 hover:underline dark:text-violet-300">Автовыбор Devin</button>}
              </div>
            </>
          ) : panel === 'claude' ? (
            <>
              <header className="flex items-center justify-between border-b border-border/70 px-4 py-2.5">
                {fromList && <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setPanel('accounts')}>Аккаунты</button>}
                <h2 className="text-sm font-semibold">Usage · {accountLabel}</h2>
                <button type="button" onClick={() => close(true)} aria-label="Закрыть Usage" className="rounded-md p-1.5 text-muted-foreground hover:bg-accent"><X size={16} /></button>
              </header>
              <SidebarUsageLimits />
            </>
          ) : preview ? (
            <AccountUsagePanel key={panel} usage={loads[panel]?.data} account={preview.title} provider={preview.provider}
              error={loads[panel]?.error ?? null} loading={loads[panel]?.pending ?? false}
              onRefresh={() => void load(panel, true)} onClose={() => close(true)}
              onBack={fromList ? () => { setConfirming(false); setPanel('accounts'); } : undefined}
              confirming={confirming} onConfirming={setConfirming} onReset={reset} />
          ) : null}
        </div>, document.body)}
    </div>
  );
}
