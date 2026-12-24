import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { journalError } from '@/shared/storage-status.js';
import { promisify } from 'node:util';
import { appendFile, mkdir, mkdtemp, open, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Codex,
  type ApprovalMode,
  type Input,
  type ModelReasoningEffort,
  type SandboxMode,
  type ThreadEvent,
} from '@openai/codex-sdk';

import {
  forgetSurvivableProcess,
  registerSurvivableProcess,
} from '@/modules/providers/list/claude/survivor-runs.js';
import { verifyAgentRoom, wrapInAgentRoom } from '@/shared/agent-rooms.js';
import { runCodexAppServerTurn } from './codex-app-server-turn.js';

export type CodexWorkerJob = {
  appSessionId: string;
  appRunId?: string;
  clientMessageId?: string;
  allowEscalatingApprovals?: boolean;
  planMode?: boolean;
  interactive?: boolean;
  serviceTier?: 'priority';
  controlPath?: string;
  providerSessionId: string | null;
  sessionSummary?: string;
  workingDirectory: string;
  model?: string;
  effort?: ModelReasoningEffort;
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalMode;
  turnInput: Input;
  eventPath: string;
};

export type CodexWorkerHandle = {
  pid: number;
  eventPath: string;
  startedAt: number;
  controlPath?: string;
};

export type CodexWorkerControlEvent = {
  type: 'worker.completed' | 'worker.error';
  exitCode?: number;
  aborted?: boolean;
  message?: string;
};

const WORKER_MARKER = '--cloudcli-codex-worker';
const POLL_MS = 100;
const CODEX_NOTIFY_MARKER = 'CLOUDCLI_CODEX_NOTIFY';
const CODEX_NOTIFY_SESSION_ID = 'CLOUDCLI_CODEX_NOTIFY_SESSION_ID';
const CODEX_NOTIFY_DATABASE_PATH = 'CLOUDCLI_CODEX_NOTIFY_DATABASE_PATH';
const CODEX_NOTIFY_CLAIM_PATH = 'CLOUDCLI_CODEX_NOTIFY_CLAIM_PATH';
const CODEX_WORKER_NOTIFY_MARKER = 'cloudcli-worker';
const CODEX_RUN_COMPLETE_NOTIFY_MARKER = 'cloudcli-run-complete';
const execFileAsync = promisify(execFile);

// Тот же каталог, что у survivor-runs.js: рядом с базой сайта.
function liveRunsDir(): string {
  if (process.env.CLOUDCLI_LIVE_RUNS_DIR) return process.env.CLOUDCLI_LIVE_RUNS_DIR;
  const db = process.env.DATABASE_PATH?.trim();
  const root = db ? path.dirname(path.resolve(db)) : path.join(os.homedir(), '.cloudcli-shared');
  return path.join(root, 'live-runs');
}

function safeSessionPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'session';
}

/**
 * Marks only Codex turns launched by this UI. The global Codex notify hook
 * fails closed unless these values point back to a real Codex session in this
 * exact UI database, so unrelated terminal/account activity cannot notify the
 * owner.
 */
export function buildCodexCliEnvironment(
  appSessionId: string,
  source: NodeJS.ProcessEnv = process.env,
  notificationClaimPath?: string,
): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );

  delete environment[CODEX_NOTIFY_MARKER];
  delete environment[CODEX_NOTIFY_SESSION_ID];
  delete environment[CODEX_NOTIFY_DATABASE_PATH];
  delete environment[CODEX_NOTIFY_CLAIM_PATH];

  if (typeof appSessionId !== 'string' || appSessionId.trim().length === 0) {
    return environment;
  }

  const homeDirectory = environment.HOME || os.homedir();
  // The stock Codex `agent-turn-complete` callback may fire several times
  // inside one SDK run. It sees this worker marker and fails closed; only the
  // explicit completion call below receives the run-complete marker.
  environment[CODEX_NOTIFY_MARKER] = CODEX_WORKER_NOTIFY_MARKER;
  environment[CODEX_NOTIFY_SESSION_ID] = appSessionId.trim();
  environment[CODEX_NOTIFY_DATABASE_PATH] = environment.DATABASE_PATH
    || path.join(homeDirectory, '.cloudcli', 'auth.db');
  if (notificationClaimPath) {
    environment[CODEX_NOTIFY_CLAIM_PATH] = notificationClaimPath;
  }
  return environment;
}

type CodexCompletionNotification = {
  appSessionId: string;
  providerSessionId: string | null;
  sessionSummary?: string;
  finalAnswer: string;
  error?: string;
  notificationClaimPath: string;
};

async function notifyCodexRunComplete(notification: CodexCompletionNotification): Promise<void> {
  const scriptPath = path.join(os.homedir(), 'scripts', 'codex-notify.sh');
  if (!fs.existsSync(scriptPath)) {
    return;
  }

  const baseEnvironment = buildCodexCliEnvironment(
    notification.appSessionId,
    process.env,
    notification.notificationClaimPath,
  );
  const payload = JSON.stringify({
    type: 'cloudcli-run-complete',
    'app-session-id': notification.appSessionId,
    'thread-id': notification.providerSessionId,
    'session-title': notification.sessionSummary || '',
    'last-assistant-message': notification.finalAnswer,
    error: notification.error || '',
  });

  await execFileAsync(scriptPath, [payload], {
    env: {
      ...baseEnvironment,
      [CODEX_NOTIFY_MARKER]: CODEX_RUN_COMPLETE_NOTIFY_MARKER,
    },
    timeout: 30_000,
    maxBuffer: 256 * 1024,
  });
}

function workerLaunchArgs(): { command: string; args: string[] } {
  const compiledWorker = fileURLToPath(new URL('./codex-worker.provider.js', import.meta.url));
  if (fs.existsSync(compiledWorker)) {
    return {
      command: process.execPath,
      args: [compiledWorker, WORKER_MARKER],
    };
  }

  // `npm run server:dev` executes source TypeScript directly. Production uses
  // the compiled branch above; this branch preserves identical behaviour in
  // local development and integration tests.
  const sourceWorker = fileURLToPath(new URL('./codex-worker.provider.ts', import.meta.url));
  return {
    command: process.execPath,
    args: ['--import', 'tsx', sourceWorker, WORKER_MARKER],
  };
}

/**
 * Starts the actual Codex SDK in a detached worker. The web server only tails
 * its event file, so closing/restarting the site cannot close SDK pipes or
 * abort the model turn.
 */
export async function launchCodexWorker(job: Omit<CodexWorkerJob, 'eventPath' | 'controlPath'>): Promise<CodexWorkerHandle> {
  const dir = liveRunsDir();
  await mkdir(dir, { recursive: true });
  const suffix = `${safeSessionPart(job.appSessionId)}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const eventPath = path.join(dir, `codex-${suffix}.events.jsonl`);
  await writeFile(eventPath, '', { encoding: 'utf8', mode: 0o600 });

  // Updated clients request native controls. Keep SDK jobs and an explicit transport override intact.
  const transport = process.env.CLOUDUI_CODEX_TRANSPORT;
  const controlPath = (transport === 'app-server' || (!transport && job.interactive))
    ? path.join(await mkdtemp(path.join(os.tmpdir(), 'cloudui-codex-')), 'turn.sock')
    : undefined;
  const launch = workerLaunchArgs();
  // Своя комната (agent-rooms): воркер Codex не делит потолок памяти с сайтом.
  const room = wrapInAgentRoom(launch.command, launch.args, process.env, job.appSessionId);
  const child = spawn(room.command, room.args, {
    cwd: job.workingDirectory,
    env: room.env,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  verifyAgentRoom(child.pid ?? undefined, room.room);
  if (!child.pid) {
    throw new Error('Codex worker did not return a PID.');
  }

  const startedAt = Date.now();
  registerSurvivableProcess(child.pid, {
    provider: 'codex',
    appSessionId: job.appSessionId,
    appRunId: job.appRunId,
    providerSessionId: job.providerSessionId,
    configDir: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    eventPath,
    controlPath,
    startedAt,
  });
  if (!child.stdin) {
    stopCodexWorker(child.pid);
    forgetSurvivableProcess(child.pid);
    throw new Error('Codex worker did not open its job channel.');
  }
  await new Promise<void>((resolve, reject) => {
    const stdin = child.stdin;
    const onError = (error: Error) => reject(error);
    child.once('error', onError);
    stdin.once('error', onError);
    stdin.end(JSON.stringify({ ...job, eventPath, controlPath }), () => {
      child.off('error', onError);
      stdin.off('error', onError);
      resolve();
    });
  }).catch((error) => {
    stopCodexWorker(child.pid ?? 0);
    forgetSurvivableProcess(child.pid ?? 0);
    throw error;
  });
  child.unref();

  return { pid: child.pid, eventPath, startedAt, controlPath };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Follows complete JSONL records while the worker owns and writes the file.
 * A partial final line is retained until the next read.
 */
export async function* followCodexWorkerEvents(
  handle: CodexWorkerHandle,
): AsyncGenerator<ThreadEvent | CodexWorkerControlEvent> {
  const file = await open(handle.eventPath, 'r');
  let offset = 0;
  let pending = '';
  const decoder = new StringDecoder('utf8');
  let malformed = false;
  const parse = (line: string) => {
    try {
      const value = JSON.parse(line);
      if (typeof value?.type === 'string') return value as ThreadEvent | CodexWorkerControlEvent;
    } catch {
      // Keep following a live worker. Losing the reader must not start a second turn.
    }
    malformed = true;
    return null;
  };
  try {
    while (true) {
      const stat = await file.stat();
      if (stat.size > offset) {
        const length = stat.size - offset;
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await file.read(buffer, 0, length, offset);
        offset += bytesRead;
        pending += decoder.write(buffer.subarray(0, bytesRead));
        const lines = pending.split('\n');
        pending = lines.pop() || '';
        for (const line of lines) {
          if (!line) continue;
          const event = parse(line);
          if (!event) continue;
          if (malformed && event.type === 'worker.completed') {
            malformed = false;
            yield { type: 'worker.error', message: await journalError(handle.eventPath) };
          }
          yield event;
        }
      }

      if (!isProcessAlive(handle.pid)) {
        // One last pass catches bytes flushed immediately before process exit.
        const finalStat = await file.stat();
        if (finalStat.size > offset) continue;
        pending += decoder.end();
        const last = pending.trim() ? parse(pending) : null;
        if (malformed) yield { type: 'worker.error', message: await journalError(handle.eventPath) };
        if (last) yield last;
        return;
      }
      await sleep(POLL_MS);
    }
  } finally {
    await file.close();
  }
}

export function stopCodexWorker(pid: number): boolean {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

export async function waitForCodexWorkerExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(50);
  }
  return !isProcessAlive(pid);
}

export function releaseCodexWorker(handle: CodexWorkerHandle): void {
  forgetSurvivableProcess(handle.pid);
}

async function appendEvent(eventPath: string, event: ThreadEvent | CodexWorkerControlEvent | { type: string }): Promise<void> {
  await appendFile(eventPath, `${JSON.stringify(event)}\n`, 'utf8');
}

async function readWorkerJob(): Promise<CodexWorkerJob> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as CodexWorkerJob;
}

async function runWorker(): Promise<void> {
  // The parent fully writes and closes stdin before `launchCodexWorker`
  // returns. From that point onward the worker has no live dependency on the
  // site, while the prompt never appears in argv or a temporary file.
  const job = await readWorkerJob();
  const abortController = new AbortController();
  let aborted = false;
  let finalAnswer = '';
  let providerSessionId = job.providerSessionId;
  const notificationClaimPath = `${job.eventPath}.result-notified`;
  const abort = () => {
    aborted = true;
    abortController.abort();
  };
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);

  try {
    const environment = buildCodexCliEnvironment(job.appSessionId, process.env, notificationClaimPath);
    if (job.controlPath) {
      await runCodexAppServerTurn(job, environment, abortController.signal, async (event) => {
        if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
          providerSessionId = event.thread_id;
        }
        const item = event.item as { type?: string; text?: string } | undefined;
        if (event.type === 'item.completed' && item?.type === 'agent_message') {
          finalAnswer = item.text || finalAnswer;
        }
        await appendEvent(job.eventPath, event);
      });
    } else {
      const codex = new Codex({
        config: { model_reasoning_summary: 'detailed' },
        env: environment,
      });
      const threadOptions = {
        workingDirectory: job.workingDirectory,
        skipGitRepoCheck: true,
        sandboxMode: job.sandboxMode,
        approvalPolicy: job.approvalPolicy,
        model: job.model,
        modelReasoningEffort: job.effort,
      };
      const thread = job.providerSessionId
        ? codex.resumeThread(job.providerSessionId, threadOptions)
        : codex.startThread(threadOptions);
      const streamedTurn = await thread.runStreamed(job.turnInput, { signal: abortController.signal });
      for await (const event of streamedTurn.events) {
        if (event.type === 'thread.started') {
          providerSessionId = event.thread_id || providerSessionId;
        }
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
          finalAnswer = event.item.text || finalAnswer;
        }
        await appendEvent(job.eventPath, event);
      }
    }
    await appendEvent(job.eventPath, { type: 'worker.completed', exitCode: 0, aborted });
    if (!aborted) {
      await notifyCodexRunComplete({
        appSessionId: job.appSessionId,
        providerSessionId,
        sessionSummary: job.sessionSummary,
        finalAnswer,
        notificationClaimPath,
      }).catch(() => undefined);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!aborted) {
      await appendEvent(job.eventPath, { type: 'worker.error', message });
    }
    await appendEvent(job.eventPath, { type: 'worker.completed', exitCode: aborted ? 0 : 1, aborted });
    if (!aborted) {
      await notifyCodexRunComplete({
        appSessionId: job.appSessionId,
        providerSessionId,
        sessionSummary: job.sessionSummary,
        finalAnswer,
        error: message,
        notificationClaimPath,
      }).catch(() => undefined);
    }
    process.exitCode = aborted ? 0 : 1;
  }
}

const markerIndex = process.argv.indexOf(WORKER_MARKER);
if (markerIndex >= 0) {
  void runWorker().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
