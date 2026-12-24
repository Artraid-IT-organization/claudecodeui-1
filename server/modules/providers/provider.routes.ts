import express, { type Request, type Response } from 'express';

import { sessionsDb } from '@/modules/database/index.js';
import { devinConnectionsService } from '@/modules/providers/services/devin-connections.service.js';
import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import {
  applyDevinModelAllowlistToCatalog,
  assertDevinModelCatalogWritable,
  clampDevinModelForUser,
} from '@/modules/providers/services/devin-model-policy.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { providerSkillsService } from '@/modules/providers/services/skills.service.js';
import { sessionConversationsSearchService } from '@/modules/providers/services/session-conversations-search.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { contextJob, startContextJob } from './services/codex-context.service.js';
import { branchCodexHistory } from './services/codex-history-branch.service.js';
import { sessionRewindService } from '@/modules/providers/services/session-rewind.service.js';
import { getRequestRuntimeContext } from '@/shared/request-context.js';
import { getActiveAccountDir } from '@/shared/session-scope.js';
import type {
  CustomProviderModelInput,
  LLMProvider,
  McpScope,
  McpTransport,
  ProviderSkillCreateFile,
  ProviderSkillCreateInput,
  UpsertProviderMcpServerInput,
} from '@/shared/types.js';
import {
  AppError,
  asyncHandler,
  createApiSuccessResponse,
  isDevinCliInstalled,
  isPlatformOwnerWebUser,
  normalizeServerScope,
  OPEN_REGISTRATION,
  parseChatClientMessageId,
} from '@/shared/utils.js';

const router = express.Router();

const readPathParam = (value: unknown, name: string): string => {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }

  throw new AppError(`${name} path parameter is invalid.`, {
    code: 'INVALID_PATH_PARAMETER',
    statusCode: 400,
  });
};

const normalizeProviderParam = (value: unknown): string =>
  readPathParam(value, 'provider').trim().toLowerCase();

const SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

const parseSessionId = (value: unknown): string => {
  const sessionId = readPathParam(value, 'sessionId').trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }

  return sessionId;
};

const readOptionalQueryString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const parseOptionalBooleanQuery = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }

  throw new AppError(`${name} must be "true" or "false".`, {
    code: 'INVALID_QUERY_PARAMETER',
    statusCode: 400,
  });
};

const parseMcpScope = (value: unknown): McpScope | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'user' || normalized === 'local' || normalized === 'project') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP scope "${normalized}".`, {
    code: 'INVALID_MCP_SCOPE',
    statusCode: 400,
  });
};

const parseMcpTransport = (value: unknown): McpTransport => {
  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    throw new AppError('transport is required.', {
      code: 'MCP_TRANSPORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (normalized === 'stdio' || normalized === 'http' || normalized === 'sse') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP transport "${normalized}".`, {
    code: 'INVALID_MCP_TRANSPORT',
    statusCode: 400,
  });
};

const parseMcpUpsertPayload = (payload: unknown): UpsertProviderMcpServerInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const name = readOptionalQueryString(body.name);
  if (!name) {
    throw new AppError('name is required.', {
      code: 'MCP_NAME_REQUIRED',
      statusCode: 400,
    });
  }

  const transport = parseMcpTransport(body.transport);
  const scope = parseMcpScope(body.scope);
  const workspacePath = readOptionalQueryString(body.workspacePath);

  return {
    name,
    transport,
    scope,
    workspacePath,
    command: readOptionalQueryString(body.command),
    args: Array.isArray(body.args) ? body.args.filter((entry): entry is string => typeof entry === 'string') : undefined,
    env: typeof body.env === 'object' && body.env !== null
      ? Object.fromEntries(
        Object.entries(body.env as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    cwd: readOptionalQueryString(body.cwd),
    url: readOptionalQueryString(body.url),
    headers: typeof body.headers === 'object' && body.headers !== null
      ? Object.fromEntries(
        Object.entries(body.headers as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    envVars: Array.isArray(body.envVars)
      ? body.envVars.filter((entry): entry is string => typeof entry === 'string')
      : undefined,
    bearerTokenEnvVar: readOptionalQueryString(body.bearerTokenEnvVar),
    envHttpHeaders: typeof body.envHttpHeaders === 'object' && body.envHttpHeaders !== null
      ? Object.fromEntries(
        Object.entries(body.envHttpHeaders as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
  };
};

const parseProviderSkillCreatePayload = (payload: unknown): ProviderSkillCreateInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const rawEntries = Array.isArray(body.entries)
    ? body.entries
    : typeof body.content === 'string'
      ? [{
          content: body.content,
          directoryName: body.directoryName,
          fileName: body.fileName,
          files: body.files,
        }]
      : null;

  if (!rawEntries || rawEntries.length === 0) {
    throw new AppError('At least one skill entry is required.', {
      code: 'PROVIDER_SKILLS_REQUIRED',
      statusCode: 400,
    });
  }

  const entries = rawEntries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new AppError(`Skill entry ${index + 1} must be an object.`, {
        code: 'INVALID_REQUEST_BODY',
        statusCode: 400,
      });
    }

    const record = entry as Record<string, unknown>;
    const content = typeof record.content === 'string' ? record.content : '';
    const directoryName = readOptionalQueryString(record.directoryName);
    const fileName = readOptionalQueryString(record.fileName);
    const rawFiles = record.files;

    if (!content.trim()) {
      throw new AppError(`Skill entry ${index + 1} must include markdown content.`, {
        code: 'PROVIDER_SKILL_CONTENT_REQUIRED',
        statusCode: 400,
      });
    }

    if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
      throw new AppError(`Skill entry ${index + 1} files must be an array.`, {
        code: 'INVALID_REQUEST_BODY',
        statusCode: 400,
      });
    }

    const files: ProviderSkillCreateFile[] | undefined = rawFiles?.map((file, fileIndex) => {
      if (!file || typeof file !== 'object') {
        throw new AppError(`Skill entry ${index + 1} file ${fileIndex + 1} must be an object.`, {
          code: 'INVALID_REQUEST_BODY',
          statusCode: 400,
        });
      }

      const fileRecord = file as Record<string, unknown>;
      const relativePath = readOptionalQueryString(fileRecord.relativePath);
      const fileContent = typeof fileRecord.content === 'string' ? fileRecord.content : null;
      const encoding = fileRecord.encoding === 'utf8' || fileRecord.encoding === 'base64'
        ? fileRecord.encoding
        : null;

      if (!relativePath || fileContent === null || !encoding) {
        throw new AppError(
          `Skill entry ${index + 1} file ${fileIndex + 1} requires relativePath, content, and encoding.`,
          {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
          },
        );
      }

      return {
        relativePath,
        content: fileContent,
        encoding,
      };
    });

    return {
      content,
      directoryName,
      fileName,
      files,
    };
  });

  return { entries };
};

const parseProvider = (value: unknown): LLMProvider => {
  const normalized = normalizeProviderParam(value);
  if (
    normalized === 'claude'
    || normalized === 'codex'
    || normalized === 'cursor'
    || normalized === 'devin'
    || normalized === 'gemini'
    || normalized === 'opencode'
  ) {
    return normalized;
  }

  throw new AppError(`Unsupported provider "${normalized}".`, {
    code: 'UNSUPPORTED_PROVIDER',
    statusCode: 400,
  });
};

/**
 * Devin работает через корпоративный Connection Layer: использовать провайдер
 * может любой авторизованный пользователь, а управление каналами
 * (/devin/connections) — только владелец площадки.
 */
const assertDevinAdminAccess = (): void => {
  if (!OPEN_REGISTRATION) {
    return;
  }
  const userId = getRequestRuntimeContext()?.userId;
  const numericUserId = userId === undefined || userId === null ? NaN : Number(userId);
  if (!Number.isFinite(numericUserId) || !isPlatformOwnerWebUser(numericUserId)) {
    throw new AppError('Devin connections are managed by the platform owner.', {
      code: 'PROVIDER_NOT_ALLOWED',
      statusCode: 403,
    });
  }
};

/**
 * Любая session-строка имеет владельца: `account_dir` аккаунта и/или
 * `initiated_by_user_id` автора. Гость может трогать только свои строки.
 * Строки без владельца (наследие до атрибуции, машинные записи) — только
 * владельцу площадки.
 *
 * Проверка общая для ВСЕХ провайдеров: раньше она стояла только на
 * devin-строках, и чужой claude-чат открывался по прямой ссылке — история,
 * rewind, переименование, удаление (IDOR, аудит 10.10.26).
 */
const assertSessionRowAllowed = (sessionId: string): void => {
  if (!OPEN_REGISTRATION) {
    return;
  }
  const row = sessionsDb.getSessionById(sessionId);
  if (!row) {
    return;
  }
  const userId = getRequestRuntimeContext()?.userId;
  const numericUserId = userId === undefined || userId === null ? NaN : Number(userId);
  const isOwner = Number.isFinite(numericUserId) && isPlatformOwnerWebUser(numericUserId);
  if (isOwner) {
    return;
  }
  if (row.initiated_by_user_id != null && Number(row.initiated_by_user_id) === numericUserId) {
    return;
  }
  const activeDir = getActiveAccountDir();
  if (row.account_dir == null || row.account_dir !== activeDir) {
    throw new AppError('This session belongs to another user.', {
      code: 'PROVIDER_NOT_ALLOWED',
      statusCode: 403,
    });
  }
};

/**
 * Видимость чата в списке «выполняется сейчас».
 */
const isRunningSessionVisible = (row: { account_dir?: string | null; initiated_by_user_id?: number | null } | null | undefined): boolean => {
  if (!OPEN_REGISTRATION) {
    return true;
  }
  const userId = getRequestRuntimeContext()?.userId;
  const numericUserId = userId === undefined || userId === null ? NaN : Number(userId);
  if (Number.isFinite(numericUserId) && isPlatformOwnerWebUser(numericUserId)) {
    return true;
  }
  if (!row) {
    return false;
  }
  if (row.initiated_by_user_id != null && Number(row.initiated_by_user_id) === numericUserId) {
    return true;
  }
  return row.account_dir != null && row.account_dir === getActiveAccountDir();
};

// Админка каналов (создание/правка/удаление/креды) — строго владельцу; идёт
// первой, чтобы /devin/connections не перехватывался общим правилом ниже.
// Чтение списка — всем пользователям: сотрудник видит состояние подписок
// («лимит до …») и переключается сам, как владелец (решение владельца
// 03.12.26 — скрытие состояния подписок мешало контролировать ситуацию;
// до этого список был owner-only и меню сотрудника сворачивалось в одну
// обобщённую строку «корпоративный»). Секретов в выдаче нет — toView
// отдаёт метаданные и здоровье, креды лежат в файлах каналов.
router.use('/devin/connections', (req: Request, _res: Response, next: express.NextFunction) => {
  try {
    const isCollectionRead = req.method === 'GET' && (req.path === '/' || req.path === '');
    if (!isCollectionRead) {
      assertDevinAdminAccess();
    }
    next();
  } catch (error) {
    next(error);
  }
});

// ----------------- Devin connections (admin, owner-only) -----------------

const parseConnectionId = (value: unknown): number => {
  const id = Number(readPathParam(value, 'connectionId'));
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError('Invalid connectionId.', { code: 'INVALID_PATH_PARAMETER', statusCode: 400 });
  }
  return id;
};

/** Список каналов: метаданные и здоровье, без секретов. */
router.get(
  '/devin/connections',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ connections: devinConnectionsService.listConnections() }));
  }),
);

/** Новый канал: каталог под креды создаётся сразу, сама креда — /credential. */
router.post(
  '/devin/connections',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = devinConnectionsService.createConnection({
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : undefined,
      priority: typeof body.priority === 'number' ? body.priority : undefined,
    });
    res.status(201).json(createApiSuccessResponse({ connection }));
  }),
);

router.patch(
  '/devin/connections/:connectionId',
  asyncHandler(async (req: Request, res: Response) => {
    const id = parseConnectionId(req.params.connectionId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = devinConnectionsService.updateConnection(id, {
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      priority: typeof body.priority === 'number' ? body.priority : undefined,
      accountEmail: typeof body.accountEmail === 'string' ? body.accountEmail : (body.accountEmail === null ? null : undefined),
    });
    res.json(createApiSuccessResponse({ connection }));
  }),
);

router.delete(
  '/devin/connections/:connectionId',
  asyncHandler(async (req: Request, res: Response) => {
    const id = parseConnectionId(req.params.connectionId);
    devinConnectionsService.deleteConnection(id);
    res.json(createApiSuccessResponse({ deleted: true }));
  }),
);

/**
 * Замена креды канала: тело — содержимое credentials.toml целиком
 * (`credentialsToml`). Хранится файлом 0600, после записи — живая проба.
 */
router.post(
  '/devin/connections/:connectionId/credential',
  asyncHandler(async (req: Request, res: Response) => {
    const id = parseConnectionId(req.params.connectionId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const credentialsToml = typeof body.credentialsToml === 'string' ? body.credentialsToml : '';
    const connection = await devinConnectionsService.installCredential(id, credentialsToml);
    res.json(createApiSuccessResponse({ connection }));
  }),
);

/** Живая проба `devin auth status` с XDG_DATA_HOME канала. */
router.post(
  '/devin/connections/:connectionId/health',
  asyncHandler(async (req: Request, res: Response) => {
    const id = parseConnectionId(req.params.connectionId);
    const connection = await devinConnectionsService.checkHealth(id);
    res.json(createApiSuccessResponse({ connection }));
  }),
);

/** Чаты, прибитые к каналу: кто инициировал, когда, статус архива. */
router.get(
  '/devin/connections/:connectionId/tasks',
  asyncHandler(async (req: Request, res: Response) => {
    const id = parseConnectionId(req.params.connectionId);
    res.json(createApiSuccessResponse({ tasks: devinConnectionsService.listTasks(id) }));
  }),
);

const parseSessionRenameSummary = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!summary) {
    throw new AppError('Summary is required.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  if (summary.length > 500) {
    throw new AppError('Summary must not exceed 500 characters.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  return summary;
};

const parseSessionSearchQuery = (value: unknown): string => {
  const query = readOptionalQueryString(value) ?? '';
  if (query.length < 2) {
    throw new AppError('Query must be at least 2 characters', {
      code: 'INVALID_SEARCH_QUERY',
      statusCode: 400,
    });
  }

  return query;
};

const parseSessionSearchLimit = (value: unknown): number => {
  const raw = readOptionalQueryString(value);
  if (!raw) {
    return 50;
  }

  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new AppError('limit must be a valid integer.', {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return Math.max(1, Math.min(parsed, 100));
};

const parseBoundedIntegerQuery = <T extends number | null>(
  value: unknown,
  name: string,
  fallback: T,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | T => {
  const raw = readOptionalQueryString(value);
  if (raw === undefined) {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new AppError(`${name} must be an integer between ${minimum} and ${maximum}.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return parsed;
};

const parseSessionModelPayload = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = readOptionalQueryString(body.model);
  if (!model) {
    throw new AppError('model is required.', {
      code: 'MODEL_REQUIRED',
      statusCode: 400,
    });
  }

  return model;
};

const parseSessionEffortPayload = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const effort = readOptionalQueryString(body.effort);
  if (!effort) {
    throw new AppError('effort is required.', {
      code: 'EFFORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (effort.length > 32) {
    throw new AppError('effort must be 32 characters or fewer.', {
      code: 'INVALID_EFFORT',
      statusCode: 400,
    });
  }

  return effort;
};

const parseModelRecordId = (value: unknown): number => {
  const rawRecordId = readPathParam(value, 'recordId').trim();
  if (!/^\d+$/.test(rawRecordId)) {
    throw new AppError('recordId must be a positive integer.', {
      code: 'INVALID_MODEL_RECORD_ID',
      statusCode: 400,
    });
  }

  const recordId = Number.parseInt(rawRecordId, 10);
  if (!Number.isSafeInteger(recordId) || recordId < 1) {
    throw new AppError('recordId must be a positive integer.', {
      code: 'INVALID_MODEL_RECORD_ID',
      statusCode: 400,
    });
  }

  return recordId;
};

const parseCustomProviderModelPayload = (payload: unknown): CustomProviderModelInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = readOptionalQueryString(body.model);
  const id = readOptionalQueryString(body.id);
  if (!model) {
    throw new AppError('model is required.', {
      code: 'MODEL_NAME_REQUIRED',
      statusCode: 400,
    });
  }
  if (!id) {
    throw new AppError('id is required.', {
      code: 'MODEL_ID_REQUIRED',
      statusCode: 400,
    });
  }
  if (model.length > 80) {
    throw new AppError('model must be 80 characters or fewer.', {
      code: 'MODEL_NAME_TOO_LONG',
      statusCode: 400,
    });
  }
  if (id.length > 200 || /\s/.test(id)) {
    throw new AppError('id must be 200 characters or fewer and cannot contain whitespace.', {
      code: 'INVALID_MODEL_ID',
      statusCode: 400,
    });
  }

  return { model, id };
};

router.get(
  '/:provider/auth/status',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const status = await providerAuthService.getProviderAuthStatus(provider);
    res.json(createApiSuccessResponse(status));
  }),
);

router.get(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    // No Devin CLI on this host (a selfhost copy) — no model catalog, so the
    // picker hides the Devin tab exactly as it does for guests.
    if (provider === 'devin' && !isDevinCliInstalled()) {
      throw new AppError('Devin CLI is not installed on this server.', {
        code: 'PROVIDER_NOT_INSTALLED',
        statusCode: 404,
      });
    }
    // Персональные белые списки: ограниченный аккаунт видит только свои модели.
    const models = applyDevinModelAllowlistToCatalog(
      provider,
      getRequestRuntimeContext()?.userId,
      await providerModelsService.getProviderModels(provider),
    );
    res.json(createApiSuccessResponse({ provider, models }));
  }),
);

router.post(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    assertDevinModelCatalogWritable(provider, getRequestRuntimeContext()?.userId);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.createCustomModel(provider, input);
    res.status(201).json(createApiSuccessResponse({ provider, ...result }));
  }),
);

router.patch(
  '/:provider/models/:recordId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    assertDevinModelCatalogWritable(provider, getRequestRuntimeContext()?.userId);
    const recordId = parseModelRecordId(req.params.recordId);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.updateCustomModel(provider, recordId, input);
    res.json(createApiSuccessResponse({ provider, ...result }));
  }),
);

router.delete(
  '/:provider/models/:recordId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    assertDevinModelCatalogWritable(provider, getRequestRuntimeContext()?.userId);
    const recordId = parseModelRecordId(req.params.recordId);
    const result = await providerModelsService.deleteCustomModel(provider, recordId);
    res.json(createApiSuccessResponse({ provider, ...result }));
  }),
);

/**
 * Reports which model one session is using. `requestedModel` lets the client
 * pass the default it would otherwise send, so a session that has not been
 * sent on yet resolves to that instead of the catalog default.
 */
router.get(
  '/:provider/sessions/:sessionId/active-model',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const requestedModel = readOptionalQueryString(req.query.requestedModel);
    const result = await providerModelsService.resolveSessionModel(provider, {
      sessionId,
      requestedModel,
      userId: getRequestRuntimeContext()?.userId,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/:provider/sessions/:sessionId/active-model',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const requestedModel = parseSessionModelPayload(req.body);
    const model = clampDevinModelForUser(provider, getRequestRuntimeContext()?.userId, requestedModel) ?? requestedModel;
    const stored = providerModelsService.setSessionModel(provider, sessionId, model);
    // A session row only exists once the gateway has allocated one. Report the
    // selection back either way so the client can hold it until the first send.
    res.json(createApiSuccessResponse(
      stored ?? { provider, sessionId, model, effort: null, source: 'session' as const },
    ));
  }),
);

/** Records the reasoning-effort choice for one app session. */
router.post(
  '/:provider/sessions/:sessionId/active-effort',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const effort = parseSessionEffortPayload(req.body);
    const stored = providerModelsService.setSessionEffort(provider, sessionId, effort);
    // Mirror active-model behavior for a composer that picked an effort just
    // before the session gateway created its row.
    res.json(createApiSuccessResponse(
      stored ?? { provider, sessionId, effort, source: 'session' as const },
    ));
  }),
);

// ----------------- Skills routes -----------------
router.get(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const skills = await providerSkillsService.listProviderSkills(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

router.post(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const input = parseProviderSkillCreatePayload(req.body);
    const skills = await providerSkillsService.addProviderSkills(provider, input);
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

router.delete(
  '/:provider/skills/:directoryName',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerSkillsService.removeProviderSkill(provider, {
      directoryName: readPathParam(req.params.directoryName, 'directoryName'),
    });
    res.json(createApiSuccessResponse(result));
  }),
);

// ----------------- MCP routes -----------------
router.get(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const scope = parseMcpScope(req.query.scope);

    if (scope) {
      const servers = await providerMcpService.listProviderMcpServersForScope(provider, scope, { workspacePath });
      res.json(createApiSuccessResponse({ provider, scope, servers }));
      return;
    }

    const groupedServers = await providerMcpService.listProviderMcpServers(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, scopes: groupedServers }));
  }),
);

router.post(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const payload = parseMcpUpsertPayload(req.body);
    const server = await providerMcpService.upsertProviderMcpServer(provider, payload);
    res.status(201).json(createApiSuccessResponse({ server }));
  }),
);

router.delete(
  '/:provider/mcp/servers/:name',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const scope = parseMcpScope(req.query.scope);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const result = await providerMcpService.removeProviderMcpServer(provider, {
      name: readPathParam(req.params.name, 'name'),
      scope,
      workspacePath,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/mcp/servers/global',
  asyncHandler(async (req: Request, res: Response) => {
    const payload = parseMcpUpsertPayload(req.body);
    if (payload.scope === 'local') {
      throw new AppError('Global MCP add supports only "user" or "project" scopes.', {
        code: 'INVALID_GLOBAL_MCP_SCOPE',
        statusCode: 400,
      });
    }

    const results = await providerMcpService.addMcpServerToAllProviders({
      ...payload,
      scope: payload.scope === 'user' ? 'user' : 'project',
    });
    res.status(201).json(createApiSuccessResponse({ results }));
  }),
);

router.get(
  '/capabilities',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse({
      providers: providerCapabilitiesService.listAllProviderCapabilities(),
    }));
  }),
);

router.get(
  '/:provider/capabilities',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(
      providerCapabilitiesService.getProviderCapabilities(provider),
    ));
  }),
);

// ----------------- Session routes -----------------
/**
 * Session gateway entry point: allocates the stable app-facing session id for
 * a brand-new chat. The frontend must call this before the first `chat.send`
 * so the session id in the URL, the store, and the websocket all agree from
 * the very first message — there is no client-visible session-id handoff.
 */
router.post(
  '/sessions',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = parseProvider(body.provider);
    const projectPath = typeof body.projectPath === 'string' ? body.projectPath : '';
    const initialMessage = typeof body.initialMessage === 'string' ? body.initialMessage : '';
    const initial = body.initialSend && typeof body.initialSend === 'object' && !Array.isArray(body.initialSend)
      ? body.initialSend as Record<string, unknown>
      : null;
    const clientMessageId = parseChatClientMessageId(initial?.clientMessageId);
    if (body.initialSend !== undefined && !clientMessageId) {
      throw new AppError('Invalid initial message ID.', { code: 'INVALID_CLIENT_MESSAGE_ID', statusCode: 400 });
    }
    const options = initial?.options;
    const result = await sessionsService.createAppSession(
      provider, projectPath, initialMessage, getRequestRuntimeContext()?.userId,
      clientMessageId ? {
        clientMessageId,
        options: options && typeof options === 'object' && !Array.isArray(options) ? options as Record<string, unknown> : {},
      } : undefined,
    );
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

/**
 * Страховочная копия первого сообщения (write-ahead): клиент открывает
 * чат, видит его пустым и забирает недоставленный текст для повторной
 * отправки. Отдаётся только владельцу строки — обычный gate сессии.
 */
router.get(
  '/sessions/:sessionId/pending-first-message',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId ?? '');
    res.setHeader('Cache-Control', 'no-store');
    const pending = sessionsService.getPendingFirstMessage(sessionId);
    const branch = pending && !pending.send ? sessionsDb.getCodexBranch(sessionId) : null;
    // An old page can recover identified sends and Codex edits. It used to
    // invent a second ID when recovering an unidentified legacy draft.
    if (!pending || (!pending.send && !branch && req.query.identity !== '1')) {
      res.json(createApiSuccessResponse({ pendingFirstMessage: null }));
      return;
    }
    res.json(createApiSuccessResponse({
      pendingFirstMessage: pending.text,
      clientMessageId: pending.send?.clientMessageId ?? (branch ? `codex-edit-${sessionId}` : `first-${sessionId}`),
      options: pending.send?.options,
      ...(branch ? { attachments: JSON.parse(branch.attachments) } : {}),
    }));
  }),
);

router.get(
  '/sessions/running',
  asyncHandler(async (_req: Request, res: Response) => {
    let sessions = sessionsService.listRunningSessions();
    sessions = sessions.filter((session) =>
      (session.provider !== 'devin' && session.provider !== 'gemini')
      || isRunningSessionVisible(sessionsDb.getSessionById(session.sessionId)));
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/recent',
  asyncHandler(async (req: Request, res: Response) => {
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', 40, 1, 100);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);
    // Без параметра — лента всех чатов (как было). С параметром — один блок
    // верхней панели: «Проекты» или «2-й сервер».
    const serverScope = typeof req.query.serverScope === 'string'
      ? normalizeServerScope(req.query.serverScope)
      : undefined;
    // Body-carried provider does not pass through the /devin router prefix.
    const providerSpace = req.query.space === 'codex' || req.query.space === 'devin' || req.query.space === 'claude'
      ? req.query.space
      : undefined;
    // includeInternal — показать служебные чаты (auto-запуски, /tmp, e2e-папки), кроме «Промптов».
    const includeInternal = req.query.includeInternal === '1' || req.query.includeInternal === 'true';
    const page = sessionsService.listRecentSessions(limit, offset, serverScope, providerSpace, includeInternal);
    res.json(createApiSuccessResponse(page));
  }),
);

// Превью строк главного экрана: ?ids=a,b,c — последние слова человека и ответ.
router.get(
  '/sessions/previews',
  asyncHandler(async (req: Request, res: Response) => {
    const raw = typeof req.query.ids === 'string' ? req.query.ids : '';
    const sessionIds = raw
      .split(',')
      .map((value) => value.trim())
      .filter((value) => SESSION_ID_PATTERN.test(value));
    const previews = await sessionConversationsSearchService.readPreviews(sessionIds);
    res.json(createApiSuccessResponse({ previews }));
  }),
);

router.get(
  '/sessions/archived',
  asyncHandler(async (_req: Request, res: Response) => {
    const sessions = sessionsService.listArchivedSessions();
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.post(
  '/sessions/:sessionId/server-scope',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    // null — «как у папки»; строка — явный блок верхней панели.
    const raw = (req.body ?? {}).serverScope;
    const serverScope = raw === null ? null : normalizeServerScope(raw);
    const result = sessionsService.setSessionServerScope(sessionId, serverScope);
    res.json(createApiSuccessResponse(result));
  }),
);

const VALID_SESSION_MARKS = new Set(['none', 'flag', 'done']);

router.post(
  '/sessions/:sessionId/mark',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const mark = (req.body ?? {}).mark;
    if (typeof mark !== 'string' || !VALID_SESSION_MARKS.has(mark)) {
      throw new AppError("mark must be one of: 'none', 'flag', 'done'.", { code: 'INVALID_MARK', statusCode: 400 });
    }
    // Живое обновление чата (session_upserted) здесь не рассылаем: клиент
    // принимает его как «в чате новое» — ставил жёлтую точку внимания, а
    // открытая вкладка теряла строку из списка до перезагрузки (проверено
    // 25.09.26). Нажавшая вкладка меняет ярлык сама, остальные увидят его
    // при следующей загрузке списка.
    const result = sessionsService.setSessionMark(sessionId, mark as 'none' | 'flag' | 'done');
    res.json(createApiSuccessResponse(result));
  }),
);

/**
 * Отметка «из чата «Промптов» промпт ушёл кнопкой «В новый чат». Ставит
 * сама вкладка после того, как текст поставлен в очередь нового чата;
 * идемпотентна (повторное нажатие кнопки просто оставляет 1).
 */
router.post(
  '/sessions/:sessionId/prompt-launched',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const launched = (req.body ?? {}).launched !== false;
    const result = sessionsService.setSessionPromptLaunched(sessionId, launched);
    res.json(createApiSuccessResponse(result));
  }),
);

router.get(
  '/sessions/:sessionId/provider-id',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const providerSessionId = sessionsService.getProviderSessionId(sessionId);
    res.json(createApiSuccessResponse({ sessionId: providerSessionId }));
  }),
);

/**
 * Возврат чата к своему сообщению: всё, начиная с него, убирается из
 * разговора (полная копия остаётся рядом с файлом), идущий ход
 * останавливается. В ответе — текст сообщения для поля ввода.
 */
router.post(
  '/sessions/:sessionId/rewind',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const messageId = typeof body.messageId === 'string' && body.messageId.trim() ? body.messageId.trim() : null;
    const text = typeof body.text === 'string' && body.text.trim() ? body.text : null;
    if (!messageId && !text) {
      throw new AppError('Не указано, к какому сообщению вернуться.', {
        code: 'REWIND_TARGET_REQUIRED',
        statusCode: 400,
      });
    }
    const result = await sessionRewindService.rewind({ sessionId, messageId, text });
    res.json(createApiSuccessResponse(result));
  }),
);

router.get('/sessions/:sessionId/codex-context', asyncHandler(async (req: Request, res: Response) => {
  const sessionId = parseSessionId(req.params.sessionId);
  assertSessionRowAllowed(sessionId);
  res.set('Cache-Control', 'no-store').json(createApiSuccessResponse(contextJob(sessionId)));
}));

router.post('/sessions/:sessionId/codex-context', asyncHandler(async (req: Request, res: Response) => {
  const sessionId = parseSessionId(req.params.sessionId);
  assertSessionRowAllowed(sessionId);
  const { action, requestId } = req.body ?? {};
  if (!['compact', 'handoff'].includes(action) || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    throw new AppError('Проверьте действие с контекстом.', { statusCode: 400 });
  }
  res.json(createApiSuccessResponse(startContextJob(sessionId, action, requestId)));
}));

router.get(
  '/sessions/:sessionId/history-branch',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const source = sessionsDb.getCodexBranch(sessionId);
    const parentSessionId = source && sessionsDb.getSessionById(source.parent_id) ? source.parent_id : null;
    if (parentSessionId) assertSessionRowAllowed(parentSessionId);
    res.json(createApiSuccessResponse({ parentSessionId }));
  }),
);

router.post(
  '/sessions/:sessionId/history-branch',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const { requestId, messageId, editedText } = req.body ?? {};
    if (typeof requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)
      || typeof messageId !== 'string' || !/^codex-turn-[a-z0-9_-]{1,128}$/i.test(messageId)
      || (editedText !== null && (typeof editedText !== 'string' || !editedText.trim() || editedText.length > 250_000))) {
      throw new AppError('Проверьте выбранное сообщение и текст правки.', { statusCode: 400 });
    }
    res.json(createApiSuccessResponse(await branchCodexHistory({ sessionId, requestId, messageId, editedText })));
  }),
);

router.get(
  '/sessions/:sessionId/usage-account',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    res.set('Cache-Control', 'private, no-store');
    res.json(createApiSuccessResponse({ connectionId: sessionsDb.getDevinUsageConnection(sessionId) }));
  }),
);

router.get(
  '/sessions/:sessionId/token-usage',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const result = await providerTokenUsageService.getSessionTokenUsage(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

// Must stay registered after the static and session-specific routes so their
// literals never match the generic `:sessionId` parameter.
router.get(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const result = sessionsService.getSessionDetailsById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.delete(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const force = parseOptionalBooleanQuery(req.query.force, 'force') ?? false;
    const deletedFromDisk = parseOptionalBooleanQuery(req.query.deletedFromDisk, 'deletedFromDisk') ?? force;
    const result = await sessionsService.deleteOrArchiveSessionById(sessionId, {
      force,
      deletedFromDisk,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/restore',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const result = sessionsService.restoreSessionById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.put(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const summary = parseSessionRenameSummary(req.body);
    const result = sessionsService.renameSessionById(sessionId, summary);
    res.json(createApiSuccessResponse(result));
  }),
);

router.get(
  '/sessions/:sessionId/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', null, 0);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);

    const result = await sessionsService.fetchHistory(sessionId, {
      limit,
      offset,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

// Полная переписка одним потоком NDJSON — для выгрузки чата в файл.
//
// Постраничный `/messages` с limit=null у Claude-читалки отдаёт лишь хвост
// файла (12 МБ): у длинного чата выгрузка начиналась с середины, первых
// сообщений не было (Егор 17.10.26: «чат должен быть весь всегда»). Здесь
// каждое сообщение пишется в ответ по мере чтения источника, поэтому длина
// переписки не ограничена, а память службы не растёт с размером файла.
router.get(
  '/sessions/:sessionId/messages/export',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertSessionRowAllowed(sessionId);

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    req.on('close', () => {
      closed = true;
    });

    try {
      for await (const message of sessionsService.streamHistory(sessionId)) {
        if (closed) return;
        res.write(`${JSON.stringify(message)}\n`);
      }
      res.end();
    } catch (error) {
      // Заголовки уже ушли — ошибку докладываем маркерной строкой потока.
      if (!closed) {
        const reason = error instanceof Error ? error.message : String(error);
        res.write(`${JSON.stringify({ exportError: reason })}\n`);
        res.end();
      }
    }
  }),
);

router.get('/search/sessions', asyncHandler(async (req: Request, res: Response) => {
  const query = parseSessionSearchQuery(req.query.q);
  const limit = parseSessionSearchLimit(req.query.limit);
  // Панель ищет внутри одной папки и одной вкладки; без них — по всем чатам.
  const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim()
    ? req.query.projectId.trim()
    : null;
  const serverScope = typeof req.query.serverScope === 'string' && req.query.serverScope
    ? normalizeServerScope(req.query.serverScope)
    : null;
  const providerSpace = req.query.space === 'codex' || req.query.space === 'devin' || req.query.space === 'claude'
    ? req.query.space
    : null;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  const abortController = new AbortController();
  req.on('close', () => {
    closed = true;
    abortController.abort();
  });

  try {
    await sessionConversationsSearchService.search({
      query,
      limit,
      projectId,
      serverScope,
      providerSpace,
      signal: abortController.signal,
      onTitleResults: (titleResults) => {
        if (!closed) {
          res.write(`event: title-results\ndata: ${JSON.stringify({ titleResults })}\n\n`);
        }
      },
      onProgress: ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
        if (closed) {
          return;
        }

        if (projectResult) {
          res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
          return;
        }

        res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
      },
    });

    if (!closed) {
      res.write('event: done\ndata: {}\n\n');
    }
  } catch (error) {
    console.error('Error searching conversations:', error);
    if (!closed) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
    }
  } finally {
    if (!closed) {
      res.end();
    }
  }
}));

export default router;
