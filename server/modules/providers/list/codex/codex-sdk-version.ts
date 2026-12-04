import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Сторож версии Codex SDK: инцидент 04.12.26 начался с того, что в
 * node_modules вручную подменили SDK на 0.172 при объявленном ^0.146 —
 * парсер истории молча перестал видеть промпты пользователей.
 *
 * Проверка читает ДЕКЛАРИРОВАННЫЙ спек из package.json проекта и ФАКТИЧЕСКУЮ
 * установленную версию и сравнивает их; при расхождении — WARN один раз.
 * Пакет читаем с диска напрямую: `exports` у codex-sdk отдаёт только
 * import-точку — require/resolve из CJS-сборки к нему не прорваться.
 */

function findUp(startDir: string, relative: string): string | null {
  let dir = startDir;
  for (;;) {
    const candidate = path.join(dir, relative);
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

const SDK_PACKAGE = path.join('node_modules', '@openai', 'codex-sdk', 'package.json');

function moduleDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function installedVersion(): string | null {
  const found = findUp(moduleDir(), SDK_PACKAGE) ?? findUp(process.cwd(), SDK_PACKAGE);
  if (!found) {
    return null;
  }
  try {
    return (JSON.parse(fsSync.readFileSync(found, 'utf8')) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

function declaredSpec(): string | null {
  const found = findUp(moduleDir(), 'package.json') ?? findUp(process.cwd(), 'package.json');
  if (!found) {
    return null;
  }
  try {
    const pkg = JSON.parse(fsSync.readFileSync(found, 'utf8')) as { dependencies?: Record<string, string> };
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
  // ^0.x.y в npm = только точное совпадение минора (0.x — каждый минор ломающий)
  if (maj === 0) return vmaj === 0 && vmin === min;
  return vmaj === maj && vmin >= min;
}

let checked = false;

/** Одноразовая проверка при старте; true — версии согласованы. */
export function checkCodexSdkVersion(log: (msg: string) => void = console.warn): boolean {
  if (checked) return true;
  checked = true;
  const installed = installedVersion();
  if (!installed) {
    log('[codex] @openai/codex-sdk не найден на диске — codex-провайдер неработоспособен');
    return false;
  }
  const spec = declaredSpec();
  if (spec && !specAllows(spec, installed)) {
    log(`[codex] РАСХОЖДЕНИЕ ВЕРСИЙ SDK: package.json требует "${spec}", установлен ${installed}. История чатов может читаться неправильно — как в инциденте 04.12.26. Проверьте node_modules.`);
    return false;
  }
  return true;
}
