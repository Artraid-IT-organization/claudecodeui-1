/**
 * Google Antigravity CLI Integration
 * ==================================
 *
 * Headless adapter for the `agy` CLI (`--print` + `--output-format
 * stream-json`). Mirrors the Cursor runtime adapter: one spawned process per
 * turn, session resume via `--conversation <id>`, permission modes mapped
 * onto `--mode` / `--dangerously-skip-permissions`.
 *
 * Provider id stays 'gemini': Google AI Pro accounts reach Gemini models
 * through Antigravity — the old `gemini` npm CLI is server-side blocked for
 * personal accounts.
 *
 * ## Stream events
 *
 * agy emits NDJSON records of the form `{ event, <event>: {...} }`:
 * - `init`         — { conversation_id, init: { cwd, tools } }
 * - `step_update`  — { step_update: { step_index, state: ACTIVE|DONE,
 *                    step_type: user_input|agent_response|tool|error_message,
 *                    text_delta?, tool_name?, tool_info?, usage? } }
 * - `result`       — { result: { status: SUCCESS|ERROR, response, error?,
 *                    num_turns, usage } }
 *
 * ## Usage
 *
 * - geminiRuntime.run(command, options, writer, context) - Execute a streamed prompt
 * - abortGeminiSession(sessionId) - Cancel an active session
 * - isGeminiSessionActive(sessionId) - Check if a session is running
 * - getActiveGeminiSessions() - List all active sessions
 */

import crossSpawn from 'cross-spawn';

import {
  appendFilesInputTag,
  appendImagesInputTag,
  normalizeAttachmentDescriptors
} from '@/shared/image-attachments.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { createCompleteMessage, createNormalizedMessage, flattenPromptForWindowsShell } from '@/shared/utils.js';
import { wrapInAgentRoom } from '@/shared/agent-rooms.js';

// cross-spawn resolves .cmd shims/PATHEXT on Windows and delegates to
// child_process.spawn everywhere else.
const spawnFunction = crossSpawn;

let activeGeminiProcesses = new Map(); // Track active processes by session ID

/**
 * App permission modes onto agy flags. Headless runs cannot answer prompts:
 * 'default' leaves the CLI's own policy (unapproved calls are denied),
 * 'bypassPermissions' auto-approves everything.
 */
function permissionModeArgs(permissionMode) {
  switch (permissionMode) {
    case 'acceptEdits':
      return ['--mode', 'accept-edits'];
    case 'plan':
      return ['--mode', 'plan'];
    case 'default':
    default:
      return [];
  }
}

async function spawnGemini(command, options = {}, ws, context) {
  return new Promise(async (resolve, reject) => {
    const {
      sessionId,
      projectPath,
      cwd,
      toolsSettings,
      skipPermissions,
      permissionMode,
      model,
      sessionSummary,
      images,
      files
    } = options;
    // Callers pass the stable app session id; the CLI resumes with the
    // provider-native id recorded on the session row.
    const providerSessionId = context.resolveProviderSessionId(sessionId);
    const resolvedModel = await context.resolveResumeModel(sessionId, model);
    let capturedSessionId = providerSessionId; // Track the provider-native session id throughout the process
    let sessionCreatedSent = false; // Track if we've already sent session-created event
    let settled = false;
    // The unified lifecycle contract requires exactly one terminal `complete`
    // per run. agy surfaces completion twice (the `result` record and the
    // process close), so the first emission wins.
    let completeSent = false;

    // Use tools settings passed from frontend, or defaults
    const settings = toolsSettings || {
      allowedShellCommands: [],
      skipPermissions: false
    };

    // Build agy command
    const baseArgs = [];

    // Resume an existing conversation by its provider-native UUID.
    if (providerSessionId) {
      baseArgs.push('--conversation', providerSessionId);
    }

    const hasAttachments =
      normalizeAttachmentDescriptors(images).length > 0
      || normalizeAttachmentDescriptors(files).length > 0;
    if ((command && command.trim()) || hasAttachments) {
      // Provide a prompt (works for both new and resumed sessions). Image
      // attachments ride along as an <images_input> path list appended to the
      // prompt; the session history reader strips the tag back out for display.
      const promptWithAttachments = appendFilesInputTag(
        appendImagesInputTag(command || '', images),
        files
      );
      baseArgs.push('--print', flattenPromptForWindowsShell(promptWithAttachments));

      // Model overrides are applied to both new and resumed sessions so a
      // session-scoped change request can take effect on the next turn.
      if (resolvedModel) {
        baseArgs.push('--model', resolvedModel);
      }

      // Request streaming JSON when we are providing a prompt
      baseArgs.push('--output-format', 'stream-json');
    }

    // Permission mode: explicit skip beats the mapped permission mode.
    if (skipPermissions || settings.skipPermissions) {
      baseArgs.push('--dangerously-skip-permissions');
    } else {
      baseArgs.push(...permissionModeArgs(permissionMode));
    }

    // Use cwd (actual project directory) instead of projectPath
    const workingDir = cwd || projectPath || process.cwd();

    // Store process reference for potential abort — keyed by the app session
    // id when the caller supplied one, so abort-by-app-id always works.
    const processKey = sessionId || Date.now().toString();

    const settleOnce = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      callback();
    };

    const runGeminiProcess = (args) => {
      let stdoutLineBuffer = '';
      let terminalNotificationSent = false;
      let sawResultEvent = false;
      let resultSucceeded = true;

      const notifyTerminalState = ({ code = null, error = null } = {}) => {
        if (terminalNotificationSent) {
          return;
        }

        terminalNotificationSent = true;

        // Notifications are app-facing, so they carry the app session id.
        const finalSessionId = sessionId || capturedSessionId || processKey;
        if (code === 0 && !error) {
          notifyRunStopped({
            userId: ws?.userId || null,
            provider: 'gemini',
            sessionId: finalSessionId,
            sessionName: sessionSummary,
            stopReason: 'completed'
          });
          return;
        }

        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'gemini',
          sessionId: finalSessionId,
          sessionName: sessionSummary,
          error: error || `Antigravity CLI exited with code ${code}`
        });
      };

      // Своя комната (agent-rooms): агент не делит потолок памяти с сайтом.
      const room = wrapInAgentRoom('agy', args, process.env, processKey);
      const geminiProcess = spawnFunction(room.command, room.args, {
        cwd: workingDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: room.env
      });

      activeGeminiProcesses.set(processKey, geminiProcess);

      const emitError = (content) => {
        if (!content) return;
        ws.send(createNormalizedMessage({
          kind: 'error',
          content,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'gemini'
        }));
      };

      const processStepUpdate = (step) => {
        if (!step || typeof step !== 'object') {
          return;
        }
        const sid = capturedSessionId || sessionId || null;

        switch (step.step_type) {
          case 'user_input':
            // User messages are not displayed in the UI — the composer
            // already rendered what the human sent.
            break;

          case 'agent_response':
            if (typeof step.text_delta === 'string' && step.text_delta) {
              ws.send(createNormalizedMessage({
                kind: 'stream_delta',
                content: step.text_delta,
                sessionId: sid,
                provider: 'gemini'
              }));
            }
            break;

          case 'tool':
            // Tool steps fire ACTIVE then DONE; the DONE record adds only
            // duration — the call itself is emitted once on ACTIVE.
            if (step.state === 'ACTIVE') {
              const info = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : {};
              ws.send(createNormalizedMessage({
                kind: 'tool_use',
                toolName: step.tool_name || info.name || 'Unknown Tool',
                toolId: `step-${step.step_index}`,
                toolInput: info.parameters ?? {},
                sessionId: sid,
                provider: 'gemini'
              }));
            }
            break;

          case 'error_message':
            emitError(typeof step.content === 'string' && step.content
              ? step.content
              : 'Antigravity CLI reported an error');
            break;

          default:
            // plan/thinking and unknown step types — ignore.
        }
      };

      const processGeminiOutputLine = (line) => {
        if (!line || !line.trim()) {
          return;
        }

        try {
          const response = JSON.parse(line);

          // agy stream-json records are { event: <kind>, <kind>: {...} }
          switch (response.event) {
            case 'init': {
              const conversationId = response.conversation_id || response.init?.conversation_id;
              if (conversationId && !capturedSessionId) {
                capturedSessionId = conversationId;

                // Legacy/direct callers without an app session id re-key the
                // process under the provider-native id once it is known.
                if (!sessionId && processKey !== capturedSessionId) {
                  activeGeminiProcesses.delete(processKey);
                  activeGeminiProcesses.set(capturedSessionId, geminiProcess);
                }

                // Set session ID on writer (for API endpoint compatibility)
                if (ws.setSessionId && typeof ws.setSessionId === 'function') {
                  ws.setSessionId(capturedSessionId);
                }

                // Send session-created event only once for sessions with nothing to resume
                if (!providerSessionId && !sessionCreatedSent) {
                  sessionCreatedSent = true;
                  ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'gemini' }));
                }
              }
              break;
            }

            case 'step_update':
              processStepUpdate(response.step_update);
              break;

            case 'result': {
              sawResultEvent = true;
              const result = response.result || {};
              resultSucceeded = result.status !== 'ERROR';
              if (!resultSucceeded && result.error) {
                emitError(result.error);
              }
              // Session complete — terminal lifecycle event for this run
              if (!completeSent) {
                completeSent = true;
                ws.send(createCompleteMessage({
                  provider: 'gemini',
                  sessionId: capturedSessionId || sessionId || null,
                  exitCode: resultSucceeded ? 0 : 1,
                }));
              }
              break;
            }

            default:
              // Unknown event kinds — ignore.
          }
        } catch (parseError) {
          // If not JSON, send as stream delta via adapter
          const normalized = context.normalizeMessage(line, capturedSessionId || sessionId || null);
          for (const msg of normalized) ws.send(msg);
        }
      };

      // Handle stdout (streaming JSON responses)
      geminiProcess.stdout.on('data', (data) => {
        const rawOutput = data.toString();

        // Stream chunks can split JSON objects across packets; keep trailing partial line.
        stdoutLineBuffer += rawOutput;
        const completeLines = stdoutLineBuffer.split(/\r?\n/);
        stdoutLineBuffer = completeLines.pop() || '';

        completeLines.forEach((line) => {
          processGeminiOutputLine(line.trim());
        });
      });

      // Handle stderr — agy logs go here (keyring warnings etc.); surface them
      // as status, not errors, so routine noise doesn't paint the chat red.
      geminiProcess.stderr.on('data', (data) => {
        const stderrText = data.toString();
        console.error('Antigravity CLI stderr:', stderrText);

        ws.send(createNormalizedMessage({ kind: 'status', content: stderrText.trim(), sessionId: capturedSessionId || sessionId || null, provider: 'gemini' }));
      });

      // Handle process completion
      geminiProcess.on('close', async (code) => {
        // The process map is keyed by the app session id when one was given,
        // otherwise by the captured provider id (or the timestamp fallback).
        const finalSessionId = sessionId || capturedSessionId || processKey;
        activeGeminiProcesses.delete(finalSessionId);

        // Flush any final unterminated stdout line before completion handling.
        if (stdoutLineBuffer.trim()) {
          processGeminiOutputLine(stdoutLineBuffer.trim());
          stdoutLineBuffer = '';
        }

        // Terminal complete — unless the `result` record already sent it, or
        // the run was aborted (abort-session sent the aborted complete).
        if (!completeSent && !geminiProcess.aborted) {
          completeSent = true;
          const effectiveCode = sawResultEvent ? (resultSucceeded ? 0 : 1) : code;
          ws.send(createCompleteMessage({ provider: 'gemini', sessionId: finalSessionId, exitCode: effectiveCode }));
        }

        if (code === 0) {
          notifyTerminalState({ code });
          settleOnce(() => resolve());
        } else {
          notifyTerminalState({ code });
          settleOnce(() => reject(new Error(`Antigravity CLI exited with code ${code}`)));
        }
      });

      // Handle process errors
      geminiProcess.on('error', async (error) => {
        console.error('Antigravity CLI process error:', error);

        // Clean up process reference on error
        const finalSessionId = sessionId || capturedSessionId || processKey;
        activeGeminiProcesses.delete(finalSessionId);

        // Check if agy is installed for a clearer error message
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Antigravity CLI (agy) is not installed. Install it from https://antigravity.google and make sure `agy` is on PATH.'
          : error.message;

        ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'gemini' }));
        if (!completeSent && !geminiProcess.aborted) {
          completeSent = true;
          ws.send(createCompleteMessage({ provider: 'gemini', sessionId: capturedSessionId || sessionId || null, exitCode: 1 }));
        }
        notifyTerminalState({ error });

        settleOnce(() => reject(error));
      });

      // Close stdin since agy doesn't need interactive input in headless mode
      geminiProcess.stdin.end();
    };

    runGeminiProcess(baseArgs);
  });
}

function abortGeminiSession(sessionId) {
  const process = activeGeminiProcesses.get(sessionId);
  if (process) {
    console.log(`Aborting Gemini session: ${sessionId}`);
    // The abort handler sends the terminal complete (aborted: true); flag the
    // process so its close handler does not emit a second one.
    process.aborted = true;
    process.kill('SIGTERM');
    activeGeminiProcesses.delete(sessionId);
    return true;
  }
  return false;
}

function isGeminiSessionActive(sessionId) {
  return activeGeminiProcesses.has(sessionId);
}

function getActiveGeminiSessions() {
  return Array.from(activeGeminiProcesses.keys());
}

export const geminiRuntime = {
  run: spawnGemini,
  abort: abortGeminiSession,
};

export {
  spawnGemini,
  abortGeminiSession,
  isGeminiSessionActive,
  getActiveGeminiSessions
};
