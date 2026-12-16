type Build = { file: string; builtAt: number };

export function readBuild(html: string): Build | null {
  const file = html.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/)?.[1];
  const builtAt = Number(html.match(/<meta name="cc2-built-at" content="(\d+)"/)?.[1]);
  return file && Number.isSafeInteger(builtAt) && builtAt > 0 ? { file, builtAt } : null;
}

export function confirmedUpdate(running: Build, first: Build, second: Build | null): boolean {
  return first.builtAt > running.builtAt && first.file !== running.file
    && second?.file === first.file && second.builtAt === first.builtAt;
}

async function fetchBuild(signal: AbortSignal) {
  const response = await fetch('/', { cache: 'no-store', signal });
  return response.ok ? readBuild(await response.text()) : null;
}

// Одна проверка на вкладку. Ни уход в фон, ни сообщение воркера не дают
// согласия на перезагрузку. Повторно сверяем версию при возврате и после сна.
export function watchAppUpdates(onChange: (file: string | null) => void) {
  const script = document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]');
  const file = script?.getAttribute('src')?.split('/').pop();
  const builtAt = Number(document.querySelector<HTMLMetaElement>('meta[name="cc2-built-at"]')?.content);
  if (!file || !builtAt) return;
  const running = { file, builtAt };
  let active: AbortController | undefined;
  let timer: number | undefined;
  const check = async () => {
    if (active || document.visibilityState !== 'visible') return;
    const controller = new AbortController();
    active = controller;
    const timeout = window.setTimeout(() => controller.abort(), 25_000);
    try {
      const first = await fetchBuild(controller.signal);
      if (!first || controller.signal.aborted) return;
      if (first.file === file || first.builtAt <= builtAt) {
        onChange(null);
        return;
      }
      await new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 4000); });
      const second = await fetchBuild(controller.signal);
      if (!controller.signal.aborted) onChange(confirmedUpdate(running, first, second) ? first.file : null);
    } catch {
      // Дождёмся следующей проверки при восстановлении связи.
    } finally {
      window.clearTimeout(timeout);
      active = undefined;
    }
  };
  const message = (event: MessageEvent) => {
    if (event.data?.type === 'sw:updated' || event.data?.type === 'sw:stale-page') void check();
  };
  navigator.serviceWorker?.addEventListener('message', message);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('online', check);
  void check();
  return () => {
    active?.abort();
    window.clearTimeout(timer);
    navigator.serviceWorker?.removeEventListener('message', message);
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('online', check);
  };
}

export function applyUpdate() {
  const draft = Array.from(document.querySelectorAll('textarea')).some(area => area.value.trim());
  if (draft && !window.confirm('Есть неотправленный текст. При обновлении он может пропасть. Обновить страницу?')) return;
  try {
    sessionStorage.setItem('cc2-update-requested', String(Date.now()));
  } catch { /* Частный режим без хранилища. */ }
  window.location.reload();
}
