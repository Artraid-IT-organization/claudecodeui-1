import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderPlus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import ErrorBanner from './components/ErrorBanner';
import { createProjectRequest } from './data/workspaceApi';

type ProjectCreationWizardProps = {
  onClose: () => void;
  onProjectCreated?: (project?: Record<string, unknown>) => void;
};

/*
 * Проект создаётся именем и только именем — владелец 30.11.26: «при создании
 * проекта во всех ИИ просто создаётся проект, какие нафиг пути». Раньше здесь
 * был двухшаговый визард с «Путём к рабочему пространству», «URL GitHub» и
 * токенами — кухня разработческого инструмента, выставленная пользователю.
 * Каталог теперь выводит сервер из имени, он остаётся внутренней деталью.
 */
export default function ProjectCreationWizard({
  onClose,
  onProjectCreated,
}: ProjectCreationWizardProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isCreating) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [isCreating, onClose]);

  const handleCreate = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed || isCreating) {
      return;
    }
    setIsCreating(true);
    setError(null);
    try {
      const project = await createProjectRequest({ path: '', customName: trimmed });
      onProjectCreated?.(project as Record<string, unknown> | undefined);
      onClose();
    } catch (createError) {
      const errorMessage =
        createError instanceof Error
          ? createError.message
          : t('projectWizard.errors.failedToCreate');
      setError(errorMessage);
    } finally {
      setIsCreating(false);
    }
  }, [isCreating, name, onClose, onProjectCreated, t]);

  return (
    <div className="keyboard-aware-fixed fixed bottom-0 left-0 right-0 top-0 z-[60] flex items-center justify-center bg-black/50 p-0 backdrop-blur-sm sm:p-4">
      <div className="h-full w-full overflow-y-auto rounded-none border-0 border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-800 sm:h-auto sm:max-w-md sm:rounded-lg sm:border">
        <div className="flex items-center justify-between border-b border-gray-200 p-6 dark:border-gray-700">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-100 dark:bg-blue-900/50">
              <FolderPlus className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            </div>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
              {t('projectWizard.titleSimple', { defaultValue: 'Новый проект' })}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
            disabled={isCreating}
            aria-label={t('common.close', { defaultValue: 'Закрыть' })}
            title={t('common.close', { defaultValue: 'Закрыть' })}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreate();
          }}
          className="space-y-4 p-6"
        >
          {error && <ErrorBanner message={error} />}

          <div>
            <label
              htmlFor="project-name-input"
              className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300"
            >
              {t('projectWizard.nameLabel', { defaultValue: 'Название проекта' })}
            </label>
            <input
              id="project-name-input"
              ref={inputRef}
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={isCreating}
              placeholder={t('projectWizard.namePlaceholder', { defaultValue: 'Например: Продажи декабрь' })}
              className="w-full rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-gray-900 placeholder-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:placeholder-gray-500"
              maxLength={80}
            />
          </div>

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isCreating}
              className="rounded-lg px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700"
            >
              {t('common.cancel', { defaultValue: 'Отмена' })}
            </button>
            <button
              type="submit"
              disabled={!name.trim() || isCreating}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isCreating
                ? t('projectWizard.creating', { defaultValue: 'Создаю…' })
                : t('projectWizard.create', { defaultValue: 'Создать' })}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
