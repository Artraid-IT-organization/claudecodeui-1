import { GitBranch, PencilLine } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type Props = {
  edit: boolean;
  original: string;
  busy: boolean;
  sourceRunning: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (text: string | null) => void;
};

export default function CodexHistoryDialog({ edit, original, busy, sourceRunning, error, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState(original);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const actionDisabled = busy || (edit && (!text.trim() || text.trim() === original.trim() || sourceRunning));

  return createPortal(
    <dialog ref={dialog} aria-labelledby="codex-history-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-border bg-background p-0 text-foreground shadow-2xl backdrop:bg-black/45">
      <form className="space-y-4 p-5 sm:p-6" onSubmit={(event) => {
        event.preventDefault();
        if (!actionDisabled) onConfirm(edit ? text.trim() : null);
      }}>
        <header className="flex items-center gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-violet-500/10 text-violet-700 dark:text-violet-300">
            {edit ? <PencilLine size={19} /> : <GitBranch size={19} />}
          </span>
          <h2 id="codex-history-title" className="text-base font-semibold">
            {edit ? 'Редактировать сообщение' : 'Вернуться к этому сообщению?'}
          </h2>
        </header>
        {edit ? (
          <label className="block text-xs font-medium">
            Сообщение Codex
            <textarea autoFocus value={text} onChange={(event) => setText(event.target.value)} rows={5} maxLength={250000}
              className="mt-1.5 block max-h-[40vh] min-h-24 w-full resize-y rounded-lg border border-border bg-muted/35 p-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              disabled={busy} />
          </label>
        ) : (
          <blockquote className="line-clamp-3 whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
            {original.trim() || 'Сообщение с вложениями'}
          </blockquote>
        )}
        <div className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
          <p>{edit
            ? 'Codex получит правку в отдельной ветке с контекстом до этого сообщения. Исходный чат сохранится.'
            : 'Откроется отдельная ветка с контекстом до этого сообщения. Исходный чат сохранится, текст появится в черновике.'}</p>
          <p>Ранее выполненные изменения файлов и внешние действия сохранятся.</p>
          {sourceRunning && <p className="text-amber-700 dark:text-amber-300">{edit
            ? 'Дождитесь завершения текущего хода или остановите его перед отправкой правки.'
            : 'Текущий ход продолжится в исходном чате.'}</p>}
        </div>
        {error && <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}
        <footer className="flex flex-wrap justify-end gap-2">
          <button type="button" disabled={busy} onClick={onCancel} className="rounded-lg border border-border px-4 py-2 text-sm font-medium hover:bg-accent disabled:opacity-50">Отмена</button>
          <button type="submit" disabled={actionDisabled} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
            {busy ? 'Создаём ветку…' : edit ? 'Отправить в ветке' : 'Создать ветку'}
          </button>
        </footer>
      </form>
    </dialog>, document.body);
}
