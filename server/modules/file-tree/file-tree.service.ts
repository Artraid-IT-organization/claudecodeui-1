import path from 'node:path';
import { createHash } from 'node:crypto';

import ignore from 'ignore';

import type {
  FileTreeDirectoryEntry,
  FileTreeNode,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeUploadedFile,
} from '@/shared/types.js';
import { AppError, FORBIDDEN_WORKSPACE_PATHS, normalizeProjectPath } from '@/shared/utils.js';

const HARD_EXCLUDED_DIRECTORY_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg',
]);

const IGNORED_DIRECTORY_NAMES = new Set([
  ...HARD_EXCLUDED_DIRECTORY_NAMES,
  'dist', 'build', '.next', '.nuxt', '.cache', '.parcel-cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'venv', '.venv',
  'target', 'vendor',
  '.gradle', '.idea', 'coverage', '.nyc_output',
]);

const COMMON_WORKSPACE_DIRECTORY_NAMES = [
  'Desktop',
  'Documents',
  'Projects',
  'Development',
  'Dev',
  'Code',
  'workspace',
];

// File Tree consumes this guard when recursively listing a project so a very
// broad workspace (for example, a user's home directory) cannot exhaust the
// server heap before the browser has a chance to switch to a narrower project.
const MAXIMUM_FILE_TREE_ENTRIES = 10_000;

type FileTreeEntryFilter = (entryPath: string, isDirectory: boolean) => boolean;

function includeEntryByHardExclusions(entryPath: string, isDirectory: boolean): boolean {
  return !isDirectory || !HARD_EXCLUDED_DIRECTORY_NAMES.has(path.basename(entryPath));
}

function includeEntryByFallbackDirectoryNames(entryPath: string, isDirectory: boolean): boolean {
  return includeEntryByHardExclusions(entryPath, isDirectory)
    && (!isDirectory || !IGNORED_DIRECTORY_NAMES.has(path.basename(entryPath)));
}

function createFileTreeError(message: string, statusCode: number, code: string): AppError {
  return new AppError(message, { statusCode, code });
}

function readErrorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : null;
}

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function permissionBitsToRwx(permissionBits: number): string {
  const read = permissionBits & 4 ? 'r' : '-';
  const write = permissionBits & 2 ? 'w' : '-';
  const execute = permissionBits & 1 ? 'x' : '-';
  return read + write + execute;
}

function validateFilename(name: string): void {
  if (!name.trim()) {
    throw createFileTreeError('Filename cannot be empty', 400, 'INVALID_FILENAME');
  }

  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) {
    throw createFileTreeError('Filename contains invalid characters', 400, 'INVALID_FILENAME');
  }

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) {
    throw createFileTreeError('Filename is a reserved name', 400, 'INVALID_FILENAME');
  }

  if (/^\.+$/.test(name)) {
    throw createFileTreeError('Filename cannot be only dots', 400, 'INVALID_FILENAME');
  }
}

function resolvePathInsideProject(projectRoot: string, targetPath: string): string {
  const resolvedPath = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(projectRoot, targetPath);
  const absoluteRoot = path.resolve(projectRoot);
  const normalizedProjectRoot = absoluteRoot.endsWith(path.sep) ? absoluteRoot : absoluteRoot + path.sep;

  if (resolvedPath === absoluteRoot || !resolvedPath.startsWith(normalizedProjectRoot)) {
    throw createFileTreeError('Path must be under project root', 403, 'PATH_OUTSIDE_PROJECT');
  }

  return resolvedPath;
}

function expandWorkspacePath(workspaceRoot: string, inputPath: string): string {
  if (inputPath === '~') {
    return workspaceRoot;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(workspaceRoot, inputPath.slice(2));
  }
  return inputPath;
}

function createConcurrencyLimiter(maximumConcurrency: number) {
  let activeOperations = 0;
  const pendingOperations: Array<() => void> = [];

  async function acquire(): Promise<void> {
    if (activeOperations < maximumConcurrency) {
      activeOperations += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      pendingOperations.push(resolve);
    });
  }

  function release(): void {
    const nextOperation = pendingOperations.shift();
    if (nextOperation) {
      nextOperation();
      return;
    }

    activeOperations = Math.max(0, activeOperations - 1);
  }

  return { acquire, release };
}

function mapFileSystemError(
  error: unknown,
  messages: Partial<Record<string, { message: string; statusCode: number }>>,
): never {
  const errorCode = readErrorCode(error);
  const mappedError = errorCode ? messages[errorCode] : undefined;
  if (mappedError) {
    throw createFileTreeError(mappedError.message, mappedError.statusCode, errorCode ?? 'FILE_TREE_ERROR');
  }

  throw error;
}

function createGitignoreEntryFilter(
  projectRoot: string,
  gitignoreContent: string,
): FileTreeEntryFilter {
  const gitignore = ignore().add(gitignoreContent);

  return (entryPath, isDirectory) => {
    if (!includeEntryByHardExclusions(entryPath, isDirectory)) return false;

    const relativePath = path.relative(projectRoot, entryPath).split(path.sep).join('/');
    const matchPath = isDirectory ? `${relativePath}/` : relativePath;
    return !gitignore.ignores(matchPath);
  };
}

/**
 * Creates File Tree workflows for the module composition root and route tests.
 * Every filesystem, project, workspace, environment, and logging dependency is
 * required explicitly so this service has no machine-wide production defaults.
 */
export function createFileTreeService(dependencies: FileTreeServiceDependencies): FileTreeServices {
  const fileSystem = dependencies.fileSystem;
  const concurrencyLimit = Number.isFinite(dependencies.fileSystemConcurrency)
    && dependencies.fileSystemConcurrency > 0
    ? Math.floor(dependencies.fileSystemConcurrency)
    : 1;
  const { acquire, release } = createConcurrencyLimiter(concurrencyLimit);

  // Папка, которая не влезла в предел, почти наверняка не влезет и через минуту
  // (домашний каталог — десятки тысяч файлов). Без памяти об этом каждое
  // открытие чата заново обходило её до предела и получало тот же отказ:
  // 1–1,6 с работы диска и процессора впустую (замер 14.09.26).
  const TOO_LARGE_REMEMBER_MS = 10 * 60 * 1000;
  const tooLargeTrees = new Map<string, { at: number; error: AppError }>();

  async function resolveProjectRoot(projectId: string): Promise<string> {
    const projectRoot = await dependencies.projects.getProjectPathById(projectId);
    if (!projectRoot) {
      throw createFileTreeError('Project not found', 404, 'PROJECT_NOT_FOUND');
    }
    return projectRoot;
  }

  // Агенты в ответах пишут домашний путь как `~/…` — для файловых операций
  // «дом» это корень рабочего пространства (browseWorkspace раскрывает `~`
  // так же). Без раскрытия `~/dir/file.zip` резолвился в
  // `<project>/~/dir/file.zip` и отваливался 404.
  const resolveProjectFilePath = (projectRoot: string, targetPath: string): string =>
    resolvePathInsideProject(
      projectRoot,
      expandWorkspacePath(dependencies.workspace.rootPath, targetPath),
    );

  // Имя файла без папки (`Отчёт.zip`): дерево
  // домашнего проекта шире лимита и клиентский резолвер получает 413, поэтому
  // ищем по базовому имени сами. Обход ограничен глубиной, бюджетом записей и
  // временем: файл-результат агент кладёт в видимые папки недалеко от корня.
  const BASENAME_LOOKUP_MAX_DEPTH = 4;
  const BASENAME_LOOKUP_MAX_ENTRIES = 80_000;
  const BASENAME_LOOKUP_MAX_MS = 8_000;

  async function findFileByBasename(projectRoot: string, basename: string): Promise<string | null> {
    const deadline = Date.now() + BASENAME_LOOKUP_MAX_MS;
    const queue: Array<{ directory: string; depth: number }> = [{ directory: projectRoot, depth: 0 }];
    // Индекс, не shift(): на широком корне очередь десятки тысяч каталогов,
    // shift() копирует её каждый шаг — O(n²) и event loop встаёт (прод: HTTP
    // переставал отвечать на любом запросе, пока шли несколько таких поисков).
    let head = 0;
    let scanned = 0;
    let match: string | null = null;
    while (head < queue.length) {
      const { directory, depth } = queue[head++];
      if (Date.now() > deadline) return null;
      try {
        for await (const entry of fileSystem.openDirectory(directory)) {
          scanned += 1;
          if (scanned > BASENAME_LOOKUP_MAX_ENTRIES || Date.now() > deadline) return null;
          if (entry.isDirectory()) {
            if (depth < BASENAME_LOOKUP_MAX_DEPTH
                && !entry.name.startsWith('.')
                && !IGNORED_DIRECTORY_NAMES.has(entry.name)) {
              queue.push({ directory: path.join(directory, entry.name), depth: depth + 1 });
            }
          } else if (entry.name === basename) {
            if (match) throw createFileTreeError('More than one file matches this name. Use the full path.', 409, 'AMBIGUOUS_FILE');
            match = path.join(directory, entry.name);
          }
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        // A directory that cannot be read is never an eligible match.
      }
    }
    return match;
  }

  // Mutations operate relative to the nearest existing directory. Resolving
  // that directory also covers new entries whose files have no realpath yet.
  async function resolveProjectDirectory(projectRoot: string, directory: string): Promise<string> {
    const root = path.resolve(projectRoot);
    const canonicalRoot = await fileSystem.realpath(root);
    let existing = directory;
    while (existing !== root) {
      try {
        const canonical = await fileSystem.realpath(existing);
        if (canonical !== canonicalRoot) resolvePathInsideProject(canonicalRoot, canonical);
        return path.join(canonical, path.relative(existing, directory));
      } catch (error) {
        if (readErrorCode(error) !== 'ENOENT') throw error;
        existing = path.dirname(existing);
      }
    }
    return path.join(canonicalRoot, path.relative(root, directory));
  }

  async function resolveMutationPath(projectRoot: string, candidate: string): Promise<string> {
    const parent = await resolveProjectDirectory(projectRoot, path.dirname(candidate));
    return path.join(parent, path.basename(candidate));
  }

  // One resolver for chat preview, editor reads and downloads. A complete
  // path either refers to that file or fails. Only a bare name can be searched.
  async function resolveExistingFile(projectRoot: string, reference: string, resolveByName = false) {
    const lexicalPath = resolveProjectFilePath(projectRoot, reference);
    const canonicalRoot = await fileSystem.realpath(projectRoot);
    const authorize = async (candidate: string) => {
      const resolved = await fileSystem.realpath(candidate);
      return { resolved: resolvePathInsideProject(canonicalRoot, resolved), candidate };
    };
    try {
      return await authorize(lexicalPath);
    } catch (error) {
      const bareName = reference === path.basename(reference) && !reference.includes('\\');
      if (!resolveByName || !bareName || readErrorCode(error) !== 'ENOENT') throw error;
      const match = await findFileByBasename(projectRoot, reference);
      if (!match) throw error;
      return authorize(match);
    }
  }

  const fileRevision = (content: string): string => createHash('sha256').update(content).digest('hex');
  const activeWrites = new Set<string>();

  /**
   * Streams one directory and keeps only the entries the tree will show.
   *
   * Entries are filtered and charged against the shared budget one at a time,
   * so a pathologically large directory stops the walk at the cap instead of
   * being read into memory in full first.
   */
  async function collectVisibleEntries(
    directoryPath: string,
    includeEntry: FileTreeEntryFilter,
    remainingEntries: { value: number },
  ): Promise<FileTreeDirectoryEntry[]> {
    const visibleEntries: FileTreeDirectoryEntry[] = [];

    await acquire();
    try {
      for await (const entry of fileSystem.openDirectory(directoryPath)) {
        const isDirectory = entry.isDirectory();
        if (!includeEntry(path.join(directoryPath, entry.name), isDirectory)) {
          continue;
        }

        // Charged after visibility filtering so ignored entries never consume
        // the budget. Every recursive branch shares one counter, so the cap
        // applies to the whole tree rather than per directory.
        if (remainingEntries.value <= 0) {
          throw createFileTreeError(
            `Project file tree exceeds the ${MAXIMUM_FILE_TREE_ENTRIES.toLocaleString()} entry limit. Choose a narrower project directory or add ignore rules.`,
            413,
            'FILE_TREE_TOO_LARGE',
          );
        }
        remainingEntries.value -= 1;
        visibleEntries.push(entry);
      }
    } catch (error) {
      // The entry cap is a caller-visible outcome, not an unreadable directory.
      if (error instanceof AppError) {
        throw error;
      }
      const errorCode = readErrorCode(error);
      if (errorCode !== 'EACCES' && errorCode !== 'EPERM') {
        dependencies.logger.error(`Error reading directory "${directoryPath}"`, error);
      }
      return [];
    } finally {
      release();
    }

    return visibleEntries;
  }

  async function buildFileTree(
    directoryPath: string,
    maximumDepth: number,
    currentDepth = 0,
    includeEntry: FileTreeEntryFilter = includeEntryByFallbackDirectoryNames,
    remainingEntries = { value: MAXIMUM_FILE_TREE_ENTRIES },
  ): Promise<FileTreeNode[]> {
    const visibleEntries = await collectVisibleEntries(directoryPath, includeEntry, remainingEntries);

    const items = await Promise.all(visibleEntries.map(async (entry): Promise<FileTreeNode> => {
      const itemPath = path.join(directoryPath, entry.name);
      const item: FileTreeNode = {
        name: entry.name,
        path: itemPath,
        type: entry.isDirectory() ? 'directory' : 'file',
        size: 0,
        modified: null,
        permissions: '000',
        permissionsRwx: '---------',
      };

      try {
        await acquire();
        try {
          const stats = await fileSystem.lstat(itemPath);
          const ownerPermissions = (stats.mode >> 6) & 7;
          const groupPermissions = (stats.mode >> 3) & 7;
          const otherPermissions = stats.mode & 7;

          item.size = stats.size;
          item.modified = stats.mtime.toISOString();
          item.permissions = `${ownerPermissions}${groupPermissions}${otherPermissions}`;
          item.permissionsRwx = permissionBitsToRwx(ownerPermissions)
            + permissionBitsToRwx(groupPermissions)
            + permissionBitsToRwx(otherPermissions);
          if (stats.isSymbolicLink()) {
            item.isSymlink = true;
          }
        } finally {
          release();
        }
      } catch {
        // Metadata failures should not hide an otherwise readable tree entry.
      }

      // Skip recursing into pseudo-filesystems and other system-critical
      // directories (e.g. /proc, /sys) — they're never valid project roots,
      // and /proc in particular can contain thousands of virtual entries
      // that make traversal from a broad root (e.g. "/") pathologically slow.
      const isForbiddenSystemDir = FORBIDDEN_WORKSPACE_PATHS.includes(normalizeProjectPath(itemPath));

      if (entry.isDirectory() && currentDepth < maximumDepth && !isForbiddenSystemDir) {
        item.children = await buildFileTree(
          itemPath,
          maximumDepth,
          currentDepth + 1,
          includeEntry,
          remainingEntries,
        );
      }

      return item;
    }));

    return items.sort((left, right) => {
      if (left.type !== right.type) {
        return left.type === 'directory' ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
  }

  async function cleanupTemporaryFiles(files: FileTreeUploadedFile[]): Promise<void> {
    await Promise.all(files.map(async (file) => {
      try {
        await fileSystem.unlink(file.temporaryPath);
      } catch {
        // A successfully moved file no longer has a temporary source to clean.
      }
    }));
  }

  return {
    async browseWorkspace(inputPath) {
      const requestedPath = inputPath
        ? expandWorkspacePath(dependencies.workspace.rootPath, inputPath)
        : dependencies.workspace.rootPath;
      const targetPath = path.resolve(requestedPath);
      const validation = await dependencies.workspace.validatePath(targetPath);
      if (!validation.valid) {
        throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
      }

      const resolvedPath = validation.resolvedPath || targetPath;
      try {
        await fileSystem.access(resolvedPath);
        const stats = await fileSystem.stat(resolvedPath);
        if (!stats.isDirectory()) {
          throw createFileTreeError('Path is not a directory', 400, 'NOT_A_DIRECTORY');
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw createFileTreeError('Directory not accessible', 404, 'DIRECTORY_NOT_ACCESSIBLE');
      }

      const fileTree = await buildFileTree(resolvedPath, 1);
      const directories = fileTree
        .filter((item) => item.type === 'directory')
        .map((item) => ({ path: item.path, name: item.name, type: 'directory' as const }))
        .sort((left, right) => {
          const leftHidden = left.name.startsWith('.');
          const rightHidden = right.name.startsWith('.');
          if (leftHidden && !rightHidden) return 1;
          if (!leftHidden && rightHidden) return -1;
          return left.name.localeCompare(right.name);
        });

      let resolvedWorkspaceRoot = dependencies.workspace.rootPath;
      try {
        resolvedWorkspaceRoot = await fileSystem.realpath(dependencies.workspace.rootPath);
      } catch {
        // The configured workspace root remains the comparison fallback.
      }

      const suggestions = resolvedPath === resolvedWorkspaceRoot
        ? [
            ...directories.filter((directory) => COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
            ...directories.filter((directory) => !COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
          ]
        : directories;

      return { path: resolvedPath, suggestions };
    },

    async createWorkspaceFolder(folderPath) {
      const expandedPath = expandWorkspacePath(dependencies.workspace.rootPath, folderPath);
      const resolvedInput = path.resolve(expandedPath);
      const validation = await dependencies.workspace.validatePath(resolvedInput);
      if (!validation.valid) {
        throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
      }

      const targetPath = validation.resolvedPath || resolvedInput;
      try {
        await fileSystem.access(path.dirname(targetPath));
      } catch {
        throw createFileTreeError('Parent directory does not exist', 404, 'PARENT_DIRECTORY_NOT_FOUND');
      }

      try {
        await fileSystem.access(targetPath);
        throw createFileTreeError('Folder already exists', 409, 'FOLDER_ALREADY_EXISTS');
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.makeDirectory(targetPath, false);
      } catch (error) {
        mapFileSystemError(error, {
          EEXIST: { message: 'Folder already exists', statusCode: 409 },
        });
      }

      return { success: true, path: targetPath };
    },

    async readTextFile(projectId, filePath, options) {
      const projectRoot = await resolveProjectRoot(projectId);
      try {
        const file = await resolveExistingFile(projectRoot, filePath, options?.resolveByName);
        const content = await fileSystem.readTextFile(file.resolved);
        return { content, path: file.candidate, revision: fileRevision(content) };
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
          EISDIR: { message: 'Expected a file', statusCode: 400 },
        });
      }
    },

    async openFile(projectId, filePath, options) {
      const projectRoot = await resolveProjectRoot(projectId);
      try {
        const file = await resolveExistingFile(projectRoot, filePath, options?.resolveByName);
        return {
          contentType: dependencies.resolveMimeType(file.candidate),
          stream: fileSystem.createReadStream(file.resolved),
        };
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
        });
      }
    },

    async saveTextFile(projectId, filePath, content, revision) {
      const projectRoot = await resolveProjectRoot(projectId);
      try {
        const file = await resolveExistingFile(projectRoot, filePath);
        const conflict = () => createFileTreeError(
          'The file changed or is being saved. Reload it before saving.', 409, 'FILE_REVISION_CONFLICT',
        );
        if (activeWrites.has(file.resolved)) throw conflict();
        activeWrites.add(file.resolved);
        try {
          if (revision !== undefined && fileRevision(await fileSystem.readTextFile(file.resolved)) !== revision) {
            throw conflict();
          }
          await fileSystem.writeTextFile(file.resolved, content);
        } finally {
          activeWrites.delete(file.resolved);
        }
        return { success: true, path: file.candidate, message: 'File saved successfully', revision: fileRevision(content) };
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
          EISDIR: { message: 'Expected a file', statusCode: 400 },
        });
      }
    },

    async listProjectFiles(projectId, options) {
      const projectRoot = await resolveProjectRoot(projectId);
      const tooLargeKey = `${projectRoot}\n${options?.respectGitignore ? 'gitignore' : 'all'}`;
      const rememberedTooLarge = tooLargeTrees.get(tooLargeKey);
      if (rememberedTooLarge && Date.now() - rememberedTooLarge.at < TOO_LARGE_REMEMBER_MS) {
        throw rememberedTooLarge.error;
      }
      try {
        await fileSystem.access(projectRoot);
      } catch {
        throw createFileTreeError(`Project path not found: ${projectRoot}`, 404, 'PROJECT_PATH_NOT_FOUND');
      }

      let includeEntry: FileTreeEntryFilter | undefined;
      if (options?.respectGitignore) {
        try {
          const gitignoreContent = await fileSystem.readTextFile(path.join(projectRoot, '.gitignore'));
          includeEntry = createGitignoreEntryFilter(projectRoot, gitignoreContent);
        } catch (error) {
          if (readErrorCode(error) !== 'ENOENT') {
            dependencies.logger.error(`Error reading .gitignore in "${projectRoot}"`, error);
          }
        }
      }

      try {
        return await buildFileTree(projectRoot, 10, 0, includeEntry);
      } catch (error) {
        if (error instanceof AppError && error.code === 'FILE_TREE_TOO_LARGE') {
          tooLargeTrees.set(tooLargeKey, { at: Date.now(), error });
        }
        throw error;
      }
    },

    async createEntry(input) {
      validateFilename(input.name);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const targetPath = input.parentPath
        ? path.join(input.parentPath, input.name)
        : input.name;
      const resolvedPath = resolveProjectFilePath(projectRoot, targetPath);
      const writePath = await resolveMutationPath(projectRoot, resolvedPath);

      try {
        await fileSystem.lstat(writePath);
        throw createFileTreeError(
          `${input.type === 'file' ? 'File' : 'Directory'} already exists`,
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (readErrorCode(error) !== 'ENOENT') throw error;
      }

      try {
        if (input.type === 'directory') {
          await fileSystem.makeDirectory(writePath, false);
        } else {
          const parentDirectory = path.dirname(writePath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }
          await fileSystem.writeTextFile(writePath, '');
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'Parent directory not found', statusCode: 404 },
        });
      }

      return {
        success: true,
        path: resolvedPath,
        name: input.name,
        type: input.type,
        message: `${input.type === 'file' ? 'File' : 'Directory'} created successfully`,
      };
    },

    async renameEntry(input) {
      validateFilename(input.newName);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const resolvedOldPath = resolveProjectFilePath(projectRoot, input.oldPath);
      const oldEntry = await resolveMutationPath(projectRoot, resolvedOldPath);

      try {
        await fileSystem.lstat(oldEntry);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      const resolvedNewPath = path.join(path.dirname(resolvedOldPath), input.newName);
      resolveProjectFilePath(projectRoot, resolvedNewPath);
      const newEntry = path.join(path.dirname(oldEntry), input.newName);
      try {
        await fileSystem.lstat(newEntry);
        throw createFileTreeError(
          'A file or directory with this name already exists',
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (readErrorCode(error) !== 'ENOENT') throw error;
      }

      try {
        await fileSystem.rename(oldEntry, newEntry);
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EXDEV: { message: 'Cannot move across different filesystems', statusCode: 400 },
        });
      }

      return {
        success: true,
        oldPath: resolvedOldPath,
        newPath: resolvedNewPath,
        newName: input.newName,
        message: 'Renamed successfully',
      };
    },

    async deleteEntry(input) {
      const projectRoot = await resolveProjectRoot(input.projectId);
      const resolvedPath = resolveProjectFilePath(projectRoot, input.targetPath);
      const entry = await resolveMutationPath(projectRoot, resolvedPath);
      let stats;
      try {
        stats = await fileSystem.lstat(entry);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      if (resolvedPath === path.resolve(projectRoot)) {
        throw createFileTreeError('Cannot delete project root directory', 403, 'PROJECT_ROOT_DELETE_FORBIDDEN');
      }

      try {
        if (stats.isDirectory()) {
          await fileSystem.removeDirectory(entry);
        } else {
          await fileSystem.unlink(entry);
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          ENOTEMPTY: { message: 'Directory is not empty', statusCode: 400 },
        });
      }

      const entryType = stats.isDirectory() ? 'directory' as const : 'file' as const;
      return {
        success: true,
        path: resolvedPath,
        type: entryType,
        message: 'Deleted successfully',
      };
    },

    async storeUploadedFiles(input) {
      if (input.files.length === 0) {
        throw createFileTreeError('No files provided', 400, 'UPLOAD_FILES_REQUIRED');
      }

      try {
        const projectRoot = await resolveProjectRoot(input.projectId);
        const resolvedTargetDirectory = !input.targetPath
          || input.targetPath === '.'
          || input.targetPath === './'
          ? path.resolve(projectRoot)
          : resolveProjectFilePath(projectRoot, input.targetPath);

        const targetDirectory = await resolveProjectDirectory(projectRoot, resolvedTargetDirectory);
        try {
          await fileSystem.access(targetDirectory);
        } catch {
          await fileSystem.makeDirectory(targetDirectory, true);
        }

        const uploadedFiles: Array<{ name: string; path: string; size: number; mimeType: string }> = [];
        for (let fileIndex = 0; fileIndex < input.files.length; fileIndex += 1) {
          const file = input.files[fileIndex];
          const fileName = input.relativePaths[fileIndex] || file.originalName;
          const destinationPath = path.join(resolvedTargetDirectory, fileName);

          try {
            resolveProjectFilePath(projectRoot, destinationPath);
          } catch (error) {
            if (error instanceof AppError && error.statusCode === 403) {
              await cleanupTemporaryFiles([file]);
              continue;
            }
            throw error;
          }

          const destination = await resolveMutationPath(projectRoot, destinationPath);
          const parentDirectory = path.dirname(destination);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }

          const existing = await fileSystem.lstat(destination).catch((error: unknown) => {
            if (readErrorCode(error) !== 'ENOENT') throw error;
            return null;
          });
          const target = existing?.isSymbolicLink()
            ? (await resolveExistingFile(projectRoot, destinationPath)).resolved
            : destination;
          await fileSystem.copyFile(file.temporaryPath, target);
          await fileSystem.unlink(file.temporaryPath);
          uploadedFiles.push({
            name: fileName,
            path: destinationPath,
            size: file.size,
            mimeType: file.mimeType,
          });
        }

        return {
          success: true,
          files: uploadedFiles,
          uploadedCount: uploadedFiles.length,
          requestedFileCount: input.requestedFileCount,
          targetPath: resolvedTargetDirectory,
          message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`,
        };
      } catch (error) {
        await cleanupTemporaryFiles(input.files);
        if (readErrorCode(error) === 'EACCES') {
          throw createFileTreeError('Permission denied', 403, 'EACCES');
        }
        if (error instanceof AppError) throw error;
        dependencies.logger.error(`Error uploading files: ${readErrorMessage(error)}`, error);
        throw error;
      }
    },
  };
}
