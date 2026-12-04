import { createRequire } from 'node:module';
import fsSync from 'node:fs';
import path from 'node:path';

/**
 * Сторож версии Codex SDK: инцидент 04.12.26 начался с того, что в
 * node_modules вручную подменили SDK на 0.172 при объявленном ^0.146 —
 * парсер истории молча перестал видеть промпты пользователей.
 *
 * Проверка читает ДЕКЛАРИРОВАННЫЙ спек из package.json проекта и ФАКТИЧЕСКУЮ
 * установленную версию и сравнивет их semver-совместимостью; при расхождении
 * — громкий WARN в журнал один раз на старт.
 */

const require_ = createRequire(import.meta.url);

function declaredSpec(): string | null {
  try {
    // server/.. → корень проекта
    const pkgPath = path.join(path.dirname(require_.resolve('@openai/codex-sdk/package.json')), '..', '..', '..', 'package.json');
    const pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string> };
    return pkg.dependencies?.['@openai/codex-sdk'] ?? null;
  } catch {
    return null;
  }
}

function specAllows(spec: string, version: string): boolean {
  if (spec === version) return true;
  const caret = spec.match(/^\^(\d+)\.(\d+)\.(\d+)$/);
  if (!caret) return false;
  const [maj, min] = [Number(caret[1]), Number(caret[2])];
  const [vmaj, vmin] = version.split('.').map(Number);
  // ^0.x.y в npm = только точное x.y.z-совпадение минора (0.x — каждый минор ломающий)
  if (maj === 0) return vmaj === 0 && vmin === min;
  return vmaj === maj && vmin >= min;
}

let checked = false;

/** Одноразовая проверка при старте; true — версии согласованы. */
export function checkCodexSdkVersion(log: (msg: string) => void = console.warn): boolean {
  if (checked) return true;
  checked = true;
  let installed: string | null = null;
  try {
    installed = (require_('@openai/codex-sdk/package.json') as { version?: string }).version ?? null;
  } catch {
    log('[codex] @openai/codex-sdk не установлен — codex-провайдер неработоспособен');
    return false;
  }
  const spec = declaredSpec();
  if (spec && installed && !specAllows(spec, installed)) {
    log(`[codex] РАСХОЖДЕНИЕ ВЕРСИЙ SDK: package.json требует "${spec}", установлен ${installed}. История чатов может читаться неправильно — как в инциденте 04.12.26. Проверьте node_modules.`);
    return false;
  }
  return true;
}
