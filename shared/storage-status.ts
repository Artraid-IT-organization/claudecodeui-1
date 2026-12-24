export const MiB = 1024 ** 2;
export const LOW_SPACE = 5 * 1024 * MiB;
export const CRITICAL_SPACE = 1024 * MiB;

export function diskWarning(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0 || bytes >= LOW_SPACE) return null;
  const critical = bytes < CRITICAL_SPACE;
  const amount = bytes < MiB ? 'меньше 1 МБ' : critical
    ? Math.floor(bytes / MiB) + ' МБ'
    : (bytes / (1024 * MiB)).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' ГБ';
  return {
    critical,
    text: 'На сервере осталось ' + amount + '. ' + (critical
      ? 'Запись может прерваться. Сохраните черновик и дождитесь освобождения места.'
      : 'Для больших задач может не хватить места. Сообщите администратору.'),
  };
}

export const diskFull = 'На сервере закончилось место. Не удалось сохранить данные целиком.';
export const journalBroken = 'Запись в журнале Codex оборвалась. Завершение задачи не подтверждено.';

export function storageFailure(message: string | null, codex: boolean): string | null {
  if (!message) return null;
  if (/\b(?:ENOSPC|SQLITE_FULL|no space left on device|database or disk is full)\b/i.test(message)) return diskFull;
  if (message.startsWith(diskFull) || message.startsWith(journalBroken)) return message;
  // Older runs kept a V8 exception without the stack. Don't infer disk exhaustion from JSON alone.
  if (codex && /^(?:SyntaxError: )?(?:Expected .+ in JSON at position \d+|Unexpected end of JSON input|Unterminated string in JSON at position \d+)/.test(message)) {
    return 'Codex не смог прочитать данные запроса. Часть действий могла выполниться.';
  }
  return null;
}
