import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { verifyAgentRoom, wrapInAgentRoom } from '@/shared/agent-rooms.js';
import { buildDevinChildEnv, resolveDevinCliCommand } from '@/shared/utils.js';

import {
  classifyDevinFailure,
  devinConnectionsService,
  isFailoverableFailure,
} from '@/modules/providers/services/devin-connections.service.js';
import { getDevinDatabasePath } from '@/shared/utils.js';

import { hideDevinSessionsInDirectory } from './devin-chain.js';

/**
 * Отдельная служебная папка разовых вызовов `devin -p`: беседы в ней —
 * только выжимки и названия, не работа человека. Одна папка на все
 * подобные вызовы: handoff-дайджесты и генератор имён чатов.
 */
export const DEVIN_MODEL_CWD = path.join(os.homedir(), '.cloudcli', 'handoff-devin-cwd');

/** Потребитель: `handoff.service.ts` — выжимка при переносе чата Devin. */
const MODEL_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Тот же один ответ, но от Devin — для артефактов чатов Devin (Егор
 * 03.10.26: «только его токены» — выжимку и название чата Devin пишет
 * сам Devin, не Claude). Живёт в модуле провайдера: им пользуются и
 * handoff (выжимка переноса), и синхронизатор (имя чата); импорт из
 * handoff сюда дал бы цикл модулей.
 *
 * `devin -p` всегда создаёт беседу в рабочей папке; она идёт в свою папку
 * DEVIN_MODEL_CWD и после вызова помечается скрытой — в список чатов не
 * попадает. Ответ — текст stdout; при ошибке — stderr и код выхода.
 *
 * Подписки перебираются как у обычного хода: кончилась квота/креда у
 * первой — вызов уходит на следующую годную (02.12.26 — выжимка переноса
 * падала с «weekly usage quota exhausted», хотя чаты в это время жили
 * за счёт переключения). Исход каждой попытки пишется в реестр каналов —
 * севшая подписка уходит на паузу и для ходов тоже.
 */
export async function askDevinOnce(prompt: string, timeoutMs = MODEL_TIMEOUT_MS): Promise<string> {
  const attempted: number[] = [];
  let lastError: Error | null = null;
  for (;;) {
    let connection;
    try {
      connection = devinConnectionsService.pickConnection(attempted);
    } catch (error) {
      throw lastError ?? error;
    }
    attempted.push(connection.id);
    try {
      const text = await runDevinOnce(prompt, timeoutMs, connection.xdg_data_home ?? null);
      devinConnectionsService.recordOutcome(connection.id, 'ok');
      return text;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      lastError = failure;
      devinConnectionsService.recordOutcome(connection.id, 'failed', failure.message);
      const cls = classifyDevinFailure(failure.message + '\n' + String((failure as Error & { detail?: string }).detail ?? ''));
      if (!isFailoverableFailure(cls)) {
        throw failure;
      }
      console.log(`[Devin] разовый вызов: подписка #${connection.id} (${connection.name}) не ответила (${cls}) — перехожу на другую`);
    }
  }
}

/** Один заход `devin -p` на конкретной подписке (её XDG_DATA_HOME). */
async function runDevinOnce(prompt: string, timeoutMs: number, xdgDataHome: string | null): Promise<string> {
  await mkdir(DEVIN_MODEL_CWD, { recursive: true }).catch(() => undefined);
  // Промпт едет файлом, не аргументом: один argv на Linux упирается в
  // MAX_ARG_STRLEN (128 КиБ), и выжимка длинного чата умирала на `spawn E2BIG`.
  const promptFile = path.join(DEVIN_MODEL_CWD, `.prompt-${process.pid}-${randomUUID().slice(0, 8)}.txt`);
  await writeFile(promptFile, prompt, 'utf8');
  const result = await new Promise<{ text: string; error: string | null; detail?: string }>((resolve) => {
    // Своя комната (agent-rooms): `devin -p` — полноценный ход на сотни МБ и
    // минуты работы; без обёртки рождался в группе сайта и ел её потолок
    // (стреи 14–15.11.26). `devin -p` внутри поднимает `devin acp` — внук
    // наследует ту же комнату.
    const room = wrapInAgentRoom(resolveDevinCliCommand(), [
      '--respect-workspace-trust', 'false',
      '-p', '--prompt-file', promptFile,
    ], buildDevinChildEnv(xdgDataHome), `digest${process.pid % 100000}`);
    const child = spawn(room.command, room.args, {
      cwd: DEVIN_MODEL_CWD,
      env: room.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    verifyAgentRoom(child.pid, room.room);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({ text: '', error: 'Devin не ответил вовремя' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ text: '', error: error.message });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({
        text: stdout,
        // Текст отказа (квота, креда) лежит в хвосте обоих потоков: классификатор
        // failover ищет его слова, одной последней строки stderr мало.
        error: code === 0 ? null : (stderr.trim().split('\n').pop() || `Devin завершился с кодом ${String(code)}`),
        detail: (stderr + '\n' + stdout.slice(-1000)).slice(-1500),
      });
    });
  });
  await rm(promptFile, { force: true }).catch(() => undefined);
  // Беседа вызова пишется в базу подписки захода — прячем в ней же,
  // чтобы не всплыла чатом (при failover заходы ложатся в разные базы).
  hideDevinSessionsInDirectory(DEVIN_MODEL_CWD, xdgDataHome);
  if (result.error || !result.text.trim()) {
    const failure = new Error(result.error || 'Devin не ответил') as Error & { detail?: string };
    failure.detail = result.detail;
    throw failure;
  }
  return result.text.trim();
}
