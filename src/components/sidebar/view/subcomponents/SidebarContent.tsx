import { type ReactNode, useMemo, useState } from 'react';
import { Archive, Folder, Plus, RotateCcw, Terminal, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ScrollArea, Tooltip } from '../../../../shared/view/ui';
import { cn } from '../../../../lib/utils';
import type { AppTab, Project, ProjectSession } from '../../../../types/app';
import type { ReleaseInfo } from '../../../../shared/types';
import type { ConversationSearchResults, SearchProgress } from '../../hooks/useSidebarController';
import type { ArchivedProjectListItem, ArchivedSessionListItem, RecentConversationListItem, SidebarSearchMode } from '../../types/types';
import LLMProviderLogo from '../../../llm-provider-logo/LLMProviderLogo';
import { formatCompactAge, getAllSessions, isPromptsProject, readPromptsPinnedExpanded, resolveMainChatProject, sessionTitleMatches, writePromptsPinnedExpanded } from '../../utils/utils';

import SidebarFooter from './SidebarFooter';
import SidebarHeader from './SidebarHeader';
import { type SidebarProjectListProps } from './SidebarProjectList';
import SidebarProjectSessions from './SidebarProjectSessions';
import SidebarProjectsSection from './SidebarProjectsSection';
import SidebarPromptsPinned from './SidebarPromptsPinned';
import SidebarRecentConversations from './SidebarRecentConversations';
import SidebarUsageLimits from './SidebarUsageLimits';
import { useSecondServerLabel, useServerScope } from '../../hooks/useServerScope';

function HighlightedSnippet({ snippet, highlights }: { snippet: string; highlights: { start: number; end: number }[] }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const h of highlights) {
    if (h.start > cursor) {
      parts.push(snippet.slice(cursor, h.start));
    }
    parts.push(
      <mark key={h.start} className="rounded-sm bg-yellow-200 px-0.5 text-foreground dark:bg-yellow-800">
        {snippet.slice(h.start, h.end)}
      </mark>
    );
    cursor = h.end;
  }
  if (cursor < snippet.length) {
    parts.push(snippet.slice(cursor));
  }
  return (
    <span className="min-w-0 flex-1 break-words text-xs leading-relaxed text-muted-foreground">
      {parts}
    </span>
  );
}

type ArchivedSessionGroup = {
  key: string;
  projectId: string | null;
  projectDisplayName: string;
  projectPath: string | null;
  isProjectArchived: boolean;
  sessions: ArchivedSessionListItem[];
  latestActivity: string | null;
};

/**
 * Groups archived sessions by project metadata so the archive view preserves
 * the same mental model as the active sidebar: projects first, then sessions.
 */
function groupArchivedSessionsByProject(sessions: ArchivedSessionListItem[]): ArchivedSessionGroup[] {
  const groups = new Map<string, ArchivedSessionGroup>();

  for (const session of sessions) {
    const key = session.projectId ?? session.projectPath ?? `session:${session.sessionId}`;
    const existingGroup = groups.get(key);

    if (existingGroup) {
      existingGroup.sessions.push(session);
      if (!existingGroup.latestActivity || (session.lastActivity && session.lastActivity > existingGroup.latestActivity)) {
        existingGroup.latestActivity = session.lastActivity;
      }
      continue;
    }

    groups.set(key, {
      key,
      projectId: session.projectId,
      projectDisplayName: session.projectDisplayName,
      projectPath: session.projectPath,
      isProjectArchived: session.isProjectArchived,
      sessions: [session],
      latestActivity: session.lastActivity,
    });
  }

  return [...groups.values()].sort((groupA, groupB) => {
    const a = groupA.latestActivity ?? '';
    const b = groupB.latestActivity ?? '';
    return b.localeCompare(a);
  });
}

type SidebarContentProps = {
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: (tab: AppTab) => void;
  pulseSessionsCount: number;
  archivedProjects: ArchivedProjectListItem[];
  archivedSessions: ArchivedSessionListItem[];
  archivedSessionsCount: number;
  isArchivedSessionsLoading: boolean;
  recentConversations: RecentConversationListItem[];
  showInternalChats: boolean;
  onToggleInternalChats: () => void;
  recentConversationsTotal: number;
  recentConversationsHasMore: boolean;
  isRecentConversationsLoading: boolean;
  isLoadingMoreRecentConversations: boolean;
  recentConversationsError: boolean;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  conversationResults: ConversationSearchResults | null;
  isSearching: boolean;
  searchProgress: SearchProgress | null;
  onRestoreArchivedProject: (projectId: string) => void;
  onLoadMoreRecentConversations: () => void;
  onRetryRecentConversations: () => void;
  onArchivedSessionClick: (session: ArchivedSessionListItem) => void;
  onRestoreArchivedSession: (sessionId: string) => void;
  onDeleteArchivedSession: (session: ArchivedSessionListItem) => void;
  // Conversation result clicks pass back the DB projectId (or null when the
  // server couldn't resolve it). Consumers must handle the null case.
  onConversationResultClick: (projectId: string | null, sessionId: string, provider: string, messageTimestamp?: string | null, messageSnippet?: string | null) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateProject: () => void;
  onCollapseSidebar: () => void;
  accountLabel: string | null;
  switchAccountUrl: string | null;
  accountEmail: string | null;
  onShowSettings: () => void;
  projectListProps: SidebarProjectListProps;
  t: TFunction;
};

export default function SidebarContent({
  isPWA,
  isMobile,
  isLoading,
  projects,
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  pulseSessionsCount,
  archivedProjects,
  archivedSessions,
  archivedSessionsCount,
  isArchivedSessionsLoading,
  recentConversations,
  showInternalChats,
  onToggleInternalChats,
  recentConversationsTotal,
  recentConversationsHasMore,
  isRecentConversationsLoading,
  isLoadingMoreRecentConversations,
  recentConversationsError,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  conversationResults,
  isSearching,
  searchProgress,
  onRestoreArchivedProject,
  onLoadMoreRecentConversations,
  onRetryRecentConversations,
  onArchivedSessionClick,
  onRestoreArchivedSession,
  onDeleteArchivedSession,
  onConversationResultClick,
  onRefresh,
  isRefreshing,
  onCreateProject,
  onCollapseSidebar,
  accountLabel,
  switchAccountUrl,
  accountEmail,
  onShowSettings,
  projectListProps,
  t,
}: SidebarContentProps) {
  const hasSearchResults = Boolean(
    conversationResults
    && (conversationResults.titleResults.length > 0 || conversationResults.results.length > 0),
  );
  const groupedArchivedSessions = groupArchivedSessionsByProject(archivedSessions);
  const visibleArchivedItemsCount = archivedProjects.length + archivedSessions.length;
  const isRenamingOnMobile = isMobile && Boolean(
    projectListProps.editingProject || projectListProps.editingSession,
  );

  const [serverScope] = useServerScope();
  const secondServerLabel = useSecondServerLabel();

  /*
   * Список чатов — плоская лента ВСЕХ чатов блока по свежести, без папок
   * (Егор 14.10.26: вернуть «как было раньше» — один список). Папки больше
   * не показываются; добраться до чужого блока и архива — вкладками шапки.
   *
   * Над лентой закреплён проект «Промпты» (/home/claude/prompts): свёрнут в
   * одну строку, раскрывается в обычный список своих чатов. Папка ищется по
   * пути и по имени — displayName мог быть переименован.
   */
  const promptsProject = useMemo(() => {
    const project = projectListProps.projects.find((candidate) => isPromptsProject(candidate));
    return project && (project.serverScope ?? 'main') === serverScope ? project : null;
  }, [projectListProps.projects, serverScope]);

  // Кнопка «Новый чат» создаёт обычный чат вне «Промптов»: основная папка —
  // домашняя (/home/claude), на другом срезе — папка с наибольшим числом
  // чатов. До плоской ленты такой кнопкой был «Новый сеанс» в карточке
  // каждой папки; с уходом папок пропала и кнопка (Егор 15.10.26).
  const newChatProject = useMemo(
    () => resolveMainChatProject(projectListProps.projects, serverScope),
    [projectListProps.projects, serverScope],
  );
  /*
   * Проекты — раскрывающиеся папки в общей ленте, над недавними (владелец
   * 30.11.26, образец — панель Artraid AI). Плоская лента без папок была
   * требованием Егора 14.10.26 — смена владельца продукта отменяет её:
   * «текущий ui не позволяет тупо работать с проектами».
   *
   * В секцию не идут: основная папка обычных чатов (её чаты и есть лента
   * недавних), служебные «Промпты» (своя закреплённая панель), папки чужого
   * блока. Чаты показанных папок вычитаются из ленты недавних — один чат
   * не живёт в двух местах. При поиске секция прячется, а лента не режется:
   * иначе чаты папок выпадали бы из результатов.
   */
  const sidebarProjects = useMemo(() => {
    return projectListProps.projects.filter((candidate) => {
      if ((candidate.serverScope ?? 'main') !== serverScope) return false;
      if (promptsProject && candidate.projectId === promptsProject.projectId) return false;
      if (isPromptsProject(candidate)) return false;
      if (newChatProject && candidate.projectId === newChatProject.projectId) return false;
      return true;
    });
  }, [projectListProps.projects, serverScope, promptsProject, newChatProject]);

  const sidebarProjectIds = useMemo(
    () => new Set(sidebarProjects.map((candidate) => candidate.projectId)),
    [sidebarProjects],
  );

  const [promptsExpanded, setPromptsExpanded] = useState(readPromptsPinnedExpanded);
  const togglePromptsExpanded = () => {
    setPromptsExpanded((previous) => {
      writePromptsPinnedExpanded(!previous);
      return !previous;
    });
  };

  // Строка поиска фильтрует ленту по названию чата и имени папки — та же
  // функция с транслитом, что и внутри списка чатов папки.
  const visibleConversations = useMemo(() => {
    const query = searchFilter.trim();
    if (!query) return recentConversations;

    const local = recentConversations.filter((conversation) =>
      sessionTitleMatches(String(conversation.sessionTitle ?? ''), query)
      || sessionTitleMatches(String(conversation.projectDisplayName ?? ''), query));
    if (query.length < 2 || !conversationResults) return local;

    const byId = new Map<string, RecentConversationListItem>();
    const existingById = new Map(recentConversations.map((conversation) => [conversation.sessionId, conversation]));
    for (const result of conversationResults.titleResults) {
      const existing = existingById.get(result.sessionId);
      byId.set(result.sessionId, {
        sessionId: result.sessionId,
        provider: result.provider as RecentConversationListItem['provider'],
        projectId: result.projectId,
        projectDisplayName: result.projectDisplayName,
        sessionTitle: result.sessionTitle,
        lastActivity: result.lastActivity,
        flagged: existing?.flagged ?? false,
        done: existing?.done ?? false,
        serverScope,
        searchSnippet: null,
      });
    }
    for (const project of conversationResults.results) {
      for (const session of project.sessions) {
        if (byId.has(session.sessionId)) continue;
        const existing = existingById.get(session.sessionId);
        byId.set(session.sessionId, {
          sessionId: session.sessionId,
          provider: (session.provider || 'claude') as RecentConversationListItem['provider'],
          projectId: project.projectId,
          projectDisplayName: project.projectDisplayName,
          sessionTitle: session.sessionSummary,
          lastActivity: session.matches[0]?.timestamp ?? null,
          flagged: existing?.flagged ?? false,
          done: existing?.done ?? false,
          serverScope,
          searchSnippet: session.matches[0]?.snippet ?? null,
        });
      }
    }
    return [...byId.values()];
  }, [recentConversations, searchFilter, conversationResults, serverScope]);

  return (
    <div
      className="flex h-full flex-col bg-background/80 backdrop-blur-sm md:w-72 md:select-none"
      style={{}}
    >
      <SidebarHeader
        isPWA={isPWA}
        isMobile={isMobile}
        isLoading={isLoading}
        projectsCount={projects.length}
        pulseSessionsCount={pulseSessionsCount}
        archivedSessionsCount={archivedSessionsCount}
        isArchivedSessionsLoading={isArchivedSessionsLoading}
        searchFilter={searchFilter}
        onSearchFilterChange={onSearchFilterChange}
        onClearSearchFilter={onClearSearchFilter}
        terminalSlot={
          // Не переключатель режима, а «открыть ещё одно окно»: каждое нажатие
          // заводит новую командную строку и ставит её вкладкой рядом с
          // чатами. Поэтому у кнопки нет состояния «нажата».
          <Tooltip
            content={t('tabs.newShell', { defaultValue: 'Новая командная строка' })}
            position="top"
          >
            <button
              type="button"
              onClick={() => setActiveTab('shell')}
              aria-label={t('tabs.newShell', { defaultValue: 'Новая командная строка' })}
              title={t('tabs.newShell', { defaultValue: 'Новая командная строка' })}
              className={cn(
                'flex h-7 items-center justify-center rounded-md text-xs font-normal transition-all',
                secondServerLabel ? 'px-1.5' : 'px-2.5',
                'text-muted-foreground hover:text-foreground',
              )}
            >
              <Terminal className="h-3 w-3" />
            </button>
          </Tooltip>
        }
        searchMode={searchMode}
        onSearchModeChange={onSearchModeChange}
        onRefresh={onRefresh}
        isRefreshing={isRefreshing}
        onCreateProject={onCreateProject}
        onCollapseSidebar={onCollapseSidebar}
        pulseProjects={projectListProps.projects}
        pulseGetProjectSessions={projectListProps.getProjectSessions}
        pulseActiveSessions={projectListProps.activeSessions}
        pulseAttentionSessionIds={projectListProps.attentionSessionIds}
        pulseSelectedSession={projectListProps.selectedSession}
        pulseCurrentTime={projectListProps.currentTime}
        onPulseProjectSelect={projectListProps.onProjectSelect}
        onPulseSessionSelect={projectListProps.onSessionSelect}
        t={t}
      />

      {/* Строки «название чата / папка» над списком больше нет: Егор 13.09.26
          обвёл её на снимке — «надо убрать совсем». Открытый чат и так
          подсвечен в списке ниже. Блок «РАСХОД» убран 14.10.26 — Егор обвёл
          его на снимке: места под чаты не остаётся. Возвращён 25.10.26 только
          для Claude (5 часов и неделя) и в две тонкие строки: «лимиты Claude
          пропали, они есть и пятичасовые, и недельные». */}

      <SidebarUsageLimits />

      {searchMode === 'projects' && promptsProject && (
        <SidebarPromptsPinned
          project={promptsProject}
          expanded={promptsExpanded}
          onToggle={togglePromptsExpanded}
        />
      )}

      {/* Кнопка «Новый чат» прячется, пока открыта панель «Промптов»: там
          своя «Новый сеанс», и две одинаковые кнопки подряд Егору неудобны
          (15.10.26: «должно оставаться что-то одно»). */}
      {searchMode === 'projects' && newChatProject && !promptsExpanded && (
        <div className="flex-shrink-0 px-2 pb-1.5 pt-1.5 md:px-2.5">
          <button
            type="button"
            onClick={() => {
              projectListProps.onProjectSelect(newChatProject);
              projectListProps.onNewSession(newChatProject);
            }}
            className="flex h-8 w-full items-center justify-center gap-2 rounded-md bg-primary text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 active:scale-[0.98]"
          >
            <Plus className="h-3 w-3" />
            {t('sidebar.newChat', 'Новый чат')}
          </button>
        </div>
      )}

      <ScrollArea className="flex-1 overflow-y-auto overscroll-contain md:px-1.5 md:py-2">
        {/*
          Ветки поиска по чатам и ленты бесед убраны вместе с режимом
          «conversations»: попасть в них было неоткуда после того, как
          вкладку заменили выбором папки.
        */}
        {searchMode === 'archived' ? (
          isArchivedSessionsLoading ? (
            <div className="space-y-2 px-2 py-1" aria-live="polite" aria-busy="true">
              <div className="flex items-center gap-2 px-1 py-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-muted/70">
                  <div className="h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-muted-foreground/40 border-t-muted-foreground" />
                </div>
                <div>
                  <h3 className="text-xs font-medium text-foreground">
                    {t('archived.loadingTitle', 'Loading archive...')}
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    {t('archived.loadingDescription', 'Fetching hidden workspaces and sessions you can restore later.')}
                  </p>
                </div>
              </div>
              {[0, 1].map((skeleton) => (
                <div key={skeleton} className="animate-pulse rounded-xl border border-border/50 bg-card/40 p-3">
                  <div className="flex items-center gap-2.5">
                    <div className="h-8 w-8 rounded-lg bg-muted" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="h-3 w-2/3 rounded bg-muted" />
                      <div className="h-2.5 w-5/6 rounded bg-muted/70" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : archivedProjects.length === 0 && groupedArchivedSessions.length === 0 ? (
            <div className="px-3 py-8 text-center">
              <div className="mx-auto max-w-[240px] rounded-2xl border border-dashed border-border/80 bg-muted/20 px-5 py-7">
                <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-border/70 bg-background shadow-sm">
                  <Archive className="h-[18px] w-[18px] text-muted-foreground" />
                </div>
                <h3 className="text-sm font-medium text-foreground">
                  {archivedSessionsCount > 0
                    ? t('archived.noMatchingSessions', 'No matching archived items')
                    : t('archived.emptyTitle', 'No archived items')}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                  {archivedSessionsCount > 0
                    ? t('archived.tryDifferentSearch', 'Try a different search term.')
                    : t('archived.emptyDescription', 'Archived workspaces and sessions will appear here when you hide them from the active list.')}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5 px-2 pb-3">
              <div className="flex items-center justify-between px-1 pb-0.5 pt-0.5">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                    <Archive className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <h2 className="text-xs font-medium leading-none text-foreground">
                      {t('archived.title', 'Archive')}
                    </h2>
                    <p className="mt-1 text-[10px] leading-none text-muted-foreground">
                      {t('archived.restoreHint', 'Restore items whenever you need them')}
                    </p>
                  </div>
                </div>
                <span
                  className="rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[10px] tabular-nums text-muted-foreground"
                  title={visibleArchivedItemsCount !== archivedSessionsCount
                    ? `${visibleArchivedItemsCount} of ${archivedSessionsCount}`
                    : undefined}
                >
                  {visibleArchivedItemsCount !== archivedSessionsCount
                    ? `${visibleArchivedItemsCount}/${archivedSessionsCount}`
                    : archivedSessionsCount}
                </span>
              </div>
              {archivedProjects.map((project) => {
                const projectSessions = getAllSessions(project);

                return (
                  <section
                    key={project.projectId}
                    className="group/archive overflow-hidden rounded-xl border border-border/70 bg-card/45 shadow-[0_1px_0_hsl(var(--border)/0.2)] transition-colors hover:border-border"
                  >
                    <div className="flex items-center gap-2.5 px-2.5 py-2.5">
                      <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/45 text-muted-foreground">
                        <Folder className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <h3 className="truncate text-[13px] font-medium text-foreground">
                            {project.displayName}
                          </h3>
                          {projectSessions.length > 0 && (
                            <span className="flex-shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                              {projectSessions.length}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground/70" title={project.fullPath}>
                          {project.fullPath}
                        </p>
                      </div>
                      <button
                        className="flex h-7 flex-shrink-0 items-center gap-1.5 rounded-lg border border-emerald-600/15 bg-emerald-500/10 px-2 text-[10px] font-medium text-emerald-700 transition-all hover:border-emerald-600/25 hover:bg-emerald-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 dark:text-emerald-300"
                        onClick={() => onRestoreArchivedProject(project.projectId)}
                        title={t('archived.restoreProject', 'Restore workspace')}
                        aria-label={`${t('archived.restoreProject', 'Restore workspace')}: ${project.displayName}`}
                      >
                        <RotateCcw className="h-3 w-3" />
                        {t('archived.restoreAction', 'Restore')}
                      </button>
                    </div>
                    {projectSessions.length > 0 && (
                      <div className="border-t border-border/45 bg-muted/[0.08]">
                        {projectSessions.map((session) => (
                          <button
                            key={String(session.id)}
                            className="flex w-full items-center gap-2.5 border-b border-border/35 px-2.5 py-2 text-left transition-colors last:border-b-0 hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            onClick={() => onArchivedSessionClick({
                              sessionId: String(session.id),
                              provider: session.__provider,
                              projectId: project.projectId,
                              projectPath: project.fullPath,
                              projectDisplayName: project.displayName,
                              sessionTitle:
                                (typeof session.summary === 'string' && session.summary.trim().length > 0
                                  ? session.summary
                                  : typeof session.name === 'string' && session.name.trim().length > 0
                                    ? session.name
                                    : String(session.id)),
                              createdAt: typeof session.created_at === 'string' ? session.created_at : null,
                              updatedAt: typeof session.updated_at === 'string' ? session.updated_at : null,
                              lastActivity:
                                typeof session.lastActivity === 'string'
                                  ? session.lastActivity
                                  : typeof session.updated_at === 'string'
                                    ? session.updated_at
                                    : typeof session.created_at === 'string'
                                      ? session.created_at
                                      : null,
                              isProjectArchived: true,
                              flagged: Boolean(session.flagged),
                              done: Boolean(session.done),
                            })}
                          >
                            <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-background/70">
                              <LLMProviderLogo provider={session.__provider} className="h-3.5 w-3.5" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs text-foreground">
                                {(typeof session.summary === 'string' && session.summary.trim().length > 0
                                  ? session.summary
                                  : typeof session.name === 'string' && session.name.trim().length > 0
                                    ? session.name
                                    : String(session.id))}
                              </p>
                              <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground/70">
                                <span className="uppercase tracking-wide">{session.__provider}</span>
                                <span aria-hidden>·</span>
                                <span className="tabular-nums">
                                  {formatCompactAge(
                                    typeof session.lastActivity === 'string'
                                      ? session.lastActivity
                                      : typeof session.updated_at === 'string'
                                        ? session.updated_at
                                        : typeof session.created_at === 'string'
                                          ? session.created_at
                                          : null,
                                    projectListProps.currentTime,
                                  )}
                                </span>
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })}
              {groupedArchivedSessions.map((group) => (
                <section
                  key={group.key}
                  className="group/archive overflow-hidden rounded-xl border border-border/70 bg-card/45 shadow-[0_1px_0_hsl(var(--border)/0.2)] transition-colors hover:border-border"
                >
                  <div className="flex items-center gap-2.5 px-2.5 py-2.5">
                    <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/45 text-muted-foreground">
                      <Folder className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <h3 className="truncate text-[13px] font-medium text-foreground">
                          {group.projectDisplayName}
                        </h3>
                        <span className="flex-shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                          {group.sessions.length}
                        </span>
                      </div>
                      {group.projectPath && (
                        <p className="mt-0.5 truncate text-[11px] text-muted-foreground/70" title={group.projectPath}>
                          {group.projectPath}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="border-t border-border/45 bg-muted/[0.08]">
                    {group.sessions.map((session) => (
                      <div
                        key={session.sessionId}
                        className="group/session flex items-center gap-1 border-b border-border/35 px-2.5 py-2 last:border-b-0 hover:bg-accent/35"
                      >
                        <button
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => onArchivedSessionClick(session)}
                        >
                          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-background/70">
                            <LLMProviderLogo provider={session.provider} className="h-3.5 w-3.5" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs text-foreground">
                              {session.sessionTitle}
                            </p>
                            <div className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground/70">
                              <span className="uppercase tracking-wide">{session.provider}</span>
                              {session.lastActivity && (
                                <>
                                  <span aria-hidden>·</span>
                                  <span className="tabular-nums">
                                    {formatCompactAge(session.lastActivity, projectListProps.currentTime)}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </button>
                        <div className="flex flex-shrink-0 items-center gap-0.5">
                          <button
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-emerald-500/10 hover:text-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 dark:hover:text-emerald-300"
                            onClick={() => onRestoreArchivedSession(session.sessionId)}
                            title={t('archived.restore', 'Restore session')}
                            aria-label={`${t('archived.restore', 'Restore session')}: ${session.sessionTitle}`}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </button>
                          <button
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground/60 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40"
                            onClick={() => onDeleteArchivedSession(session)}
                            title={t('archived.deletePermanently', 'Delete permanently')}
                            aria-label={`${t('archived.deletePermanently', 'Delete permanently')}: ${session.sessionTitle}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )
        ) : (
          // Плоская лента всех чатов блока по свежести; сверху — раскрытые
          // «Промпты», если секция развёрнута (её шапка закреплена над
          // областью прокрутки, строкой выше).
          <div className="pb-safe-area-inset-bottom">
            {promptsExpanded && promptsProject && (
              /* Раскрытая панель «Промптов» отделена янтарной рамкой в цвет
                 звёздочки: чаты внутри такие же карточки, как общая лента,
                 и без обводки панель сливалась с ней (Егор 15.10.26). */
              <div className="mx-1 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/[0.04]">
                <SidebarProjectSessions
                  flat
                  project={promptsProject}
                  isExpanded={true}
                  sessions={projectListProps.getProjectSessions(promptsProject)}
                  selectedSession={projectListProps.selectedSession}
                  initialSessionsLoaded={projectListProps.initialSessionsLoaded.has(promptsProject.projectId)}
                  hasMoreSessions={Boolean(promptsProject.sessionMeta?.hasMore)}
                  isLoadingMoreSessions={projectListProps.loadingMoreProjects.has(promptsProject.projectId)}
                  activeSessions={projectListProps.activeSessions}
                  attentionSessionIds={projectListProps.attentionSessionIds}
                  currentTime={projectListProps.currentTime}
                  editingSession={projectListProps.editingSession}
                  editingSessionName={projectListProps.editingSessionName}
                  onEditingSessionNameChange={projectListProps.onEditingSessionNameChange}
                  onStartEditingSession={projectListProps.onStartEditingSession}
                  onCancelEditingSession={projectListProps.onCancelEditingSession}
                  onSaveEditingSession={projectListProps.onSaveEditingSession}
                  onProjectSelect={projectListProps.onProjectSelect}
                  onSessionSelect={projectListProps.onSessionSelect}
                  onDeleteSession={projectListProps.onDeleteSession}
                  onLoadMoreSessions={projectListProps.onLoadMoreSessions}
                  onNewSession={projectListProps.onNewSession}
                  searchQuery={searchFilter}
                  t={t}
                />
              </div>
            )}
            {!searchFilter.trim() && sidebarProjects.length > 0 && (
              <SidebarProjectsSection
                projects={sidebarProjects}
                projectListProps={projectListProps}
                searchQuery={searchFilter}
                t={t}
              />
            )}
            <SidebarRecentConversations
              conversations={searchFilter.trim()
                ? visibleConversations
                : visibleConversations.filter((conversation) =>
                    !conversation.projectId || !sidebarProjectIds.has(conversation.projectId))}
              internalShown={showInternalChats}
              onToggleInternal={searchFilter.trim() ? undefined : onToggleInternalChats}
              searchQuery={searchFilter}
              searching={isSearching}
              projects={projectListProps.projects}
              total={searchFilter.trim()
                ? visibleConversations.length
                : visibleConversations.filter((conversation) =>
                    !conversation.projectId || !sidebarProjectIds.has(conversation.projectId)).length}
              hasMore={recentConversationsHasMore && !searchFilter.trim()}
              isLoading={isRecentConversationsLoading}
              isLoadingMore={isLoadingMoreRecentConversations}
              hasError={recentConversationsError}
              selectedSession={projectListProps.selectedSession}
              activeSessions={projectListProps.activeSessions}
              attentionSessionIds={projectListProps.attentionSessionIds}
              currentTime={projectListProps.currentTime}
              editingSession={projectListProps.editingSession}
              editingSessionName={projectListProps.editingSessionName}
              onEditingSessionNameChange={projectListProps.onEditingSessionNameChange}
              onStartEditingSession={projectListProps.onStartEditingSession}
              onCancelEditingSession={projectListProps.onCancelEditingSession}
              onSaveEditingSession={projectListProps.onSaveEditingSession}
              onProjectSelect={projectListProps.onProjectSelect}
              onSessionSelect={projectListProps.onSessionSelect}
              onDeleteSession={projectListProps.onDeleteSession}
              onLoadMore={onLoadMoreRecentConversations}
              onRetry={onRetryRecentConversations}
              t={t}
            />
          </div>
        )}
      </ScrollArea>

      {!isRenamingOnMobile && (
        <SidebarFooter
          accountLabel={accountLabel}
          switchAccountUrl={switchAccountUrl}
          accountEmail={accountEmail}
          onShowSettings={onShowSettings}
          t={t}
        />
      )}
    </div>
  );
}
