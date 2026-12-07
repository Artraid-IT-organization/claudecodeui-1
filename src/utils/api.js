import { IS_PLATFORM } from "../shared/utils";

import { doorFetch, getDoorBase } from "./doors";

export const AUTH_TOKEN_REFRESHED_EVENT = 'auth-token-refreshed';
export const AUTH_SESSION_EXPIRED_EVENT = 'auth-session-expired';

// Only accept a refreshed token that has this app's issued JWT shape
// (three base64url segments). An attacker-injected/malformed header value
// must never overwrite the stored auth token.
/**
 * @param {unknown} token
 * @returns {token is string}
 */
export const isValidRefreshedToken = (token) =>
  typeof token === 'string' &&
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

const readTokenClaims = (token) => {
  if (!isValidRefreshedToken(token)) {
    return null;
  }

  try {
    const encodedPayload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = encodedPayload.padEnd(
      encodedPayload.length + ((4 - (encodedPayload.length % 4)) % 4),
      '=',
    );
    const payload = JSON.parse(atob(paddedPayload));

    if (
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp)
    ) {
      return null;
    }

    return { issuedAt: payload.iat * 1000, expiresAt: payload.exp * 1000 };
  } catch {
    return null;
  }
};

// Tolerance for client/server clock skew. The server's own jwt.verify is the
// real authority; this check only decides whether the client should discard a
// token locally. Without an allowance, a browser clock running slightly ahead
// reads a still-server-valid token as expired and drops the session.
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

export const isAuthTokenExpired = (token) => {
  const claims = readTokenClaims(token);
  return claims ? Date.now() >= claims.expiresAt + TOKEN_EXPIRY_SKEW_MS : false;
};

export const getAuthTokenRefreshDelay = (token) => {
  const claims = readTokenClaims(token);
  if (!claims) {
    return null;
  }

  const refreshAt = claims.issuedAt + ((claims.expiresAt - claims.issuedAt) / 2);
  // Пол не меньше минуты: на часах, убежавших вперёд, «0» превращал
  // планировщик refresh в цикл «запрос → ответ → снова 0».
  return Math.max(60_000, refreshAt - Date.now());
};

// Браузер может не дать хранилище (отключены данные сайта, приватный webview,
// переполнение): localStorage бросает, а не молчит. Тогда в localStorage
// остаётся старый протухший токен, каждое чтение сносило свежий вход — петля
// «вход → сброс» без единой ошибки на экране (06.12.26). Живой токен
// дополнительно держим в памяти страницы: до перезагрузки сессия работает,
// после — честный экран входа, а не цикл.
let memoryAuthToken = null;
// Токен, который сервер выдал в этой загрузке страницы (enter/login/refresh),
// локальной проверкой срока не сносится: сервер — источник истины. Часы
// устройства, убежавшие вперёд, иначе превращали каждый свежий вход в петлю
// «выдали токен → клиент прочитал его протухшим → сброс → повторный вход».
let serverIssuedToken = null;

const storageGet = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const storageSet = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // записать некуда — токен держится в памяти до перезагрузки
  }
};

const storageRemove = (key) => {
  try {
    localStorage.removeItem(key);
  } catch {
    // хранилище недоступно — и не требуется
  }
};

// Тихая очистка токена (logout, отказ сервера) — БЕЗ события «сессия истекла»:
// событие запускает автоматический повторный вход по запомненной ссылке, и
// штатный выход превратился бы в мгновенный повторный вход.
export const clearAuthToken = () => {
  memoryAuthToken = null;
  serverIssuedToken = null;
  storageRemove('auth-token');
};

export const expireAuthSession = () => {
  clearAuthToken();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(AUTH_SESSION_EXPIRED_EVENT));
  }
};

export const getStoredAuthToken = () => {
  const token = memoryAuthToken || storageGet('auth-token');
  if (token && token !== serverIssuedToken && isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return token;
};

export const storeAuthToken = (token) => {
  if (!isValidRefreshedToken(token)) {
    return false;
  }

  memoryAuthToken = token;
  serverIssuedToken = token;
  storageSet('auth-token', token);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_TOKEN_REFRESHED_EVENT, { detail: token }));
  }
  return true;
};

// Одинаковые запросы на чтение, отправленные одновременно, уходят на сервер
// один раз. При открытии чата разные части страницы независимо просили одно и
// то же (список проектов, данные taskmaster) с разницей в десятки миллисекунд —
// замер 14.09.26: 38 запросов, из них повторов на сервер ушло больше десятка.
// Склеиваются только запросы, которые ещё в полёте; готовый ответ не
// запоминается, так что свежесть данных та же. Запрос со своим сигналом отмены
// не склеивается: отмена одного не должна обрывать другой.
const inFlightReads = new Map();

const isShareableRead = (options) => {
  const method = (options.method || 'GET').toUpperCase();
  return method === 'GET' && !options.body && !options.signal && !options.headers;
};

// Utility function for authenticated API calls
/**
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<Response>}
 */
export const authenticatedFetch = (url, options = {}, doorOptions = {}) => {
  if (isShareableRead(options)) {
    const key = `${getStoredAuthToken() || ''} ${url}`;
    let shared = inFlightReads.get(key);
    if (!shared) {
      shared = sendAuthenticatedFetch(url, options, doorOptions).finally(() => {
        inFlightReads.delete(key);
      });
      inFlightReads.set(key, shared);
    }
    // Исходный ответ не читается никем, каждый получает свою копию.
    return shared.then((response) => response.clone());
  }
  return sendAuthenticatedFetch(url, options, doorOptions);
};

/**
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<Response>}
 */
const sendAuthenticatedFetch = (url, options = {}, doorOptions = {}) => {
  const token = getStoredAuthToken();

  const defaultHeaders = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return doorFetch(url, {
    ...options,
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }, doorOptions).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeAuthToken(refreshedToken);
    }
    // Only surface "session expired" when a token was actually sent - the
    // server sets this same header for a plain "no token provided" 401 too
    // (e.g. an anonymous pre-login status/health check), which is the
    // normal, expected state for a visitor who has never logged in, not an
    // expired session worth alarming them about.
    //
    // The token sent with this request must still BE the stored one: a 401
    // can arrive late, after a silent re-login already installed a fresh
    // session. Without the equality check every stale 401 wiped the new
    // session again, and the screens alternated login <-> loading for as
    // long as old-token responses kept landing (26.10.26).
    if (token && response.headers.get('X-Auth-Error') && getStoredAuthToken() === token) {
      expireAuthSession();
    }
    return response;
  });
};

// API endpoints
export const api = {
  // Auth endpoints (no token required)
  auth: {
    status: () => doorFetch('/api/auth/status', {}, { gate: true }),
    // gate+retryable: вход идемпотентен (сервер лишь проверяет пару и выдаёт
    // токен), а замёрзший ответ без повтора оставлял человека на экране входа.
    login: (username, password) => doorFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }, { gate: true, retryable: true }),
    register: (username, password) => doorFetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    // OPEN_REGISTRATION-only: passwordless account creation, gated by a
    // single-use invite token (see /invite/<token>). 403s with
    // OPEN_REGISTRATION_DISABLED on every other instance.
    registerOpen: (username, inviteToken) => doorFetch('/api/auth/register-open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, inviteToken }),
    }),
    // Instant login via a persistent login-link token (the `/enter/<token>` URL).
    // Timeout: the request used to hang without limit, and on the owner's
    // freezing home route a silent re-login could sit on the login screen
    // for minutes. A timed-out enter is retried by the auth state machine.
    // gate+retryable: enter на сервере — lookup + выдача токена, повтор
    // безопасен; без этого замёрзший POST шёл без ретрая по одному мёртвому
    // адресу и никакая ссылка человека не спасала (05.12.26, заморозка на
    // ноге устройство↔московский релей).
    enter: (token) => doorFetch('/api/auth/enter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      ...(typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? { signal: AbortSignal.timeout(15000) }
        : {}),
    }, { gate: true, retryable: true }),
    // Public: checks whether an invite token (the `/invite/<token>` URL) is
    // still valid before showing the registration form.
    inviteStatus: (token) => doorFetch(`/api/auth/invite-status/${encodeURIComponent(token)}`),
    createInvite: (label) => authenticatedFetch('/api/auth/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    }),
    listInvites: () => authenticatedFetch('/api/auth/invites'),
    getLoginLink: () => authenticatedFetch('/api/auth/login-link'),
    regenerateLoginLink: () => authenticatedFetch('/api/auth/regenerate-login-link', { method: 'POST' }),
    // gate+retryable: обмен токена идемпотентен, а молчание refresh-цикла —
    // та же заморозка провайдера, что и у входа.
    refresh: () => authenticatedFetch('/api/auth/refresh', { method: 'POST' }, { gate: true, retryable: true }),
    user: () => authenticatedFetch('/api/auth/user', {}, { gate: true }),
    logout: () => authenticatedFetch('/api/auth/logout', { method: 'POST' }),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  // gate: список проектов держит заставку «Настройка рабочего пространства» —
  // заморозка провайдера (см. doors.js) на этом запросе оставляла приложение
  // в вечной загрузке. Запрос лёгкий (~0,5 с), поэтому безопасно резать его
  // по времени и пробовать запасной вход, как проверку входа.
  projects: () => authenticatedFetch('/api/projects', {}, { gate: true }),
  archivedProjects: () => authenticatedFetch('/api/projects/archived'),
  /**
   * @param {string} projectId
   * @param {{ limit?: number, offset?: number, space?: string, serverScope?: string }} [options]
   */
  projectSessions: (projectId, { limit = 20, offset = 0, space, serverScope } = {}) => {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    // Панель показывает чаты одного помощника и одного блока — догружать
    // надо тот же срез, иначе страница приходит со всеми помощниками сразу.
    if (space) params.set('space', space);
    if (serverScope) params.set('serverScope', serverScope);
    // gate: страница лёгкая, а без ответа кнопка «показать ещё» молча умирает —
    // на замороженном входе fetch не вернёт ни ответа, ни ошибки.
    return authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/sessions?${params.toString()}`, {}, { gate: true });
  },
  projectTaskmaster: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  // Unified endpoint for persisted session messages.
  // Provider/project metadata are resolved by the backend from sessionId.
  unifiedSessionMessages: (sessionId, _provider = 'claude', { limit = null, offset = 0 } = {}) => {
    const params = new URLSearchParams();
    if (limit !== null) {
      params.append('limit', String(limit));
      params.append('offset', String(offset));
    }
    const queryString = params.toString();
    return authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/messages${queryString ? `?${queryString}` : ''}`);
  },
  renameProject: (projectId, displayName) =>
    authenticatedFetch(`/api/projects/${projectId}/rename`, {
      method: 'PUT',
      body: JSON.stringify({ displayName }),
    }),
  restoreProject: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/restore`, {
      method: 'POST',
    }),
  // Session deletion now mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId, hardDelete = false) => {
    const params = new URLSearchParams();
    if (hardDelete) {
      params.set('force', 'true');
    }
    const qs = params.toString();
    return authenticatedFetch(`/api/providers/sessions/${sessionId}${qs ? `?${qs}` : ''}`, {
      method: 'DELETE',
    });
  },
  getArchivedSessions: () =>
    authenticatedFetch('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId) =>
    // gate: резолв ссылки /session/<id> — одна попытка на id (sessionLookupRef),
    // зависший запрос оставлял бы чат неоткрытым до перезагрузки страницы.
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}`, {}, { gate: true }),
  runningSessions: () =>
    authenticatedFetch('/api/providers/sessions/running'),
  // Последние слова человека и ответ по списку чатов — строки главного экрана.
  sessionPreviews: (sessionIds) =>
    // gate: лёгкий запрос строк главного экрана — без него превью молча
    // пустеют на замороженном входе.
    authenticatedFetch(`/api/providers/sessions/previews?ids=${sessionIds.map(encodeURIComponent).join(',')}`, {}, { gate: true }),
  // `serverScope` — блок верхней панели («Проекты» / «2-й сервер»). Отбор
  // делает сервер: страница берётся по 40 чатов, и отбор после выдачи
  // оставлял бы второй блок почти пустым.
  /**
   * @param {{ limit?: number, offset?: number, serverScope?: 'main' | 'second', providerSpace?: 'codex' | 'devin' | 'claude', includeInternal?: boolean }} [options]
   */
  recentConversations: (options = {}) => {
    const { limit = 40, offset = 0, serverScope, providerSpace, includeInternal } = options;
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    if (serverScope) params.set('serverScope', serverScope);
    if (providerSpace) params.set('space', providerSpace);
    if (includeInternal) params.set('includeInternal', '1');
    // gate: лента сайдбара — без ответа остаются вечные заглушки списка чатов.
    return authenticatedFetch(`/api/providers/sessions/recent?${params.toString()}`, {}, { gate: true });
  },
  providerSessionId: (sessionId) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId) =>
    authenticatedFetch(`/api/providers/sessions/${sessionId}/restore`, {
      method: 'POST',
    }),
  renameSession: (sessionId, summary) =>
    authenticatedFetch(`/api/providers/sessions/${sessionId}`, {
      method: 'PUT',
      body: JSON.stringify({ summary }),
    }),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId, hardDelete = false) => {
    const params = new URLSearchParams();
    if (hardDelete) params.set('force', 'true');
    const qs = params.toString();
    return authenticatedFetch(`/api/projects/${projectId}${qs ? `?${qs}` : ''}`, {
      method: 'DELETE',
    });
  },
  searchConversationsUrl: (query, limit = 50, scope = {}) => {
    const token = getStoredAuthToken();
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (scope.projectId) params.set('projectId', scope.projectId);
    if (scope.serverScope) params.set('serverScope', scope.serverScope);
    if (scope.providerSpace) params.set('space', scope.providerSpace);
    if (token) params.set('token', token);
    return `${getDoorBase()}/api/providers/search/sessions?${params.toString()}`;
  },
  createProject: (projectData) =>
    authenticatedFetch('/api/projects/create-project', {
      method: 'POST',
      body: JSON.stringify(projectData),
    }),
  migrateLegacyProjectStars: (projectIds) =>
    authenticatedFetch('/api/projects/migrate-legacy-stars', {
      method: 'POST',
      body: JSON.stringify({ projectIds }),
    }),
  toggleProjectStar: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`, {
      method: 'POST',
    }),
  // Переносит папку в другой блок верхней панели ('main' / 'second').
  setProjectServerScope: (projectId, serverScope) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/server-scope`, {
      method: 'POST',
      body: JSON.stringify({ serverScope }),
    }),
  // Переносит один чат; null возвращает его к значению папки.
  setSessionServerScope: (sessionId, serverScope) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/server-scope`, {
      method: 'POST',
      body: JSON.stringify({ serverScope }),
    }),
  // Устанавливает метку чата: 'none', 'flag' или 'done'.
  setSessionMark: (sessionId, mark) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/mark`, {
      method: 'POST',
      body: JSON.stringify({ mark }),
    }),
  // Отмечает чат «Промптов» как использованный кнопкой «В новый чат».
  setSessionPromptLaunched: (sessionId, launched = true) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/prompt-launched`, {
      method: 'POST',
      body: JSON.stringify({ launched }),
    }),
  // Clusters this project's currently ungrouped sessions by topic via one
  // LLM call. Assignments land through the usual session_upserted websocket
  // broadcast, so this response is mainly useful for immediate UI feedback
  // (spinner/toast) rather than something callers need to apply themselves.
  // Группы чатов: список (свежие сверху), создание, группа одного чата.
  chatGroups: () => authenticatedFetch('/api/chat-groups'),
  // Сохранённые промпты для вставки в поле ввода (файл saved-prompts.json
  // рядом с базой инстанса; пополняется правкой файла, без UI).
  savedPrompts: () => authenticatedFetch('/api/saved-prompts'),
  createChatGroup: (name, keywords = []) =>
    authenticatedFetch('/api/chat-groups', {
      method: 'POST',
      body: JSON.stringify({ name, keywords }),
    }),
  sessionChatGroup: (sessionId) =>
    authenticatedFetch(`/api/chat-groups/session/${encodeURIComponent(sessionId)}`),
  setSessionChatGroup: (sessionId, groupId) =>
    authenticatedFetch(`/api/chat-groups/session/${encodeURIComponent(sessionId)}`, {
      method: 'PUT',
      body: JSON.stringify({ groupId }),
    }),
  organizeProjectSessions: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/organize-sessions`, {
      method: 'POST',
    }),
  readFile: (projectId, filePath, { resolveByName, ...options } = {}) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/file?filePath=${encodeURIComponent(filePath)}${resolveByName ? '&resolve=1' : ''}`, options),
  readFileBlob: (projectId, filePath, options = {}) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files/content?path=${encodeURIComponent(filePath)}${options.resolveByName ? '&resolve=1' : ''}`),
  saveFile: (projectId, filePath, content, revision) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/file`, {
      method: 'PUT',
      body: JSON.stringify({ filePath, content, revision }),
    }),
  getFiles: (projectId, options = {}) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files?respectGitignore=true`, options),
  getMentionableFiles: (projectId, options = {}) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files?respectGitignore=true`, options),

  // File operations
  createFile: (projectId, { path, type, name }) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files/create`, {
      method: 'POST',
      body: JSON.stringify({ path, type, name }),
    }),

  renameFile: (projectId, { oldPath, newName }) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files/rename`, {
      method: 'PUT',
      body: JSON.stringify({ oldPath, newName }),
    }),

  deleteFile: (projectId, { path, type }) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files`, {
      method: 'DELETE',
      body: JSON.stringify({ path, type }),
    }),

  uploadFiles: (projectId, formData) =>
    authenticatedFetch(`/api/file-tree/projects/${projectId}/files/upload`, {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set Content-Type for FormData
    }),

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Initialize TaskMaster in a project
    init: (projectId) =>
      authenticatedFetch(`/api/taskmaster/init/${projectId}`, {
        method: 'POST',
      }),

    // Add a new task
    addTask: (projectId, { prompt, title, description, priority, dependencies }) =>
      authenticatedFetch(`/api/taskmaster/add-task/${projectId}`, {
        method: 'POST',
        body: JSON.stringify({ prompt, title, description, priority, dependencies }),
      }),

    // Parse PRD to generate tasks
    parsePRD: (projectId, { fileName, numTasks, append }) =>
      authenticatedFetch(`/api/taskmaster/parse-prd/${projectId}`, {
        method: 'POST',
        body: JSON.stringify({ fileName, numTasks, append }),
      }),

    // Get available PRD templates
    getTemplates: () =>
      authenticatedFetch('/api/taskmaster/prd-templates'),

    // Apply a PRD template
    applyTemplate: (projectId, { templateId, fileName, customizations }) =>
      authenticatedFetch(`/api/taskmaster/apply-template/${projectId}`, {
        method: 'POST',
        body: JSON.stringify({ templateId, fileName, customizations }),
      }),

    // Update a task
    updateTask: (projectId, taskId, updates) =>
      authenticatedFetch(`/api/taskmaster/update-task/${projectId}/${taskId}`, {
        method: 'PUT',
        body: JSON.stringify(updates),
      }),
  },

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath = null) => {
    const params = new URLSearchParams();
    if (dirPath) params.append('path', dirPath);

    return authenticatedFetch(`/api/file-tree/browse-filesystem?${params}`);
  },

  createFolder: (folderPath) =>
    authenticatedFetch('/api/file-tree/create-folder', {
      method: 'POST',
      body: JSON.stringify({ path: folderPath }),
    }),

  // Открытые вкладки чатов — общие для всех устройств пользователя.
  // gate: зависший запрос держал бы sync.fetching навечно — синхронизация
  // вкладок молча умирала на этой загрузке страницы. Ответ лёгкий, режем смело.
  openTabs: {
    get: (since) => authenticatedFetch(`/api/open-tabs${Number.isInteger(since) ? `?since=${since}` : ''}`, {}, { gate: true }),
    // keepalive — запрос доходит, даже если страница закрывается или перезагружается.
    // remove — явно закрытые здесь вкладки; его присутствие включает на сервере
    // объединение вместо затирания: устаревший снимок не роняет чужие вкладки.
    put: (tabs, keepalive = false, merge = false, remove = []) =>
      authenticatedFetch('/api/open-tabs', { method: 'PUT', body: JSON.stringify({ tabs, merge, remove }), keepalive }),
  },

  // User endpoints
  user: {
    usageLimits: () => authenticatedFetch('/api/user/usage-limits'),
    codexAccount: () => authenticatedFetch('/api/user/codex-account'),
    devinAccount: () => authenticatedFetch('/api/user/devin-account'),
    devinAccount: () => authenticatedFetch('/api/user/devin-account'),
    devinSelectSlot: (slot) =>
      authenticatedFetch('/api/user/devin-account/slot', {
        method: 'POST',
        body: JSON.stringify({ slot }),
      }),
    devinLoginStart: () =>
      authenticatedFetch('/api/user/devin-account/login/start', { method: 'POST', body: JSON.stringify({}) }),
    devinLoginCode: (code) =>
      authenticatedFetch('/api/user/devin-account/login/code', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),
    devinLoginCancel: () =>
      authenticatedFetch('/api/user/devin-account/login/cancel', { method: 'POST', body: JSON.stringify({}) }),
    thoughtDigest: (texts) =>
      authenticatedFetch('/api/user/thought-digest', {
        method: 'POST',
        body: JSON.stringify({ texts }),
      }),
    gitConfig: () => authenticatedFetch('/api/user/git-config'),
    updateGitConfig: (gitName, gitEmail) =>
      authenticatedFetch('/api/user/git-config', {
        method: 'POST',
        body: JSON.stringify({ gitName, gitEmail }),
      }),
    onboardingStatus: () => authenticatedFetch('/api/user/onboarding-status', {}, { gate: true }),
    completeOnboarding: () =>
      authenticatedFetch('/api/user/complete-onboarding', {
        method: 'POST',
      }),
  },

  // Generic GET method for any endpoint
  get: (endpoint) => authenticatedFetch(`/api${endpoint}`),

  // Generic POST method for any endpoint
  post: (endpoint, body) => authenticatedFetch(`/api${endpoint}`, {
    method: 'POST',
    ...(body instanceof FormData ? { body } : { body: JSON.stringify(body) }),
  }),

  // Generic PUT method for any endpoint
  put: (endpoint, body) => authenticatedFetch(`/api${endpoint}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  }),

  // Generic DELETE method for any endpoint
  delete: (endpoint, options = {}) => authenticatedFetch(`/api${endpoint}`, {
    method: 'DELETE',
    ...options,
  }),
};
