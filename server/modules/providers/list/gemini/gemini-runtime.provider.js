/**
 * Google Gemini CLI Integration
 * =============================
 *
 * Headless adapter for the `gemini` CLI (`-p` + `--output-format stream-json`).
 * Mirrors the Cursor runtime adapter: one spawned process per turn, session
 * resume via `--resume <session-uuid>`, approval modes mapped onto
 * `--approval-mode`.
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
 * App permission modes onto Gemini CLI approval modes. Headless runs cannot
 * answer prompts, so 'default' means the CLI itself decides which calls need
 * approval (unapproved ones are denied); 'yolo' auto-approves everything.
 */
function mapPermissionModeToApprovalMode(permissionMode) {
  switch (permissionMode) {
    case 'acceptEdits':
      return 'auto_edit';
    case 'bypassPermissions':
      return 'yolo';
    case 'plan':
      return 'plan';
    case 'default':
    default:
      return 'default';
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
    // per run. Gemini surfaces completion twice (the `result` JSON line and
    // the process close), so the first emission wins.
    let completeSent = false;

    // Use tools settings passed from frontend, or defaults
    const settings = toolsSettings || {
      allowedShellCommands: [],
      skipPermissions: false
    };

    // Build Gemini CLI command
    const baseArgs = [];

    // Resume an existing Gemini session by its provider-native UUID.
    if (providerSessionId) {
      baseArgs.push('--resume', providerSessionId);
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
      baseArgs.push('-p', flattenPromptForWindowsShell(promptWithAttachments));

      // Model overrides are applied to both new and resumed sessions so a
      // session-scoped change request can take effect on the next turn.
      if (resolvedModel) {
        baseArgs.push('-m', resolvedModel);
      }

      // Request streaming JSON when we are providing a prompt
      baseArgs.push('-o', 'stream-json');
    }

    // Permission mode: explicit skip beats the mapped permission mode.
    const approvalMode = (skipPermissions || settings.skipPermissions)
      ? 'yolo'
      : mapPermissionModeToApprovalMode(permissionMode);
    baseArgs.push('--approval-mode', approvalMode);

    // Headless runs cannot answer the workspace-trust prompt; trust the cwd
    // for this run so tools are not silently disabled.
    baseArgs.push('--skip-trust');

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
          error: error || `Gemini CLI exited with code ${code}`
        });
      };

      // Своя комната (agent-rooms): агент не делит потолок памяти с сайтом.
      const room = wrapInAgentRoom('gemini', args, process.env, processKey);
      const geminiProcess = spawnFunction(room.command, room.args, {
        cwd: workingDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: room.env
      });

      activeGeminiProcesses.set(processKey, geminiProcess);

      const processGeminiOutputLine = (line) => {
        if (!line || !line.trim()) {
          return;
        }

        try {
          const response = JSON.parse(line);

          // Handle stream-json event types
          switch (response.type) {
            case 'init':
              // Capture session ID
              if (response.session_id && !capturedSessionId) {
                capturedSessionId = response.session_id;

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
                  ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, model: response.model, sessionId: capturedSessionId, provider: 'gemini' }));
                }
              }
              break;

            case 'message':
              if (response.role === 'user') {
                // User messages are not displayed in the UI — the composer
                // already rendered what the human sent.
                break;
              }
              if (response.role === 'assistant' && typeof response.content === 'string' && response.content) {
                const normalized = context.normalizeMessage(response, capturedSessionId || sessionId || null);
                for (const msg of normalized) ws.send(msg);
              }
              break;

            case 'tool_use':
              ws.send(createNormalizedMessage({
                kind: 'tool_use',
                toolName: response.tool_name || 'Unknown Tool',
                toolId: response.tool_id || null,
                toolInput: response.parameters ?? {},
                sessionId: capturedSessionId || sessionId || null,
                provider: 'gemini'
              }));
              break;

            case 'tool_result':
              ws.send(createNormalizedMessage({
                kind: 'tool_result',
                toolId: response.tool_id || null,
                content: typeof response.output === 'string' ? response.output : (response.error?.message || ''),
                isError: response.status === 'error' || Boolean(response.error),
                sessionId: capturedSessionId || sessionId || null,
                provider: 'gemini'
              }));
              break;

            case 'error':
              ws.send(createNormalizedMessage({
                kind: response.severity === 'warning' ? 'status' : 'error',
                content: response.message || 'Gemini CLI error',
                sessionId: capturedSessionId || sessionId || null,
                provider: 'gemini'
              }));
              break;

            case 'result': {
              sawResultEvent = true;
              resultSucceeded = response.status !== 'error';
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
              // Unknown message types — ignore.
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

      // Handle stderr
      geminiProcess.stderr.on('data', (data) => {
        const stderrText = data.toString();
        console.error('Gemini CLI stderr:', stderrText);

        ws.send(createNormalizedMessage({ kind: 'error', content: stderrText, sessionId: capturedSessionId || sessionId || null, provider: 'gemini' }));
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

        // Terminal complete — unless the `result` line already sent it, or the
        // run was aborted (abort-session sent the aborted complete).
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
          settleOnce(() => reject(new Error(`Gemini CLI exited with code ${code}`)));
        }
      });

      // Handle process errors
      geminiProcess.on('error', async (error) => {
        console.error('Gemini CLI process error:', error);

        // Clean up process reference on error
        const finalSessionId = sessionId || capturedSessionId || processKey;
        activeGeminiProcesses.delete(finalSessionId);

        // Check if Gemini CLI is installed for a clearer error message
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Gemini CLI is not installed. Please install it with: npm install -g @google/gemini-cli'
          : error.message;

        ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'gemini' }));
        if (!completeSent && !geminiProcess.aborted) {
          completeSent = true;
          ws.send(createCompleteMessage({ provider: 'gemini', sessionId: capturedSessionId || sessionId || null, exitCode: 1 }));
        }
        notifyTerminalState({ error });

        settleOnce(() => reject(error));
      });

      // Close stdin since Gemini doesn't need interactive input in headless mode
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
