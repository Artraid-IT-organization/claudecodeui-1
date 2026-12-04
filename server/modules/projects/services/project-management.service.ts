import fs2 from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { projectsDb } from '@/modules/database/index.js';
import type {
  CreateProjectPathResult,
  ProjectRepositoryRow,
  ServerScope,
  WorkspacePathValidationResult,
} from '@/shared/types.js';
import { AppError, getWorkspacesRoot, normalizeProjectPath, normalizeServerScope, validateWorkspacePath } from '@/shared/utils.js';

type CreateProjectInput = {
  projectPath: string;
  customName?: string | null;
  /**
   * В каком блоке верхней панели заводится папка. Папка, созданная из блока
   * «2-й сервер», сразу принадлежит ему — иначе она появилась бы в обычных
   * проектах, и человеку пришлось бы переносить её вручную.
   */
  serverScope?: ServerScope;
  /** Кто создал проект руками — отличает ручную навигацию от автопапок. */
  createdByUserId?: number | null;
};

type CreateProjectDependencies = {
  validatePath: (projectPath: string) => Promise<WorkspacePathValidationResult>;
  ensureWorkspaceDirectory: (projectPath: string) => Promise<void>;
  persistProjectPath: (projectPath: string, customName: string | null, createdByUserId?: number | null) => CreateProjectPathResult;
  getProjectByPath: (projectPath: string) => ProjectRepositoryRow | null;
};

type ProjectApiView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  customName: string | null;
  isArchived: boolean;
  isStarred: boolean;
  serverScope: ServerScope;
  sessions: [];
  sessionMeta: {
    hasMore: false;
    total: 0;
  };
};

type CreateProjectServiceResult = {
  outcome: 'created' | 'reactivated_archived';
  project: ProjectApiView;
};

const defaultDependencies: CreateProjectDependencies = {
  validatePath: validateWorkspacePath,
  ensureWorkspaceDirectory: async (projectPath: string): Promise<void> => {
    await fs.mkdir(projectPath, { recursive: true });
    const directoryStats = await fs.stat(projectPath);
    if (!directoryStats.isDirectory()) {
      throw new AppError('Path exists but is not a directory', {
        code: 'PROJECT_PATH_NOT_DIRECTORY',
        statusCode: 400,
      });
    }
  },
  persistProjectPath: (projectPath: string, customName: string | null, createdByUserId: number | null = null): CreateProjectPathResult =>
    projectsDb.createProjectPath(projectPath, customName, createdByUserId),
  getProjectByPath: (projectPath: string): ProjectRepositoryRow | null =>
    projectsDb.getProjectPath(projectPath),
};

function resolveDisplayName(customName: string | null | undefined, projectPath: string): string {
  const trimmedCustomName = typeof customName === 'string' ? customName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  return path.basename(projectPath) || projectPath;
}

function mapProjectRowToApiView(projectRow: ProjectRepositoryRow): ProjectApiView {
  return {
    projectId: projectRow.project_id,
    path: projectRow.project_path,
    fullPath: projectRow.project_path,
    displayName: resolveDisplayName(projectRow.custom_project_name, projectRow.project_path),
    customName: projectRow.custom_project_name,
    isArchived: Boolean(projectRow.isArchived),
    isStarred: Boolean(projectRow.isStarred),
    serverScope: normalizeServerScope(projectRow.server_scope),
    sessions: [],
    sessionMeta: {
      hasMore: false,
      total: 0,
    },
  };
}

/**
 * Путь из имени — владелец 30.11.26: «при создании проекта во всех ИИ просто
 * создаётся проект, какие нафиг пути». Человек даёт только название, каталог
 * заводится сам в ~/.cloudcli/workspaces/<слаг> и остаётся внутренней
 * деталью: devin-чатам локальный путь не нужен вовсе, а машинерия проекта
 * построена на путях — пусть он будет, но невидимым.
 */
function deriveWorkspacePathFromName(customName: string): string {
  const base = path.join(getWorkspacesRoot(), 'projects');
  const slug = slugifyProjectName(customName) || 'project';
  let candidate = path.join(base, slug);
  let suffix = 2;
  while (fs2.existsSync(candidate)) {
    candidate = path.join(base, `${slug}-${suffix}`);
    suffix += 1;
  }
  return candidate;
}

function slugifyProjectName(name: string): string {
  const translit: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
    и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
    с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh',
    щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  };
  return name
    .toLowerCase()
    .split('')
    .map((ch) => translit[ch] ?? ch)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export async function createProject(
  input: CreateProjectInput,
  dependencies: CreateProjectDependencies = defaultDependencies,
): Promise<CreateProjectServiceResult> {
  let normalizedPath = normalizeProjectPath(input.projectPath || '');
  if (!normalizedPath) {
    const name = typeof input.customName === 'string' ? input.customName.trim() : '';
    if (!name) {
      throw new AppError('path is required', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }
    normalizedPath = normalizeProjectPath(deriveWorkspacePathFromName(name));
  }

  const pathValidation = await dependencies.validatePath(normalizedPath);
  if (!pathValidation.valid || !pathValidation.resolvedPath) {
    throw new AppError('Invalid project path', {
      code: 'INVALID_PROJECT_PATH',
      statusCode: 400,
      details: pathValidation.error ?? 'Path validation failed',
    });
  }

  const resolvedProjectPath = normalizeProjectPath(pathValidation.resolvedPath);
  await dependencies.ensureWorkspaceDirectory(resolvedProjectPath);

  const normalizedCustomName = resolveDisplayName(input.customName ?? null, resolvedProjectPath);
  const persistedProject = dependencies.persistProjectPath(resolvedProjectPath, normalizedCustomName, input.createdByUserId ?? null);

  if (persistedProject.outcome === 'active_conflict') {
    throw new AppError('Project path already exists and is active', {
      code: 'PROJECT_ALREADY_EXISTS',
      statusCode: 409,
      details: `Project path already exists: ${resolvedProjectPath}`,
    });
  }

  const projectRow = persistedProject.project ?? dependencies.getProjectByPath(resolvedProjectPath);
  if (!projectRow) {
    throw new AppError('Failed to resolve project after creation', {
      code: 'PROJECT_CREATE_FAILED',
      statusCode: 500,
    });
  }

  const requestedScope = normalizeServerScope(input.serverScope);
  if (requestedScope !== normalizeServerScope(projectRow.server_scope)) {
    projectsDb.updateProjectServerScopeById(projectRow.project_id, requestedScope);
    projectRow.server_scope = requestedScope;
  }

  // Archived rows intentionally remain archived when reused, as requested.
  return {
    outcome: persistedProject.outcome,
    project: mapProjectRowToApiView(projectRow),
  };
}

/**
 * Sets `projects.custom_project_name` for the given `projectId` (or clears it when empty).
 */
export function updateProjectDisplayName(projectId: string, newDisplayName: unknown): void {
  const trimmed = typeof newDisplayName === 'string' ? newDisplayName.trim() : '';
  projectsDb.updateCustomProjectNameById(projectId, trimmed.length > 0 ? trimmed : null);
}
