import { useRef, useState } from 'react';
import { Check, ChevronDown, Circle, CircleDot, ListChecks, MessageCircleQuestion } from 'lucide-react';
import type { PlanStep, RunPoll } from '../../utils/runTools';
import { formatPollReply } from '../../utils/pollReply';

export function RunPlan({ steps }: { steps: PlanStep[] }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  const done = steps.filter((step) => step.state === 'done').length;
  const current = steps.findIndex((step) => step.state === 'current');
  const title = current >= 0 ? steps[current].text : done === steps.length ? 'План выполнен' : 'План задачи';
  return (
    <div className="rounded-lg border border-border bg-card text-xs" data-run-plan>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/40">
        <ListChecks className="h-4 w-4 shrink-0 text-primary" />
        <span className="shrink-0 font-medium tabular-nums">{current >= 0 ? 'Шаг ' + (current + 1) + ' из ' + steps.length : done + ' из ' + steps.length}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{title}</span>
        <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <ol className="space-y-2 border-t border-border px-3 py-2">
        {steps.map(({ text, state }, index) => {
          const Icon = state === 'current' ? CircleDot : state === 'done' ? Check : Circle;
          return <li key={index} className="flex items-start gap-2">
            <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${state === 'done' ? 'text-emerald-500' : state === 'current' ? 'text-primary' : 'text-muted-foreground'}`} />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{text}</span>
            <span className="shrink-0 text-muted-foreground">{{ done: 'Готово', current: 'В работе', waiting: 'Ожидает' }[state]}</span>
          </li>;
        })}
      </ol>}
    </div>
  );
}

export function RunQuestion({ poll, onSubmit, pending }: {
  poll: RunPoll;
  onSubmit: (answer: string, key: string) => void;
  pending: boolean;
}) {
  const [answers, setAnswers] = useState<Record<number, { value: string; custom: boolean }>>({});
  const [open, setOpen] = useState(true);
  const submitting = useRef(false);
  const complete = poll.questions.every((_, i) => answers[i]?.value.trim());
  return (
    <div className="rounded-lg border border-primary/30 bg-card text-[13px] shadow-sm" data-async-poll>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-primary"
        aria-expanded={open} onClick={() => setOpen(!open)}>
        <MessageCircleQuestion className="h-4 w-4" />{poll.questions.length > 1 ? 'Вопросы к вам' : 'Вопрос к вам'}
        <ChevronDown className={`ml-auto h-4 w-4 ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="space-y-3 px-3 pb-3">
        {poll.questions.map(({ title, options }, i) => (
          <fieldset key={i} disabled={pending} className="min-w-0 space-y-1.5">
            <legend className="mb-1 w-full whitespace-pre-wrap font-medium [overflow-wrap:anywhere]">{title}</legend>
            {options.map((option) => (
              <label key={option} className={`flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 ${!answers[i]?.custom && answers[i]?.value === option ? 'border-primary/60 bg-primary/10' : 'border-border hover:bg-muted/60'}`}>
                <input type="radio" className="mt-0.5 shrink-0 accent-blue-500" name={poll.key + '-' + i}
                  checked={!answers[i]?.custom && answers[i]?.value === option} onChange={() => setAnswers({ ...answers, [i]: { value: option, custom: false } })} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{option}</span>
              </label>
            ))}
            <input type="text" aria-label={'Свой ответ — ' + title} placeholder="Свой ответ"
              className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-base sm:text-[13px]"
              value={answers[i]?.custom ? answers[i].value : ''}
              onChange={(event) => setAnswers({ ...answers, [i]: { value: event.target.value, custom: true } })} />
          </fieldset>
        ))}
        <div className="flex justify-end">
          <button type="button" disabled={pending || !complete}
            className="rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50"
            onClick={() => {
              if (pending || !complete || submitting.current) return;
              submitting.current = true;
              const reply = poll.questions.map(({ title }, i) => ({ question: title, answer: answers[i].value.trim() }));
              onSubmit(formatPollReply(reply), poll.key);
              queueMicrotask(() => { submitting.current = false; });
            }}>{pending ? 'Отправляем…' : 'Отправить ответ'}</button>
        </div>
      </div>}
    </div>
  );
}
