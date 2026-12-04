/**
 * Держит открытую страницу на актуальной сборке — сам, без кнопок и плашек.
 *
 * Модель владельца (30.11.26): правка → деплой → люди работают в новой версии.
 * Никаких «Обновить сейчас» на экране пользователя нет и быть не должно:
 * — вкладка скрыта (в фоне, свёрнута) или только что открыта → перезагрузка
 *   сразу: на этапе загрузки терять нечего, скрытую человек не видит;
 * — вкладка на виду → перезагрузка после трёх минут бездействия (нет клавиш,
 *   кликов, прокрутки), и только если ни в одном поле ввода нет недописанного
 *   текста — черновик пережить перезагрузку не может, поэтому ждём дальше;
 * — цикл невозможен: сборка, ради которой перезагрузка уже заявлена, повторную
 *   не вызывает, а новая сборка снимает запрет сама.
 *
 * Проверка идёт по имени файла сборки: оно содержит отпечаток содержимого,
 * то есть меняется ровно тогда, когда меняется код. До этой модели механизм
 * был вырожден в ручной режим: перезагрузка не происходила никогда, а плашка
 * в сайдбаре ждала нажатия — люди неделями работали на старом коде.
 */
const RELOAD_GUARD_KEY = 'app-update-reload-target';

/** Бездействие, после которого видимую страницу можно перезагрузить самой. */
const IDLE_RELOAD_AFTER_MS = 3 * 60_000;
/** Как часто проверяем, не настало ли бездействие. */
const IDLE_CHECK_INTERVAL_MS = 20_000;

function currentBundleName(): string | null {
  const script = document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]');
  return script ? (script.getAttribute('src') ?? '').split('/').pop() ?? null : null;
}

type ReloadGuardStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function claimReloadTarget(storage: ReloadGuardStorage, key: string, target: string): boolean {
  try {
    if (storage.getItem(key) === target) {
      return false;
    }
    storage.setItem(key, target);
    return storage.getItem(key) === target;
  } catch {
    return false;
  }
}

/** Момент последней перезагрузки — ограничитель частоты (sessionStorage). */
const RELOAD_RATE_KEY = 'app-update-last-reload';

/** Не чаще одной автоперезагрузки в 10 минут на вкладку, каким бы ни был повод. */
const RELOAD_RATE_LIMIT_MS = 10 * 60_000;

/**
 * Перезагрузка ради конкретной сборки. Тройная защита от цикла (30.11.26,
 * эпизод владельца «перезагружается — нет ответа — перезагружается»):
 * — один раз на сборку: заявка на эту сборку уже стоит — пропуск;
 * — не чаще раза в 10 минут: если слои кэша чередуют версии index.html
 *   (RU-прокси отдал старую, сервер — новую, и по кругу), защита по имени
 *   сборки бессильна — каждая чередующаяся версия «новая»; частотный
 *   ограничитель рвёт такой цикл всегда;
 * — само несовпадение перед этим подтверждается двумя независимыми запросами
 *   (см. ensureLatestBuild): мигание кэша в один ответ не запускает ничего.
 * Возвращает true, если перезагрузка пошла.
 */
function reloadForBundle(latest: string): boolean {
  try {
    const lastReload = Number(sessionStorage.getItem(RELOAD_RATE_KEY) ?? '0');
    if (Date.now() - lastReload < RELOAD_RATE_LIMIT_MS) {
      return false;
    }
  } catch {
    return false;
  }
  if (!claimReloadTarget(sessionStorage, RELOAD_GUARD_KEY, latest)) {
    return false;
  }
  try {
    sessionStorage.setItem(RELOAD_RATE_KEY, String(Date.now()));
  } catch {
    // Заявка на сборку уже стоит — повторного захода всё равно не будет.
  }
  window.location.reload();
  return true;
}

/**
 * Независимое подтверждение несовпадения: второй запрос с паузой. Кэш,
 * мигающий между версиями, двух одинаковых ответов подряд обычно не даёт —
 * а перезагрузка по одиночному миганию и есть цикл.
 */
async function fetchServerBundleName(): Promise<string | null> {
  const response = await fetch('/', { cache: 'no-store' });
  if (!response.ok) {
    return null;
  }
  const html = await response.text();
  const match = html.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  return match ? match[1] : null;
}

let lastActivityAt = Date.now();
let idleWatchStarted = false;
let idleTimer: number | null = null;

function noteActivity(): void {
  lastActivityAt = Date.now();
}

function startIdleWatch(): void {
  if (idleWatchStarted) {
    return;
  }
  idleWatchStarted = true;
  for (const type of ['keydown', 'pointerdown', 'touchstart', 'wheel', 'mousemove'] as const) {
    window.addEventListener(type, noteActivity, { passive: true });
  }
}

/** Недописанный текст в любом многострочном поле — перезагрузку откладываем. */
function hasUnsentDraft(): boolean {
  for (const area of Array.from(document.querySelectorAll('textarea'))) {
    if (area.value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Видимая страница с новой сборкой на сервере: ждём, пока человек отойдёт
 * (нет ввода дольше IDLE_RELOAD_AFTER_MS) и в полях не останется черновика,
 * затем перезагружаем сами. Если человек так и не отошёл — уход вкладки в фон
 * довезёт обновление по скрытому пути, а вечно активная работа важнее свежести.
 */
function scheduleIdleReload(latest: string): void {
  startIdleWatch();
  if (idleTimer !== null) {
    return;
  }
  idleTimer = window.setInterval(() => {
    if (document.visibilityState === 'hidden') {
      return;
    }
    if (Date.now() - lastActivityAt < IDLE_RELOAD_AFTER_MS) {
      return;
    }
    if (hasUnsentDraft()) {
      return;
    }
    if (idleTimer !== null) {
      window.clearInterval(idleTimer);
      idleTimer = null;
    }
    reloadForBundle(latest);
  }, IDLE_CHECK_INTERVAL_MS);
}

export async function ensureLatestBuild(deferWhenVisible = false): Promise<void> {
  const running = currentBundleName();
  if (!running) {
    return;
  }

  try {
    const first = await fetchServerBundleName();
    if (!first || first === running) {
      return;
    }
    // Пауза и второй независимый запрос: несовпадение должно быть устойчивым,
    // а не миганием кэша. Второй ответ может назвать другую новую сборку
    // (выкатка прямо сейчас) — берём её, она свежее по определению.
    await new Promise((resolve) => window.setTimeout(resolve, 4_000));
    const second = await fetchServerBundleName();
    if (!second || second === running) {
      return;
    }
    const target = second;
    if (document.visibilityState === 'hidden' || !deferWhenVisible) {
      reloadForBundle(target);
    } else {
      scheduleIdleReload(target);
    }
  } catch {
    // Нет сети — просто работаем на том, что есть.
  }
}

export function watchServiceWorkerUpdates(): void {
  if (!('serviceWorker' in navigator)) {
    return;
  }
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    if (event.data?.type !== 'sw:updated' && event.data?.type !== 'sw:stale-page') {
      return;
    }
    // Воркер увидел свежие файлы — сверяемся с сервером и идём по общей
    // модели: скрытая страница перезагрузится сразу, видимая — в бездействии.
    void ensureLatestBuild(true);
  });
}
