import type { MainContentHeaderProps } from '../../types/types';

import MobileMenuButton from './MobileMenuButton';
import MainContentTitle from './MainContentTitle';
import ConnectionStatus from './ConnectionStatus';

export default function MainContentHeader({
  activeTab,
  selectedProject,
  selectedSession,
  shouldShowTasksTab,
  isMobile,
  onMenuClick,
  terminalTitle = null,
  terminalProjectName = null,
  onSessionArchived,
  onSessionRestored,
}: MainContentHeaderProps) {
  return (
    <header className="pwa-header-safe flex-shrink-0 border-b border-border/60 bg-background/95 px-3 py-2 backdrop-blur-sm sm:px-4">
      <div className="flex min-w-0 items-center gap-2">
        {isMobile && <MobileMenuButton onMenuClick={onMenuClick} />}
        <MainContentTitle
          activeTab={activeTab}
          selectedProject={selectedProject}
          selectedSession={selectedSession}
          shouldShowTasksTab={shouldShowTasksTab}
          terminalTitle={terminalTitle}
          terminalProjectName={terminalProjectName}
        />
        {/*
          Шапка разговора чистая (владелец 30.11.26): дропдауны «Промпты» и
          «Без группы» убраны — два непонятных переключателя подряд читались
          как противоречие и дубль, а место таким фичам в настройках, не у
          пользователя перед глазами. Группы продолжают раскладываться
          сервером сами; архивирование осталось в меню «…» строки чата.
        */}
        <ConnectionStatus />
      </div>
    </header>
  );
}
