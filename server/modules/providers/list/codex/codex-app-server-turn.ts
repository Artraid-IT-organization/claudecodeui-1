import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';

import type { Input } from '@openai/codex-sdk';

import { resolveCodexBinary } from '../../services/codex-account-limits.service.js';
import type { CodexWorkerJob } from './codex-worker.provider.js';
import { readObjectRecord } from '@/shared/utils.js';

type NativeRecord = Record<string, unknown>;
type NativeEvent = { type: string } & NativeRecord;
type PermissionRequest = { id: number | string; method: string; params: NativeRecord };
type Control =
  | { action: 'steer'; input: Input; clientMessageId?: string }
  | { action: 'decision'; requestId: string; allow: boolean; updatedInput?: unknown };

class CodexRejectedCall extends Error {}

const CALL_TIMEOUT_MS = 15_000;
const MAX_CONTROL_BYTES = 32 * 1024 * 1024;

function nativeInput(input: Input): NativeRecord[] {
  if (typeof input === 'string') return [{ type: 'text', text: input, text_elements: [] }];
  return input.map((item) => item.type === 'local_image'
    ? { type: 'localImage', path: item.path }
    : { type: 'text', text: item.text, text_elements: [] });
}

function normalizeItem(item: NativeRecord): NativeRecord {
  const types: Record<string, string> = {
    agentMessage: 'agent_message',
    commandExecution: 'command_execution',
    fileChange: 'file_change',
    mcpToolCall: 'mcp_tool_call',
    webSearch: 'web_search',
  };
  const type = typeof item.type === 'string' ? types[item.type] ?? item.type : '';
  return {
    ...item,
    type,
    text: type === 'reasoning' && Array.isArray(item.summary) ? item.summary.join('\n') : item.text,
    aggregated_output: item.aggregatedOutput,
    exit_code: item.exitCode,
  };
}

function buildQuestion(request: PermissionRequest): NativeRecord {
  const raw = request.params.questions;
  const questions = Array.isArray(raw) ? raw.flatMap((value) => {
    const question = readObjectRecord(value);
    if (!question || typeof question.question !== 'string' || typeof question.id !== 'string') return [];
    return [{
      id: question.id,
      question: question.question,
      header: question.header,
      multiSelect: false,
      options: Array.isArray(question.options) ? question.options : [],
    }];
  }) : [];
  return { questions };
}

function answerQuestion(request: PermissionRequest, control: Extract<Control, { action: 'decision' }>) {
  const submitted = readObjectRecord(readObjectRecord(control.updatedInput)?.answers);
  const answers: Record<string, { answers: string[] }> = {};
  for (const question of buildQuestion(request).questions as Array<{ id: string; question: string }>) {
    const input = submitted?.[question.id] ?? submitted?.[question.question];
    const answer = typeof input === 'string' ? [input] : Array.isArray(input)
      ? input.filter((value): value is string => typeof value === 'string')
      : [];
    if (control.allow && answer.length) answers[question.id] = { answers: answer };
  }
  return { answers };
}

/** Converts approval decisions into the pinned App Server v2 result shape. Consumed by the worker control socket. */
export function codexPermissionResult(
  request: PermissionRequest,
  control: Extract<Control, { action: 'decision' }>,
): NativeRecord {
  if (request.method === 'item/tool/requestUserInput' || request.method === 'tool/requestUserInput') {
    return answerQuestion(request, control);
  }
  const available = request.params.availableDecisions;
  const mayAccept = !Array.isArray(available) || available.includes('accept');
  return { decision: control.allow && mayAccept ? 'accept' : 'decline' };
}

/** Sends one local control request from the web runtime to its detached Codex worker. */
export async function controlCodexAppServerTurn(socketPath: string, control: Control): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const lines = createInterface({ input: socket });
    const timeout = setTimeout(() => socket.destroy(new Error('Codex control result is unknown.')), CALL_TIMEOUT_MS);
    socket.on('connect', () => socket.write(`${JSON.stringify(control)}\n`));
    lines.once('line', (line) => {
      try {
        const response = readObjectRecord(JSON.parse(line));
        if (response?.unknown === true) throw new Error('Codex did not confirm the control request.');
        resolve(response?.accepted === true);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Codex returned an invalid control response.'));
      }
      socket.end();
    });
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timeout);
      lines.close();
      reject(new Error('Codex control closed before the result was confirmed.'));
    });
  });
}

/** Runs one App Server turn inside the Codex worker. The worker owns the child, controls and journal across a web-server restart. */
export async function runCodexAppServerTurn(
  job: CodexWorkerJob,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  emit: (event: NativeEvent) => Promise<void>,
  command: { executable: string; args: string[] } = { executable: resolveCodexBinary(), args: ['app-server'] },
): Promise<void> {
  if (!job.controlPath) throw new Error('Missing Codex control socket.');
  const child = spawn(command.executable, command.args, {
    cwd: job.workingDirectory,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const calls = new Map<number, (value: NativeRecord | Error) => void>();
  const approvals = new Map<string, PermissionRequest>();
  let nextRequestId = 0;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let expectsCompletion = false;
  let writeQueue = Promise.resolve();
  let resolveCompletion!: () => void;
  let rejectCompletion!: (error: Error) => void;
  const completion = new Promise<void>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  // A child can close during startup, before the turn promise is awaited.
  void completion.catch(() => {});
  const append = (event: NativeEvent) => {
    writeQueue = writeQueue.then(() => emit(event));
    void writeQueue.catch(rejectCompletion);
    return writeQueue;
  };
  const send = (request: NativeRecord) => child.stdin.write(`${JSON.stringify(request)}\n`);
  function fail(error: Error) {
    for (const settle of calls.values()) settle(error);
    calls.clear();
    rejectCompletion(error);
  }
  const call = (method: string, params: NativeRecord) => new Promise<NativeRecord>((resolve, reject) => {
    const id = ++nextRequestId;
    const timeout = setTimeout(() => {
      calls.delete(id);
      reject(new Error(`Codex did not confirm ${method}.`));
    }, CALL_TIMEOUT_MS);
    calls.set(id, (value) => {
      clearTimeout(timeout);
      if (value instanceof Error) reject(value);
      else resolve(value);
    });
    send({ id, method, params });
  });

  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('exit', () => fail(new Error('Codex App Server closed.')));
  lines.on('line', (line) => {
    let message: NativeRecord | null;
    try { message = readObjectRecord(JSON.parse(line)); } catch { return; }
    if (!message) return;
    const { id, method } = message;
    const params = readObjectRecord(message.params) ?? {};
    if (typeof method !== 'string') {
      if (typeof id !== 'number') return;
      const settle = calls.get(id);
      calls.delete(id);
      if (!settle) return;
      const error = readObjectRecord(message.error);
      settle(error ? new CodexRejectedCall(String(error.message ?? 'Codex rejected a request.')) : readObjectRecord(message.result) ?? {});
      return;
    }
    if (threadId && params.threadId && params.threadId !== threadId) return;

    if (typeof id === 'number' || typeof id === 'string') {
      const userInput = method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput';
      const commandApproval = job.allowEscalatingApprovals && method === 'item/commandExecution/requestApproval' && !params.networkApprovalContext;
      const fileApproval = job.allowEscalatingApprovals && method === 'item/fileChange/requestApproval' && !params.grantRoot;
      if (!userInput && !commandApproval && !fileApproval) {
        send({ id, error: { code: -32601, message: 'This operation is unavailable in Cloud UI.' } });
        return;
      }

      const requestId = `codex-${randomUUID()}`;
      const request = { id, method, params };
      approvals.set(requestId, request);
      void append({
        type: 'worker.permission_requested',
        requestId,
        toolName: userInput ? 'AskUserQuestion' : commandApproval ? 'Bash' : 'Edit',
        input: userInput ? buildQuestion(request) : { command: params.command, cwd: params.cwd, reason: params.reason },
      });
      return;
    }

    if (method === 'turn/plan/updated' && Array.isArray(params.plan)
        && (!turnId || !params.turnId || params.turnId === turnId)) {
      void append({ type: 'item.completed', item: { type: 'todo_list', items: params.plan } });
    }
    const item = readObjectRecord(params.item);
    if (item && (method === 'item/started' || method === 'item/completed')) {
      void append({ type: method.replace('/', '.'), item: normalizeItem(item) });
    }
    if (method === 'thread/tokenUsage/updated') void append({ type: 'worker.token_usage', usage: params.tokenUsage });
    if (method === 'serverRequest/resolved') {
      for (const [requestId, request] of approvals) {
        if (request.id === params.requestId) {
          approvals.delete(requestId);
          void append({ type: 'worker.permission_resolved', requestId });
        }
      }
    }
    const turn = readObjectRecord(params.turn);
    if (turn && method === 'turn/started' && typeof turn.id === 'string') {
      turnId = turn.id;
      void append({ type: 'turn.started', turnId, threadId, clientMessageId: job.clientMessageId });
    }
    if (turn && method === 'turn/completed' && expectsCompletion && (!turnId || turn.id === turnId)) {
      const type = turn.status === 'completed' ? 'turn.completed'
        : turn.status === 'interrupted' ? 'turn.aborted' : 'turn.failed';
      void append({ type, error: turn.error }).then(resolveCompletion, rejectCompletion);
    }
  });

  const controlServer = createServer((socket) => {
    let incoming = '';
    socket.setEncoding('utf8');
    socket.setTimeout(CALL_TIMEOUT_MS, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', (chunk: string) => {
      incoming += chunk;
      if (Buffer.byteLength(incoming) > MAX_CONTROL_BYTES) {
        socket.destroy();
        return;
      }
      const newline = incoming.indexOf('\n');
      if (newline < 0) return;
      socket.removeAllListeners('data');
      void (async () => {
        const control = JSON.parse(incoming.slice(0, newline)) as Control;
        if (control.action === 'steer' && threadId && turnId) {
          await call('turn/steer', {
            threadId, expectedTurnId: turnId, input: nativeInput(control.input),
            clientUserMessageId: control.clientMessageId,
          });
          return true;
        }
        if (control.action === 'decision') {
          const request = approvals.get(control.requestId);
          if (!request) return false;
          approvals.delete(control.requestId);
          send({ id: request.id, result: codexPermissionResult(request, control) });
          await append({ type: 'worker.permission_resolved', requestId: control.requestId });
          return true;
        }
        return false;
      })().then(
        (accepted) => socket.end(`${JSON.stringify({ accepted })}\n`),
        (error) => socket.end(error instanceof CodexRejectedCall ? '{"accepted":false}\n' : '{"unknown":true}\n'),
      );
    });
  });
  const abort = () => {
    if (threadId && turnId) void call('turn/interrupt', { threadId, turnId }).catch(() => {});
    rejectCompletion(new Error('Codex turn aborted.'));
  };
  signal.addEventListener('abort', abort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      controlServer.once('error', reject);
      controlServer.listen(job.controlPath, resolve);
    });
    await chmod(job.controlPath, 0o600);
    await call('initialize', { clientInfo: { name: 'cloudcli', version: '1' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    if (signal.aborted) throw new Error('Codex turn aborted.');
    const thread = readObjectRecord((await call(job.providerSessionId ? 'thread/resume' : 'thread/start', {
      ...(job.providerSessionId ? { threadId: job.providerSessionId, excludeTurns: true } : {}),
      cwd: job.workingDirectory,
      model: job.model,
      approvalPolicy: job.allowEscalatingApprovals ? job.approvalPolicy : 'never',
      sandbox: job.sandboxMode,
    })).thread);
    if (typeof thread?.id !== 'string') throw new Error('Codex did not return a thread ID.');
    threadId = thread.id;
    await append({ type: 'thread.started', thread_id: threadId });
    if (signal.aborted) throw new Error('Codex turn aborted.');
    expectsCompletion = true;
    const result = await call('turn/start', {
      threadId,
      input: nativeInput(job.turnInput),
      model: job.model,
      effort: job.effort,
      // A speed selection applies only to this turn, including after thread/resume.
      serviceTierForTurn: job.serviceTier ?? 'default',
      clientUserMessageId: job.clientMessageId,
      ...(job.planMode && job.model ? {
        collaborationMode: { mode: 'plan', settings: { model: job.model, reasoning_effort: job.effort } },
      } : {}),
    });
    const turn = readObjectRecord(result.turn);
    if (!turnId && typeof turn?.id === 'string') turnId = turn.id;
    await completion;
    await writeQueue;
  } finally {
    signal.removeEventListener('abort', abort);
    lines.close();
    child.kill('SIGTERM');
    controlServer.close();
    await rm(path.dirname(job.controlPath), { recursive: true, force: true });
  }
}
