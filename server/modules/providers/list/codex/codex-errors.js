/**
 * Классификация ошибок Codex в понятные человеку причины.
 *
 * Структурированные события SDK (`turn.failed`, `error`) несут настоящий
 * текст причины («workspace is out of credits»), а завершение процесса —
 * только техничный «Codex Exec exited with code 1». Этот модуль — единое
 * место перевода сырого текста в код ошибки и человекочитаемое сообщение.
 *
 * Коды стабильны — их пишут журнал chat_runs и UI-плашка.
 */

export const CODEX_ERROR_CODES = {
  WORKSPACE_CREDITS_DEPLETED: 'workspace_credits_depleted',
  RATE_LIMIT_PRIMARY: 'rate_limit_primary',
  RATE_LIMIT_SECONDARY: 'rate_limit_secondary',
  AUTH_EXPIRED: 'auth_expired',
  MODEL_UNAVAILABLE: 'model_unavailable',
  NETWORK: 'network',
  PROVIDER_UNAVAILABLE: 'provider_unavailable',
  AGENT_ERROR: 'agent_error',
  UNKNOWN: 'unknown',
};

const RULES = [
  {
    code: CODEX_ERROR_CODES.WORKSPACE_CREDITS_DEPLETED,
    patterns: [
      /out of credits/i,
      /workspace_member_credits_depleted/i,
      /usage_limit_exceeded/i,
      /credits.*depleted/i,
    ],
    message: 'Исчерпаны ресурсы подписки Codex. Дальнейшая работа будет доступна после сброса лимита или пополнения тарифа.',
  },
  {
    code: CODEX_ERROR_CODES.RATE_LIMIT_PRIMARY,
    patterns: [
      /rate.?limit/i,
      /usage limit/i,
      /too many requests/i,
      /5-?hour/i,
    ],
    message: 'Достигнут лимит использования Codex. Попробуйте позже — время сброса показано в индикаторе подписки.',
  },
  {
    code: CODEX_ERROR_CODES.AUTH_EXPIRED,
    patterns: [
      /\b401\b/,
      /unauthorized/i,
      /authentication/i,
      /token.*expired/i,
      /login.*required/i,
      /not logged in/i,
    ],
    message: 'Срок авторизации Codex истёк. Требуется повторный вход в аккаунт на сервере.',
  },
  {
    code: CODEX_ERROR_CODES.MODEL_UNAVAILABLE,
    patterns: [
      /model.*(not found|unavailable|does not exist)/i,
      /unsupported model/i,
    ],
    message: 'Выбранная модель Codex недоступна. Проверьте настройки модели.',
  },
  {
    code: CODEX_ERROR_CODES.NETWORK,
    patterns: [
      /\b(econnrefused|econnreset|etimedout|enotfound|eai_again|socket hang up)\b/i,
      /network error/i,
      /fetch failed/i,
      /connection (refused|reset|timed out)/i,
    ],
    message: 'Не удалось подключиться к Codex. Ваше сообщение сохранено — попробуйте позже.',
  },
  {
    code: CODEX_ERROR_CODES.PROVIDER_UNAVAILABLE,
    patterns: [
      /\b(502|503|504)\b.*(bad gateway|service unavailable|gateway timeout)/i,
      /service unavailable/i,
      /internal server error/i,
    ],
    message: 'Сервис Codex временно недоступен. Ваше сообщение сохранено — попробуйте позже.',
  },
];

/**
 * Переводит сырую ошибку Codex в классифицированную.
 * @param {string|Error|null|undefined} raw — текст из turn.failed/error/worker
 * @returns {{code:string, message:string, raw:string}}
 */
export function classifyCodexError(raw) {
  const rawText = raw instanceof Error ? raw.message : String(raw ?? '');

  for (const rule of RULES) {
    if (rule.patterns.some((pattern) => pattern.test(rawText))) {
      return { code: rule.code, message: rule.message, raw: rawText };
    }
  }

  // «Codex Exec exited with code N» без содержательной причины — неизвестная.
  const isGenericExit = /exited with code \d+/i.test(rawText) && rawText.length < 400;
  return {
    code: isGenericExit ? CODEX_ERROR_CODES.UNKNOWN : CODEX_ERROR_CODES.AGENT_ERROR,
    message: isGenericExit
      ? 'Выполнение задачи прервано. Часть действий могла быть выполнена — проверьте результат.'
      : 'Выполнение задачи завершилось с ошибкой.',
    raw: rawText,
  };
}
