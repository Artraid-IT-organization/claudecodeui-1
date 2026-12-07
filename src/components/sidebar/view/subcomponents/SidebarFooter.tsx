import { Settings, ArrowLeftRight } from 'lucide-react';
import type { TFunction } from 'i18next';

import SidebarAccountSwitcher from './SidebarAccountSwitcher';

type SidebarFooterProps = {
  sessionId: string | null;
  sessionProvider: string | null;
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
  sessionId,
  sessionProvider,
  accountLabel,
  switchAccountUrl,
  accountEmail,
  onShowSettings,
  t,
}: SidebarFooterProps) {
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

      <div className="px-3 pb-3 md:px-2 md:pb-1.5">
        <SidebarAccountSwitcher
          accountLabel={accountLabel ?? 'Claude'}
          accountEmail={accountEmail}
          sessionId={sessionId}
          sessionProvider={sessionProvider}
        />
        {switchAccountUrl && (
          <a href={switchAccountUrl} className="mt-1 flex items-center gap-1 px-1 text-xs font-medium text-violet-600 dark:text-violet-300">
            <ArrowLeftRight className="h-3 w-3" />
            {t('actions.switchAccount')}
          </a>
        )}
      </div>
    </div>
  );
}
