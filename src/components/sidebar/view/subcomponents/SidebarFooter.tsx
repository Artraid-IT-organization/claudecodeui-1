import { Settings, ArrowLeftRight } from 'lucide-react';
import type { TFunction } from 'i18next';

import SidebarAccountSwitcher from './SidebarAccountSwitcher';

type SidebarFooterProps = {
  // Multi-account labeling (both optional, off by default - see server ACCOUNT_LABEL /
  // SWITCH_ACCOUNT_URL env vars). accountLabel null means the badge is hidden entirely;
  // switchAccountUrl null means the badge renders without the "Switch account" link.
  accountLabel: string | null;
  switchAccountUrl: string | null;
  // Real Claude account email for this instance (server-read from
  // CLAUDE_CONFIG_DIR/.claude.json). This is what actually tells two
  // same-labeled instances apart, since accountLabel is just an operator
  // string; null hides it and leaves accountLabel standing alone.
  accountEmail: string | null;
  onShowSettings: () => void;
  t: TFunction;
};

export default function SidebarFooter({
  accountLabel,
  switchAccountUrl,
  accountEmail,
  onShowSettings,
  t,
}: SidebarFooterProps) {
  // Без ACCOUNT_LABEL блок аккаунта раньше не показывался вовсе, и свежая
  // установка выглядела иначе, чем у владельца (Егор, 17.09.26). Теперь блок
  // есть всегда с подписью «Claude», а переключатель сам прячется, если почта
  // аккаунта неизвестна (не владелец площадки) — пустой плашки не бывает.
  const shownAccountLabel = accountLabel ?? 'Claude';
  const hideWithoutEmail = !accountLabel;
  return (
    <div className="flex-shrink-0" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0)' }}>
      {/* Settings */}
      <div className="nav-divider" />

      {/* Desktop settings */}
      <div className="hidden px-2 py-1.5 md:block">
        <button
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
          onClick={onShowSettings}
        >
          <Settings className="h-3.5 w-3.5" />
          <span className="text-sm">{t('actions.settings')}</span>
        </button>
      </div>

      {/* Desktop account indicator: only rendered when the server was started with
          ACCOUNT_LABEL set (multi-instance setup, one instance per account). */}
      {shownAccountLabel && (
        <div className="hidden px-2 pb-1.5 md:block">
          {/* The badge doubles as the account switcher when this user has more
              than one real Claude account wired up - see
              SidebarAccountSwitcher for why it lives here and not only in
              Settings. With a single account it renders exactly as before. */}
          <SidebarAccountSwitcher
            accountLabel={shownAccountLabel}
            accountEmail={accountEmail}
            hideWithoutEmail={hideWithoutEmail}
            variant="desktop"
          />
          {switchAccountUrl && (
            <a
              href={switchAccountUrl}
              className="mt-1 flex items-center gap-1 px-1 text-xs font-medium text-violet-600 hover:text-violet-800 dark:text-violet-300 dark:hover:text-violet-100"
            >
              <ArrowLeftRight className="h-3 w-3" />
              {t('actions.switchAccount')}
            </a>
          )}
        </div>
      )}

      {/* Mobile settings */}
      <div className="px-3 pb-3 pt-3 md:hidden">
        <button
          className="flex h-10 w-full items-center gap-3 rounded-xl bg-muted/40 px-3.5 transition-all hover:bg-muted/60 active:scale-[0.98]"
          onClick={onShowSettings}
        >
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-background/80">
            <Settings className="h-4 w-4 text-muted-foreground" />
          </div>
          <span className="text-sm font-normal text-foreground">{t('actions.settings')}</span>
        </button>
      </div>

      {/* Mobile account indicator: only rendered when the server was started with
          ACCOUNT_LABEL set (multi-instance setup, one instance per account). */}
      {shownAccountLabel && (
        <div className="px-3 pb-3 md:hidden">
          <SidebarAccountSwitcher
            accountLabel={shownAccountLabel}
            accountEmail={accountEmail}
            hideWithoutEmail={hideWithoutEmail}
            variant="mobile"
          />
          {switchAccountUrl && (
            <a
              href={switchAccountUrl}
              className="mt-1 flex items-center gap-1 px-1 text-xs font-medium text-violet-600 dark:text-violet-300"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
              {t('actions.switchAccount')}
            </a>
          )}
        </div>
      )}
    </div>
  );
}
