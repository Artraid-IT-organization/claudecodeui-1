import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';
import type { TFunction } from 'i18next';

import { cn } from '../../../../lib/utils';
import type { Project } from '../../../../types/app';
import type { SidebarProjectListProps } from './SidebarProjectList';
import SidebarProjectSessions from './SidebarProjectSessions';
import { isPromptsProject, sessionTitleMatches } from '../../utils/utils';

/**
 * Проекты в общей ленте сайдбара — раскрывающиеся папки с чатами внутри
 * (образец — панель Artraid AI, владелец 30.11.26: «текущий ui не позволяет
 * тупо работать с проектами»). До перестройки проекты жили за отдельным
 * режимом панели: чтобы попасть в чат проекта, надо было переключить режим,
 * найти папку, раскрыть — а обычные чаты при этом пропадали. Теперь папки
 * всегда перед глазами над лентой недавних, как во всех ИИ-клиентах.
 *
 * Чаты внутри папки — тем же SidebarProjectSessions в плоском виде, что и
 * раскрытые «Промпты»: один механизм строк, правок и подгрузки на всех.
 *
 * В секцию не попадают: основная папка обычных чатов (её чаты и есть лента
 * недавних), служебные «Промпты» (у них своя закреплённая панель) и папки
 * чужого блока верхней панели. Чаты показанных здесь папок вычитаются из
 * ленты недавних в SidebarContent — иначе один чат жил бы в двух местах.
 */

type SidebarProjectsSectionProps = {
  projects: Project[];
  projectListProps: SidebarProjectListProps;
  searchQuery: string;
  t: TFunction;
};

function ProjectFolderRow({
  project,
  projectListProps,
  searchQuery,
  t,
}: {
  project: Project;
  projectListProps: SidebarProjectListProps;
  searchQuery: string;
  t: TFunction;
}) {
  const sessions = projectListProps.getProjectSessions(project);
  const containsSelected = Boolean(
    projectListProps.selectedSession
      && sessions.some((session) => String(session.id) === String(projectListProps.selectedSession?.id)),
  );
  // Папка с открытым чатом начинается раскрытой — человек обязан видеть,
  // где он находится. Дальше раскрытие — руками, состояние своё на папку.
  const [expanded, setExpanded] = useState(containsSelected);
  const shown = expanded || containsSelected;

  return (
    <div className="mb-0.5">
      <div className="group flex items-center gap-0.5 rounded-lg pr-1 transition-colors hover:bg-accent/50">
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={shown}
          aria-label={shown
            ? `Свернуть проект «${project.displayName}»`
            : `Развернуть проект «${project.displayName}»`}
          title={shown ? 'Свернуть' : 'Показать чаты проекта'}
          className="flex h-7 w-6 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight className={cn('h-3.5 w-3.5 transition-transform duration-150', shown && 'rotate-90')} />
        </button>
        <button
          type="button"
          onClick={() => projectListProps.onProjectSelect(project)}
          title={project.displayName}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-muted/70 text-muted-foreground">
            <Folder className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
            {project.displayName}
          </span>
          {sessions.length > 0 && (
            <span className="flex-shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
              {sessions.length}
            </span>
          )}
        </button>
      </div>
      {shown && (
        <div className="ml-3 border-l border-border/50 pl-1.5">
          <SidebarProjectSessions
            flat
            project={project}
            isExpanded={true}
            sessions={sessions}
            selectedSession={projectListProps.selectedSession}
            initialSessionsLoaded={projectListProps.initialSessionsLoaded.has(project.projectId)}
            hasMoreSessions={Boolean(project.sessionMeta?.hasMore)}
            isLoadingMoreSessions={projectListProps.loadingMoreProjects.has(project.projectId)}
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
            searchQuery={searchQuery}
            t={t}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Техничье в списке не показываем (владелец 02.12.26: «вместо реальных
 * сущностей какая-то техничка»): временные каталоги агентов (/tmp,
 * /var/tmp — 98% реестра, по одному на каждый прогон CLI) и скрытые
 * служебные сегменты (.claude-webuser-*, .bgjobs-tests и т.п.). Сами чаты
 * этих папок никуда не деваются — они остаются в ленте недавних.
 */
function isTechnicalProjectPath(fullPath: string | undefined): boolean {
  if (!fullPath) {
    return false;
  }
  if (fullPath.startsWith('/tmp') || fullPath.startsWith('/var/tmp')) {
    return true;
  }
  // Рабочее дерево веб-пользователя (.claude-webuser-N/workspace/...) — не
  // техничье: там живут настоящие проекты людей (artraid-crm и т.п.). Сам
  // каркас-скрытие проверяем только вне этого корня, а корень workspace —
  // служебный, его чаты и есть плоская лента.
  const webuserWorktree = fullPath.match(/^\/home\/[^/]+\/\.claude-webuser-\d+\/workspace\/(.+)$/);
  const testPath = webuserWorktree ? webuserWorktree[1] : fullPath;
  if (webuserWorktree) {
    return webuserWorktree[1].split('/').some((segment) => segment.length > 1 && segment.startsWith('.'));
  }
  void testPath;
  return fullPath.split('/').some((segment) => segment.length > 1 && segment.startsWith('.'));
}

const INITIAL_PROJECTS_SHOWN = 10;

function lastActivityOf(project: Project): string {
  const sessions = project.sessions ?? [];
  let latest = '';
  for (const session of sessions) {
    const stamp = String(
      (session as { lastActivity?: string; updated_at?: string }).lastActivity
      ?? (session as { updated_at?: string }).updated_at
      ?? '',
    );
    if (stamp > latest) {
      latest = stamp;
    }
  }
  return latest;
}

const PROJECTS_COLLAPSED_KEY = 'sidebar-projects-collapsed';

const readProjectsCollapsed = (): boolean => {
  try {
    return localStorage.getItem(PROJECTS_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
};

export default function SidebarProjectsSection({
  projects,
  projectListProps,
  searchQuery,
  t,
}: SidebarProjectsSectionProps) {
  const [showAll, setShowAll] = useState(false);
  // Секция сворачивается кнопкой в заголовке — иначе при длинном списке
  // до ленты чатов надо было листать через все папки (владелец 02.12.26).
  const [collapsed, setCollapsed] = useState(readProjectsCollapsed);
  const toggleCollapsed = () => {
    setCollapsed((previous) => {
      try {
        localStorage.setItem(PROJECTS_COLLAPSED_KEY, previous ? '0' : '1');
      } catch {
        // приватный режим — сворачивание просто не запомнится
      }
      return !previous;
    });
  };
  const query = searchQuery.trim();
  const orderedProjects = useMemo(() => {
    // Секция — ручная навигация человека, а не зеркало файловой системы
    // (владелец 02.12.26): созданные через «Новый проект» (визард кладёт их
    // в <корень>/projects/<имя>), «Промпты» и помеченные звездой. Автопапки-
    // каталоги (work, repo и т.п.) отсюда уходят — их чаты никуда не деваются,
    // они остаются в общей ленте недавних, а агент внутри любого чата ходит
    // по всей файловой системе без ограничений: проект — это ярлык, не клетка.
    const real = projects.filter((project) => {
      if (isTechnicalProjectPath(project.fullPath)) return false;
      if (isPromptsProject(project)) return true;
      if (project.isStarred) return true;
      return Boolean(project.fullPath && project.fullPath.split('/').includes('projects'));
    });
    // Живые сверху: по последней активности чатов внутри, при равенстве —
    // исходный порядок сервера.
    const ordered = real
      .map((project, index) => ({ project, index, activity: lastActivityOf(project) }))
      .sort((a, b) => (b.activity.localeCompare(a.activity)) || (a.index - b.index))
      .map((entry) => entry.project);
    // «Промпты» закреплены первой строкой секции — это такой же проект,
    // просто служебный и всегда наверху (владелец 02.12.26: отдельная
    // висящая панель над лентой ловила баннерную слепоту).
    const promptsIndex = ordered.findIndex((project) => isPromptsProject(project));
    if (promptsIndex > 0) {
      const [prompts] = ordered.splice(promptsIndex, 1);
      ordered.unshift(prompts);
    }
    // Поиск раньше прятал секцию целиком — проект по имени не находился
    // вообще (Винс 02.12.26: создал «КОМ NEW», а поиск его не видит).
    // Теперь строка поиска фильтрует и папки по имени — тем же матчером
    // с транслитом, что и чаты.
    if (!query) return ordered;
    return ordered.filter((project) =>
      sessionTitleMatches(String(project.displayName ?? ''), query)
      || sessionTitleMatches(String(project.customName ?? ''), query)
      || sessionTitleMatches(String(project.name ?? ''), query));
  }, [projects, query]);

  if (orderedProjects.length === 0) {
    return null;
  }

  // При поиске показываем все совпадения — прятать их за «ещё» нельзя.
  const visibleProjects = collapsed
    ? []
    : (showAll || query ? orderedProjects : orderedProjects.slice(0, INITIAL_PROJECTS_SHOWN));
  const hiddenCount = orderedProjects.length - visibleProjects.length;

  return (
    <div className="px-1 pb-1">
      <button
        type="button"
        onClick={toggleCollapsed}
        className="flex w-full items-center justify-between rounded-md px-2 pb-1 pt-1 text-left transition-colors hover:bg-accent/50"
        aria-expanded={!collapsed}
      >
        <span className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">
          {collapsed
            ? <ChevronRight className="h-3 w-3" />
            : <ChevronDown className="h-3 w-3" />}
          {t('projects.sectionTitle', { defaultValue: 'Проекты' })}
        </span>
        <span className="text-[10px] tabular-nums text-muted-foreground/60">
          {orderedProjects.length}
        </span>
      </button>
      {visibleProjects.map((project) => (
        <ProjectFolderRow
          key={project.projectId}
          project={project}
          projectListProps={projectListProps}
          searchQuery={searchQuery}
          t={t}
        />
      ))}
      {!collapsed && hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-0.5 flex w-full items-center justify-center rounded-lg py-1.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          {t('projects.showMore', { defaultValue: 'Ещё' })} · {hiddenCount}
        </button>
      )}
      {!collapsed && !query && showAll && orderedProjects.length > INITIAL_PROJECTS_SHOWN && (
        <button
          type="button"
          onClick={() => setShowAll(false)}
          className="mt-0.5 flex w-full items-center justify-center rounded-lg py-1.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          {t('projects.showLess', { defaultValue: 'Свернуть' })}
        </button>
      )}
    </div>
  );
}
