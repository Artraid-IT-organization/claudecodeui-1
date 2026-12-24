import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { SELECT_PROVIDER_EVENT } from '../../../hooks/useCodexAccount';
import { authenticatedFetch } from '../../../utils/api';
import { DEFAULT_PROVIDER } from '../../../utils/defaultProvider';
import type { PendingPermissionRequest, PermissionMode } from '../types/types';
import type {
  ProjectSession,
  LLMProvider,
  Project,
  CustomProviderModelInput,
  ProviderModelActions,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '../../../types/app';
import { DEFAULT_EFFORT_VALUE } from '../constants/providerEffort';
import { reportProviderProbe } from '../../../hooks/providerProbe';
import { readSelectedProviderRaw, writeSelectedProvider } from '../../../utils/selectedProvider';

/**
 * Разовая миграция залипшего фоллбэка codex (01.12.26): до обновления бинаря
 * каталог состоял из одних 5.6, и хардкод-дефолт 'gpt-5.6-sol' осел в
 * localStorage как якобы осознанный выбор — после появления 6.x он побеждал
 * честный каталожный DEFAULT. Стираем ровно это значение один раз; кто
 * осознанно выберет 5.6 после миграции — тот выбор сохранится.
 */
const CODEX_MODEL_MIGRATION_FLAG = 'codex-model-migrated-v1';
try {
  if (!localStorage.getItem(CODEX_MODEL_MIGRATION_FLAG)) {
    if (localStorage.getItem('codex-model') === 'gpt-5.6-sol') {
      localStorage.removeItem('codex-model');
    }
    localStorage.setItem(CODEX_MODEL_MIGRATION_FLAG, '1');
  }
} catch {
  /* нет localStorage (SSR/тесты) — миграция не нужна */
}

const FALLBACK_DEFAULT_MODEL: Record<LLMProvider, string> = {
  claude: 'default',
  cursor: 'gpt-5.3-codex',
  codex: 'gpt-5.6-sol',
  devin: 'swe-2-high',
  gemini: 'gemini-4-neon-high',
  opencode: 'anthropic/claude-sonnet-4-5',
};

const PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'gemini', 'opencode', 'devin'];

/** Привязанный проект «Промпты» (зеркало серверного PINNED_PROJECT_PROVIDERS). */
const PINNED_PROMPTS_PROJECT_PATH = '/home/claude/prompts';

const readStoredProvider = (): LLMProvider => {
  const storedProvider = readSelectedProviderRaw();
  return PROVIDERS.includes(storedProvider as LLMProvider)
    ? storedProvider as LLMProvider
    : DEFAULT_PROVIDER;
};

/**
 * Fallback permission-mode matrix used only until the backend capability
 * matrix (`GET /api/providers/capabilities`) has loaded. The backend is the
 * source of truth; this mirror exists so the composer renders sensibly on
 * first paint and when the capabilities request fails.
 */
const FALLBACK_PERMISSION_MODES: Record<LLMProvider, PermissionMode[]> = {
  claude: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
  cursor: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  codex: ['default', 'acceptEdits', 'bypassPermissions'],
  devin: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  gemini: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  opencode: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
};

type ProviderCapabilities = {
  provider: LLMProvider;
  permissionModes: string[];
  defaultPermissionMode: string;
  supportsImages: boolean;
  supportsFiles: boolean;
  supportsAbort: boolean;
  supportsSteer?: boolean;
  supportsPermissionRequests: boolean;
  supportsTokenUsage: boolean;
  supportsEffort?: boolean;
};

type ProviderCapabilitiesApiResponse = {
  success?: boolean;
  data?: {
    providers?: ProviderCapabilities[];
  };
};

interface UseChatProviderStateArgs {
  selectedSession: ProjectSession | null;
  selectedProject: Project | null;
}

type ProviderModelsApiResponse = {
  success?: boolean;
  data?: {
    models?: ProviderModelsDefinition;
  };
};

type ProviderModelMutationApiResponse = {
  success?: boolean;
  data?: {
    model?: ProviderModelOption;
    models?: ProviderModelsDefinition;
  };
  error?: {
    message?: string;
  };
};

type SessionSelectionApiResponse = {
  success?: boolean;
  data?: {
    provider?: LLMProvider;
    sessionId?: string | null;
    model?: string | null;
    effort?: string | null;
    /**
     * `session` and `provider` are real answers for this session; `default`
     * means the backend had nothing recorded and returned the catalog default,
     * which the composer replaces with the user's per-provider selection.
     */
    source?: 'session' | 'provider' | 'default';
  };
};

type SessionProviderSelection = {
  provider: LLMProvider;
  sessionId: string;
  model: string | null;
  effort: string | null;
};

const getSessionSelectionKey = (provider: LLMProvider, sessionId: string): string => (
  `${provider}:${sessionId}`
);

export function useChatProviderState({ selectedSession, selectedProject: _selectedProject }: UseChatProviderStateArgs) {
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  const [pendingPermissionRequests, setPendingPermissionRequests] = useState<PendingPermissionRequest[]>([]);
  const [provider, setProvider] = useState<LLMProvider>(readStoredProvider);

  // Выбор «Codex» / «Claude» в меню аккаунтов боковой панели: новый чат
  // сразу пойдёт к выбранному помощнику (открытый чат своего не меняет —
  // его помощник задан сессией, эффект ниже его восстановит).
  const hasOpenSessionRef = useRef(false);
  hasOpenSessionRef.current = Boolean(selectedSession?.id);
  useEffect(() => {
    const onSelect = (event: Event) => {
      const next = (event as CustomEvent).detail;
      if (!hasOpenSessionRef.current && PROVIDERS.includes(next as LLMProvider)) {
        setProvider(next as LLMProvider);
      }
    };
    window.addEventListener(SELECT_PROVIDER_EVENT, onSelect);
    return () => window.removeEventListener(SELECT_PROVIDER_EVENT, onSelect);
  }, []);
  const [cursorModel, setCursorModel] = useState<string>(() => {
    return localStorage.getItem('cursor-model') || FALLBACK_DEFAULT_MODEL.cursor;
  });
  const [claudeModel, setClaudeModel] = useState<string>(() => {
    return localStorage.getItem('claude-model') || FALLBACK_DEFAULT_MODEL.claude;
  });
  const [codexModel, setCodexModel] = useState<string>(() => {
    return localStorage.getItem('codex-model') || FALLBACK_DEFAULT_MODEL.codex;
  });
  const [providerEfforts, setProviderEfforts] = useState<Partial<Record<LLMProvider, string>>>(() => {
    return PROVIDERS.reduce<Partial<Record<LLMProvider, string>>>((acc, targetProvider) => {
      acc[targetProvider] = localStorage.getItem(`${targetProvider}-effort`) || DEFAULT_EFFORT_VALUE;
      return acc;
    }, {});
  });
  const [opencodeModel, setOpenCodeModel] = useState<string>(() => {
    return localStorage.getItem('opencode-model') || FALLBACK_DEFAULT_MODEL.opencode;
  });
  const [devinModel, setDevinModel] = useState<string>(() => {
    return localStorage.getItem('devin-model') || FALLBACK_DEFAULT_MODEL.devin;
  });
  const [geminiModel, setGeminiModel] = useState<string>(() => {
    return localStorage.getItem('gemini-model') || FALLBACK_DEFAULT_MODEL.gemini;
  });

  /**
   * Backend-owned capability matrix keyed by provider. Drives the permission
   * mode picker (and is the extension point for future per-provider UI
   * differences) so the frontend stays free of hardcoded provider branching.
   * Null until `/api/providers/capabilities` resolves; the static fallback
   * map covers that window.
   */
  const [providerCapabilities, setProviderCapabilities] = useState<
    Partial<Record<LLMProvider, ProviderCapabilities>> | null
  >(null);

  const [providerModelCatalog, setProviderModelCatalog] = useState<
    Partial<Record<LLMProvider, ProviderModelsDefinition>>
  >({});
  const [providerModelsLoading, setProviderModelsLoading] = useState(true);

  const providerModelsRequestIdRef = useRef(0);
  // Каталог моделей: провал загрузки (рестарт сайта, обрыв связи в момент
  // открытия страницы) прятал секцию выбора модели до перезагрузки страницы —
  // пока каталог неполон, догружаем его повторами и на возврат во вкладку.
  const providerModelsStaleRef = useRef(true);
  const providerModelsRetryAttemptRef = useRef(0);
  const providerModelsRetryTimerRef = useRef<number | null>(null);
  const sessionSelectionLoadRequestIdRef = useRef(0);
  const sessionModelMutationIdRef = useRef(0);
  const sessionEffortMutationIdRef = useRef(0);

  const setStoredProviderModel = useCallback((targetProvider: LLMProvider, model: string) => {
    if (targetProvider === 'claude') {
      setClaudeModel(model);
      localStorage.setItem('claude-model', model);
      return;
    }

    if (targetProvider === 'cursor') {
      setCursorModel(model);
      localStorage.setItem('cursor-model', model);
      return;
    }

    if (targetProvider === 'codex') {
      setCodexModel(model);
      localStorage.setItem('codex-model', model);
      return;
    }

    if (targetProvider === 'devin') {
      setDevinModel(model);
      localStorage.setItem('devin-model', model);
      return;
    }

    if (targetProvider === 'gemini') {
      setGeminiModel(model);
      localStorage.setItem('gemini-model', model);
      return;
    }

    setOpenCodeModel(model);
    localStorage.setItem('opencode-model', model);
  }, []);

  const setStoredProviderEffort = useCallback((targetProvider: LLMProvider, effort: string) => {
    setProviderEfforts((previous) => (
      previous[targetProvider] === effort
        ? previous
        : { ...previous, [targetProvider]: effort }
    ));
    localStorage.setItem(`${targetProvider}-effort`, effort);
  }, []);

  const loadProviderModels = useCallback(async () => {
    const requestId = providerModelsRequestIdRef.current + 1;
    providerModelsRequestIdRef.current = requestId;
    setProviderModelsLoading(true);

    try {
      const results = await Promise.all(
        PROVIDERS.map(async (p) => {
          const response = await authenticatedFetch(`/api/providers/${p}/models`);
          const body = (await response.json()) as ProviderModelsApiResponse;
          if (!body.success || !body.data?.models) {
            return null;
          }

          return body.data.models;
        }),
      );

      if (providerModelsRequestIdRef.current !== requestId) {
        return;
      }

      const nextCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {};

      PROVIDERS.forEach((p, i) => {
        const entry = results[i];
        if (!entry) {
          return;
        }

        nextCatalog[p] = entry;
      });

      setProviderModelCatalog(nextCatalog);
      providerModelsStaleRef.current = PROVIDERS.some((provider) => !nextCatalog[provider]);
    } catch (error) {
      console.error('Error loading provider models:', error);
      providerModelsStaleRef.current = true;
    } finally {
      if (providerModelsRequestIdRef.current === requestId) {
        setProviderModelsLoading(false);
        if (providerModelsStaleRef.current) {
          providerModelsRetryAttemptRef.current += 1;
          const delay = Math.min(5000 * 2 ** (providerModelsRetryAttemptRef.current - 1), 60_000);
          providerModelsRetryTimerRef.current = window.setTimeout(() => {
            providerModelsRetryTimerRef.current = null;
            void loadProviderModels();
          }, delay);
        } else {
          providerModelsRetryAttemptRef.current = 0;
        }
      }
    }
  }, []);

  useEffect(() => {
    void loadProviderModels();
    const retryWhenStale = () => {
      if (providerModelsStaleRef.current) {
        void loadProviderModels();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        retryWhenStale();
      }
    };
    window.addEventListener('online', retryWhenStale);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', retryWhenStale);
      document.removeEventListener('visibilitychange', onVisible);
      if (providerModelsRetryTimerRef.current !== null) {
        window.clearTimeout(providerModelsRetryTimerRef.current);
        providerModelsRetryTimerRef.current = null;
      }
    };
  }, [loadProviderModels]);

  useEffect(() => {
    let cancelled = false;

    const loadCapabilities = async () => {
      try {
        const response = await authenticatedFetch('/api/providers/capabilities');
        const body = (await response.json()) as ProviderCapabilitiesApiResponse;
        if (cancelled || !body.success || !Array.isArray(body.data?.providers)) {
          return;
        }

        const byProvider: Partial<Record<LLMProvider, ProviderCapabilities>> = {};
        for (const capabilities of body.data.providers) {
          byProvider[capabilities.provider] = capabilities;
        }
        setProviderCapabilities(byProvider);
      } catch (error) {
        console.error('Error loading provider capabilities:', error);
      }
    };

    void loadCapabilities();
    return () => {
      cancelled = true;
    };
  }, []);

  const getPermissionModesForProvider = useCallback((targetProvider: LLMProvider): PermissionMode[] => {
    const capabilityModes = providerCapabilities?.[targetProvider]?.permissionModes;
    if (capabilityModes && capabilityModes.length > 0) {
      return capabilityModes as PermissionMode[];
    }
    return FALLBACK_PERMISSION_MODES[targetProvider] ?? ['default'];
  }, [providerCapabilities]);

  const getDefaultPermissionModeForProvider = useCallback((targetProvider: LLMProvider): PermissionMode => {
    const modes = getPermissionModesForProvider(targetProvider);
    const capabilityDefault = providerCapabilities?.[targetProvider]?.defaultPermissionMode as PermissionMode | undefined;
    if (capabilityDefault && modes.includes(capabilityDefault)) {
      return capabilityDefault;
    }
    return modes[0] ?? 'default';
  }, [getPermissionModesForProvider, providerCapabilities]);

  const pickStoredOrCurrent = (
    storageKey: string,
    current: string,
    def: ProviderModelsDefinition,
  ): string => {
    const stored = localStorage.getItem(storageKey);
    if (stored && def.OPTIONS.some((o) => o.value === stored)) {
      return stored;
    }
    // Без сохранённого выбора честный дефолт — каталожный DEFAULT, а не
    // состояние компонента: оно инициализируется хардкод-фоллбэком, который
    // совпадает с устаревшей моделью каталога и «залипал» на ней (01.12.26 —
    // у codex вместо дефолтной gpt-6.2 показывалась gpt-5.6). Осознанный выбор
    // пользователя всегда уже в localStorage — сеттер пишет его немедленно.
    void current;
    return def.DEFAULT;
  };

  const getEffortOptionsForModel = useCallback((
    targetProvider: LLMProvider,
    model: string,
  ): NonNullable<ProviderModelOption['effort']>['values'] => {
    if (providerCapabilities?.[targetProvider]?.supportsEffort === false) return [];
    const option = providerModelCatalog[targetProvider]?.OPTIONS.find((item) => item.value === model);
    return option?.effort?.values ?? [];
  }, [providerCapabilities, providerModelCatalog]);

  const getAllowedEffortValues = useCallback((
    targetProvider: LLMProvider,
    model: string,
  ): string[] => (
    getEffortOptionsForModel(targetProvider, model).map((value) => value.value)
  ), [getEffortOptionsForModel]);

  const reconcileStoredEffort = useCallback((
    targetProvider: LLMProvider,
    model: string,
    currentEffort: string,
  ): string => {
    const allowedValues = getAllowedEffortValues(targetProvider, model);
    if (allowedValues.length === 0) {
      return DEFAULT_EFFORT_VALUE;
    }

    if (currentEffort === DEFAULT_EFFORT_VALUE || !currentEffort) {
      return DEFAULT_EFFORT_VALUE;
    }

    if (allowedValues.includes(currentEffort)) {
      return currentEffort;
    }

    return DEFAULT_EFFORT_VALUE;
  }, [getAllowedEffortValues]);

  const providerModels = useMemo<Record<LLMProvider, string>>(() => ({
    claude: claudeModel,
    cursor: cursorModel,
    codex: codexModel,
    devin: devinModel,
    gemini: geminiModel,
    opencode: opencodeModel,
  }), [claudeModel, cursorModel, codexModel, devinModel, geminiModel, opencodeModel]);

  useEffect(() => {
    const claude = providerModelCatalog.claude;
    if (claude) {
      const next = pickStoredOrCurrent('claude-model', claudeModel, claude);
      if (next !== claudeModel) {
        setClaudeModel(next);
      }
      if (localStorage.getItem('claude-model') !== next) {
        localStorage.setItem('claude-model', next);
      }
    }
  }, [providerModelCatalog.claude, claudeModel]);

  useEffect(() => {
    const cursor = providerModelCatalog.cursor;
    if (cursor) {
      const next = pickStoredOrCurrent('cursor-model', cursorModel, cursor);
      if (next !== cursorModel) {
        setCursorModel(next);
      }
      if (localStorage.getItem('cursor-model') !== next) {
        localStorage.setItem('cursor-model', next);
      }
    }
  }, [providerModelCatalog.cursor, cursorModel]);

  useEffect(() => {
    const codex = providerModelCatalog.codex;
    if (codex) {
      const next = pickStoredOrCurrent('codex-model', codexModel, codex);
      if (next !== codexModel) {
        setCodexModel(next);
      }
      if (localStorage.getItem('codex-model') !== next) {
        localStorage.setItem('codex-model', next);
      }
    }
  }, [providerModelCatalog.codex, codexModel]);

  useEffect(() => {
    const opencode = providerModelCatalog.opencode;
    if (opencode) {
      const next = pickStoredOrCurrent('opencode-model', opencodeModel, opencode);
      if (next !== opencodeModel) {
        setOpenCodeModel(next);
      }
      if (localStorage.getItem('opencode-model') !== next) {
        localStorage.setItem('opencode-model', next);
      }
    }
  }, [providerModelCatalog.opencode, opencodeModel]);

  useEffect(() => {
    const devin = providerModelCatalog.devin;
    if (devin) {
      const next = pickStoredOrCurrent('devin-model', devinModel, devin);
      if (next !== devinModel) {
        setDevinModel(next);
      }
      if (localStorage.getItem('devin-model') !== next) {
        localStorage.setItem('devin-model', next);
      }
    }
  }, [providerModelCatalog.devin, devinModel]);

  useEffect(() => {
    const gemini = providerModelCatalog.gemini;
    if (gemini) {
      const next = pickStoredOrCurrent('gemini-model', geminiModel, gemini);
      if (next !== geminiModel) {
        setGeminiModel(next);
      }
      if (localStorage.getItem('gemini-model') !== next) {
        localStorage.setItem('gemini-model', next);
      }
    }
  }, [providerModelCatalog.gemini, geminiModel]);

  useEffect(() => {
    const nextEfforts: Partial<Record<LLMProvider, string>> = {};
    let hasUpdates = false;

    for (const targetProvider of PROVIDERS) {
      // Do not erase a saved level while its model catalog is still loading.
      if (!providerModelCatalog[targetProvider]) continue;
      const currentEffort = providerEfforts[targetProvider] ?? DEFAULT_EFFORT_VALUE;
      const nextEffort = reconcileStoredEffort(targetProvider, providerModels[targetProvider], currentEffort);
      if (nextEffort === currentEffort) {
        continue;
      }

      nextEfforts[targetProvider] = nextEffort;
      localStorage.setItem(`${targetProvider}-effort`, nextEffort);
      hasUpdates = true;
    }

    if (hasUpdates) {
      setProviderEfforts((previous) => ({ ...previous, ...nextEfforts }));
    }
  }, [providerEfforts, providerModels, providerModelCatalog, reconcileStoredEffort]);

  useEffect(() => {
    const validModes = getPermissionModesForProvider(provider);
    const sessionSavedMode = selectedSession?.id
      ? (localStorage.getItem(`permissionMode-${selectedSession.id}`) as PermissionMode | null)
      : null;
    // Fall back to the last mode picked for this provider: a brand-new chat
    // only receives its session id after the first send, so without this the
    // mode chosen beforehand would snap back to the default as soon as the
    // session id appears.
    const providerSavedMode = localStorage.getItem(`permissionMode-last-${provider}`) as PermissionMode | null;
    const savedMode = [sessionSavedMode, providerSavedMode].find(
      (mode): mode is PermissionMode => Boolean(mode && validModes.includes(mode)),
    );
    setPermissionMode(savedMode ?? getDefaultPermissionModeForProvider(provider));
  }, [selectedSession?.id, provider, getDefaultPermissionModeForProvider, getPermissionModesForProvider]);

  useEffect(() => {
    if (!selectedSession?.__provider || selectedSession.__provider === provider) {
      return;
    }
    // Чаты закреплённой папки («Промпты») живут в пространстве Devin-списка —
    // открытие такого чата не должно перебрасывать человека на другого
    // помощника, хотя мозги у хода claude (Егор 25.10.26).
    const pinnedPath = (selectedSession as { projectPath?: string }).projectPath
      ?? (_selectedProject as { fullPath?: string; path?: string; projectPath?: string } | null)?.fullPath
      ?? (_selectedProject as { path?: string; projectPath?: string } | null)?.path
      ?? (_selectedProject as { path?: string; projectPath?: string } | null)?.projectPath;
    if (pinnedPath === PINNED_PROMPTS_PROJECT_PATH) {
      return;
    }

    reportProviderProbe('prov-sync-session', { to: selectedSession.__provider, was: provider, session: String(selectedSession.id).slice(0, 8) });
    setProvider(selectedSession.__provider);
    writeSelectedProvider(selectedSession.__provider);
    // Отметка «кто выбран» в меню аккаунтов живёт на том же ключе.
    window.dispatchEvent(new CustomEvent(SELECT_PROVIDER_EVENT, { detail: selectedSession.__provider }));
  }, [provider, selectedSession]);

  // Новый чат берёт помощника, выбранного последним (меню аккаунтов могло
  // сменить его, пока был открыт другой чат).
  useEffect(() => {
    if (selectedSession?.id) {
      return;
    }
    const stored = readStoredProvider();
    setProvider((current) => (current === stored ? current : stored));
  }, [selectedSession?.id]);

  // Permission prompts belong to a session, not to the transient provider
  // selection that is synchronized after navigation.
  useEffect(() => {
    setPendingPermissionRequests((previous) =>
      previous.filter((request) => !request.sessionId || request.sessionId === selectedSession?.id),
    );
  }, [selectedSession?.id]);

  const selectPermissionMode = useCallback((nextMode: PermissionMode) => {
    setPermissionMode(nextMode);

    // Persist per provider as well as per session: a brand-new chat has no
    // session id yet, and the per-provider key keeps the choice sticky when
    // the real id arrives (and for future sessions of this provider).
    localStorage.setItem(`permissionMode-last-${provider}`, nextMode);
    if (selectedSession?.id) {
      localStorage.setItem(`permissionMode-${selectedSession.id}`, nextMode);
    }
  }, [provider, selectedSession?.id]);

  const cyclePermissionMode = useCallback(() => {
    const modes = getPermissionModesForProvider(provider);

    const currentIndex = modes.indexOf(permissionMode);
    const nextIndex = (currentIndex + 1) % modes.length;
    selectPermissionMode(modes[nextIndex]);
  }, [permissionMode, provider, getPermissionModesForProvider, selectPermissionMode]);

  const availablePermissionModes = useMemo(
    () => getPermissionModesForProvider(provider),
    [getPermissionModesForProvider, provider],
  );

  const resolvePermissionModeForProvider = useCallback((
    targetProvider: LLMProvider,
    requestedMode: PermissionMode | string,
  ): PermissionMode => {
    const validModes = getPermissionModesForProvider(targetProvider);
    return validModes.includes(requestedMode as PermissionMode)
      ? requestedMode as PermissionMode
      : getDefaultPermissionModeForProvider(targetProvider);
  }, [getDefaultPermissionModeForProvider, getPermissionModesForProvider]);

  /** Model and reasoning effort recorded for the open session by the backend. */
  const [sessionSelection, setSessionSelection] = useState<SessionProviderSelection | null>(null);
  const selectedSessionId = selectedSession?.id?.trim() || null;
  const selectedSessionProvider = selectedSession?.__provider ?? provider;

  // Вкладка «Промпты» — привязанный проект: чаты живут в списке Devin, а
  // мозг хода выбирается в чате из объединённого меню Claude|Devin
  // (Егор 25.10.26). Путь — из открытой сессии, запасной — из проекта.
  const sessionProjectPath =
    (selectedSession as { projectPath?: string } | null | undefined)?.projectPath
    ?? (_selectedProject as { fullPath?: string; path?: string; projectPath?: string } | null | undefined)?.fullPath
    ?? (_selectedProject as { path?: string; projectPath?: string } | null | undefined)?.path
    ?? (_selectedProject as { path?: string; projectPath?: string } | null | undefined)?.projectPath
    ?? null;
  const isPinnedProject = sessionProjectPath === PINNED_PROMPTS_PROJECT_PATH;

  // Выбранный в меню мозг, который сессия ещё не записала: отправка с ним
  // переключит сессию (сервер принимает только claude|devin у привязанного
  // проекта). null — меню отражает записанного помощника сессии.
  const [pendingBrainProvider, setPendingBrainProvider] = useState<LLMProvider | null>(null);
  useEffect(() => {
    setPendingBrainProvider(null);
  }, [selectedSessionId, selectedSessionProvider]);

  // Мозг папки «Промпты» для ЕЩЁ НЕ созданного чата: последний использованный
  // в папке (как решает серверная политика). Без него новый чат вспыхивал
  // глобальным Devin и мигал на Claude после синхронизации сессии (Егор 27.10.26).
  const pinnedFolderBrain = useMemo(() => {
    if (!isPinnedProject) {
      return null;
    }
    const sessions = (_selectedProject as { sessions?: Array<Record<string, unknown>> } | null | undefined)?.sessions;
    if (!sessions?.length) {
      return null;
    }
    const latest = [...sessions].sort(
      (a, b) => String(b.lastActivity ?? b.updated_at ?? '')
        .localeCompare(String(a.lastActivity ?? a.updated_at ?? '')),
    )[0] as { __provider?: LLMProvider; provider?: LLMProvider; model?: string | null } | undefined;
    const brain = latest?.__provider ?? latest?.provider ?? null;
    return brain ? { provider: brain, model: latest?.model ?? null } : null;
  }, [isPinnedProject, _selectedProject]);

  // Мозг, для которого строятся модель/усилие/список моделей: у привязанной
  // вкладки — записанный сессией (или отложенный выбор, или мозг папки для
  // нового чата), у остальных чатов — выбранный помощник как раньше.
  const brainProvider: LLMProvider = isPinnedProject
    ? (pendingBrainProvider
        ?? (selectedSession ? selectedSessionProvider : null)
        ?? pinnedFolderBrain?.provider
        ?? selectedSessionProvider)
    : provider;
  const selectedSessionKey = selectedSessionId
    ? getSessionSelectionKey(selectedSessionProvider, selectedSessionId)
    : null;
  const selectedSessionKeyRef = useRef<string | null>(selectedSessionKey);
  selectedSessionKeyRef.current = selectedSessionKey;

  const activeSessionSelection = sessionSelection
    && selectedSessionId
    && sessionSelection.sessionId === selectedSessionId
    && sessionSelection.provider === selectedSessionProvider
    ? sessionSelection
    : null;
  const sessionModel = activeSessionSelection?.model ?? null;

  useEffect(() => {
    const requestId = sessionSelectionLoadRequestIdRef.current + 1;
    sessionSelectionLoadRequestIdRef.current = requestId;

    if (!selectedSessionId) {
      setSessionSelection(null);
      return;
    }

    let cancelled = false;
    const targetProvider = selectedSessionProvider;
    const targetSessionKey = getSessionSelectionKey(targetProvider, selectedSessionId);

    const loadSessionSelection = async () => {
      try {
        const response = await authenticatedFetch(
          `/api/providers/${targetProvider}/sessions/${encodeURIComponent(selectedSessionId)}/active-model`,
        );
        const body = (await response.json()) as SessionSelectionApiResponse;
        if (
          cancelled
          || sessionSelectionLoadRequestIdRef.current !== requestId
          || selectedSessionKeyRef.current !== targetSessionKey
        ) {
          return;
        }

        const resolvedModel = body.data?.model?.trim();
        const resolvedEffort = body.data?.effort?.trim() || null;
        setSessionSelection({
          provider: targetProvider,
          sessionId: selectedSessionId,
          model: body.success && resolvedModel && body.data?.source !== 'default' ? resolvedModel : null,
          effort: body.success ? resolvedEffort : null,
        });
      } catch (error) {
        if (
          !cancelled
          && sessionSelectionLoadRequestIdRef.current === requestId
          && selectedSessionKeyRef.current === targetSessionKey
        ) {
          console.error('Error loading the session model and reasoning effort:', error);
          setSessionSelection({
            provider: targetProvider,
            sessionId: selectedSessionId,
            model: null,
            effort: null,
          });
        }
      }
    };

    void loadSessionSelection();
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, selectedSessionProvider]);

  /**
   * Applies a model choice.
   *
   * The pick always becomes the per-provider default so the next new chat
   * inherits it, and — when a session is open — is also recorded against that
   * session so reopening it later restores this model.
   */
  const selectProviderModel = useCallback(async (
    targetProvider: LLMProvider,
    model: string,
    sessionId?: string | null,
  ) => {
    setStoredProviderModel(targetProvider, model);

    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!normalizedSessionId) {
      return { scope: 'default' as const, model };
    }

    // A pending GET represents the state before this click and must not win
    // if it resolves after the mutation.
    sessionSelectionLoadRequestIdRef.current += 1;
    const mutationId = sessionModelMutationIdRef.current + 1;
    sessionModelMutationIdRef.current = mutationId;
    const targetSessionKey = getSessionSelectionKey(targetProvider, normalizedSessionId);

    const response = await authenticatedFetch(
      `/api/providers/${targetProvider}/sessions/${encodeURIComponent(normalizedSessionId)}/active-model`,
      {
        method: 'POST',
        body: JSON.stringify({ model }),
      },
    );

    const body = (await response.json()) as SessionSelectionApiResponse;
    if (!response.ok || !body.success) {
      throw new Error('Unable to change the active model for this session.');
    }

    const storedModel = body.data?.model?.trim() || model;
    if (
      sessionModelMutationIdRef.current === mutationId
      && selectedSessionKeyRef.current === targetSessionKey
    ) {
      setSessionSelection((current) => ({
        provider: targetProvider,
        sessionId: normalizedSessionId,
        model: storedModel,
        effort: current?.provider === targetProvider && current.sessionId === normalizedSessionId
          ? current.effort
          : body.data?.effort?.trim() || null,
      }));
    }
    return { scope: 'session' as const, model: storedModel };
  }, [setStoredProviderModel]);

  /**
   * Applies an effort choice optimistically and persists it for the open
   * session. Mutation counters keep slower earlier requests from overwriting
   * the latest click.
   */
  const selectProviderEffort = useCallback(async (
    targetProvider: LLMProvider,
    effort: string,
    sessionId?: string | null,
  ) => {
    setStoredProviderEffort(targetProvider, effort);

    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!normalizedSessionId) {
      return { scope: 'default' as const, effort };
    }

    sessionSelectionLoadRequestIdRef.current += 1;
    const mutationId = sessionEffortMutationIdRef.current + 1;
    sessionEffortMutationIdRef.current = mutationId;
    const targetSessionKey = getSessionSelectionKey(targetProvider, normalizedSessionId);
    const previousSelection = sessionSelection?.provider === targetProvider
      && sessionSelection.sessionId === normalizedSessionId
      ? sessionSelection
      : null;

    setSessionSelection({
      provider: targetProvider,
      sessionId: normalizedSessionId,
      model: previousSelection?.model ?? null,
      effort,
    });

    try {
      const response = await authenticatedFetch(
        `/api/providers/${targetProvider}/sessions/${encodeURIComponent(normalizedSessionId)}/active-effort`,
        {
          method: 'POST',
          body: JSON.stringify({ effort }),
        },
      );
      const body = (await response.json()) as SessionSelectionApiResponse;
      if (!response.ok || !body.success) {
        throw new Error('Unable to change the reasoning effort for this session.');
      }

      const storedEffort = body.data?.effort?.trim() || effort;
      if (
        sessionEffortMutationIdRef.current === mutationId
        && selectedSessionKeyRef.current === targetSessionKey
      ) {
        setSessionSelection((current) => ({
          provider: targetProvider,
          sessionId: normalizedSessionId,
          model: current?.provider === targetProvider && current.sessionId === normalizedSessionId
            ? current.model
            : previousSelection?.model ?? null,
          effort: storedEffort,
        }));
      }

      return { scope: 'session' as const, effort: storedEffort };
    } catch (error) {
      if (
        sessionEffortMutationIdRef.current === mutationId
        && selectedSessionKeyRef.current === targetSessionKey
      ) {
        setSessionSelection((current) => (
          current?.provider === targetProvider
          && current.sessionId === normalizedSessionId
          && current.effort === effort
            ? previousSelection
            : current
        ));
      }
      throw error;
    }
  }, [sessionSelection, setStoredProviderEffort]);

  // The open session's model wins over the per-provider default, so switching
  // sessions shows (and sends) what each session actually runs with. У
  // привязанной вкладки «Промпты» модель/усилие — мозга сессии, а не общего
  // выбора composer'а: без записанной модели умолчание чата — Opus.
  // Записанная у сессии модель учитывается, только если она есть в каталоге
  // текущего мозга: после смены провайдера в строке могла остаться чужая
  // модель («sonnet» у devin-чата) — чип и отправка показывали бы не то.
  const sessionModelFitsBrain = sessionModel
    && (!providerModelCatalog[brainProvider]
      || providerModelCatalog[brainProvider].OPTIONS.some((option) => option.value === sessionModel));
  // Модель мозга папки для нового чата «Промптов» — та же, что запишет
  // сервер: последняя у чатов папки, если она есть в каталоге этого мозга.
  const folderModelFitsBrain = Boolean(pinnedFolderBrain)
    && pinnedFolderBrain!.provider === brainProvider
    && Boolean(pinnedFolderBrain!.model)
    && (!providerModelCatalog[brainProvider]
      || providerModelCatalog[brainProvider]!.OPTIONS.some((option) => option.value === pinnedFolderBrain!.model));
  const currentProviderModel = pendingBrainProvider
    // Отложенный выбор мозга (вкладка «Промпты»): чип и отправка показывают
    // модель ВЫБРАННОГО помощника — записанная у сессии модель относится к
    // текущему мозгу и показывала бы чужое значение до ближайшего сообщения.
    ? providerModels[pendingBrainProvider]
    : (sessionModelFitsBrain ? sessionModel : null)
      ?? (folderModelFitsBrain ? pinnedFolderBrain!.model! : null)
      ?? (isPinnedProject && brainProvider === 'claude'
        ? 'opus'
        : providerModels[brainProvider]);
  const currentProviderEffortOptions = useMemo(() => {
    return getEffortOptionsForModel(brainProvider, currentProviderModel);
  }, [currentProviderModel, getEffortOptionsForModel, brainProvider]);
  const currentProviderEffort = useMemo(() => {
    return reconcileStoredEffort(
      brainProvider,
      currentProviderModel,
      activeSessionSelection?.effort
        ?? providerEfforts[brainProvider]
        ?? DEFAULT_EFFORT_VALUE,
    );
  }, [activeSessionSelection?.effort, currentProviderModel, brainProvider, providerEfforts, reconcileStoredEffort]);
  const currentProviderModelOptions = useMemo(() => {
    if (!isPinnedProject) {
      return providerModelCatalog[provider]?.OPTIONS ?? [];
    }
    // Объединённое меню привязанной вкладки: обе группы с пометкой мозга —
    // выбор опции другой группы переключает сессию при отправке.
    const tagOptions = (target: LLMProvider): ProviderModelOption[] =>
      (providerModelCatalog[target]?.OPTIONS ?? []).map((option) => ({ ...option, provider: target }));
    return [...tagOptions('claude'), ...tagOptions('devin')];
  }, [isPinnedProject, provider, providerModelCatalog]);

  /**
   * Выбор модели в меню композера. У привязанной вкладки опции помечены
   * мозгом: модель другой группы откладывает переключение сессии — сервер
   * применит его на ближайшей отправке (options.provider).
   */
  const selectComposerModel = useCallback(async (
    model: string,
    sessionId?: string | null,
  ) => {
    const option = currentProviderModelOptions.find((candidate) => candidate.value === model);
    const targetProvider = option?.provider ?? brainProvider;
    await selectProviderModel(targetProvider, model, sessionId);
    if (isPinnedProject) {
      setPendingBrainProvider(targetProvider === selectedSessionProvider ? null : targetProvider);
    }
  }, [
    brainProvider,
    currentProviderModelOptions,
    isPinnedProject,
    selectProviderModel,
    selectedSessionProvider,
  ]);

  const applyProviderCatalog = useCallback((
    targetProvider: LLMProvider,
    models: ProviderModelsDefinition,
  ) => {
    setProviderModelCatalog((previous) => ({
      ...previous,
      [targetProvider]: models,
    }));
  }, []);

  const readModelMutationResponse = useCallback(async (
    response: Response,
  ): Promise<Required<Pick<NonNullable<ProviderModelMutationApiResponse['data']>, 'model' | 'models'>>> => {
    const body = (await response.json()) as ProviderModelMutationApiResponse;
    if (!response.ok || !body.success || !body.data?.model || !body.data.models) {
      throw new Error(body.error?.message || 'Unable to save this model.');
    }

    return {
      model: body.data.model,
      models: body.data.models,
    };
  }, []);

  const createCustomModel = useCallback(async (
    targetProvider: LLMProvider,
    input: CustomProviderModelInput,
  ) => {
    const response = await authenticatedFetch(`/api/providers/${targetProvider}/models`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const result = await readModelMutationResponse(response);
    applyProviderCatalog(targetProvider, result.models);
  }, [applyProviderCatalog, readModelMutationResponse]);

  const updateCustomModel = useCallback(async (
    targetProvider: LLMProvider,
    existing: ProviderModelOption,
    input: CustomProviderModelInput,
  ) => {
    if (!existing.recordId) {
      throw new Error('This model cannot be edited.');
    }

    const response = await authenticatedFetch(
      `/api/providers/${targetProvider}/models/${existing.recordId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    const result = await readModelMutationResponse(response);
    applyProviderCatalog(targetProvider, result.models);

    if (providerModels[targetProvider] === existing.value) {
      setStoredProviderModel(targetProvider, result.model.value);
    }
    if (provider === targetProvider && sessionModel === existing.value) {
      setSessionSelection((current) => current ? {
        ...current,
        model: result.model.value,
      } : current);
    }
  }, [
    applyProviderCatalog,
    provider,
    providerModels,
    readModelMutationResponse,
    sessionModel,
    setStoredProviderModel,
  ]);

  const removeCustomModel = useCallback(async (
    targetProvider: LLMProvider,
    existing: ProviderModelOption,
  ) => {
    if (!existing.recordId) {
      throw new Error('This model cannot be deleted.');
    }

    const response = await authenticatedFetch(
      `/api/providers/${targetProvider}/models/${existing.recordId}`,
      { method: 'DELETE' },
    );
    const result = await readModelMutationResponse(response);
    applyProviderCatalog(targetProvider, result.models);

    if (providerModels[targetProvider] === existing.value) {
      setStoredProviderModel(targetProvider, result.models.DEFAULT);
    }
    if (provider === targetProvider && sessionModel === existing.value) {
      setSessionSelection((current) => current ? {
        ...current,
        model: result.models.DEFAULT,
      } : current);
    }
  }, [
    applyProviderCatalog,
    provider,
    providerModels,
    readModelMutationResponse,
    sessionModel,
    setStoredProviderModel,
  ]);

  const providerModelActions = useMemo<ProviderModelActions>(() => ({
    create: createCustomModel,
    update: updateCustomModel,
    remove: removeCustomModel,
  }), [createCustomModel, removeCustomModel, updateCustomModel]);

  return {
    provider,
    setProvider,
    cursorModel,
    setCursorModel,
    claudeModel,
    setClaudeModel,
    codexModel,
    setCodexModel,
    devinModel,
    setDevinModel,
    geminiModel,
    setGeminiModel,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    opencodeModel,
    setOpenCodeModel,
    permissionMode,
    setPermissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    selectComposerModel,
    resolvePermissionModeForProvider,
    supportsSteer: providerCapabilities?.[provider]?.supportsSteer ?? provider === 'claude',
    isPinnedProject,
    brainProvider,
    pendingBrainProvider,
    setPendingBrainProvider,
  };
}
