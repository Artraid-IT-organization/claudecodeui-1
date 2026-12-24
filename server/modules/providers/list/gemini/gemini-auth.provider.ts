import os from 'node:os';
import path from 'node:path';
import { access } from 'node:fs/promises';
import { execFile } from 'node:child_process';

import spawn from 'cross-spawn';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

type GeminiLoginStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
};

/**
 * Antigravity CLI (`agy`) keeps its home under ~/.gemini/antigravity-cli.
 * GEMINI_CLI_HOME relocates the ~/.gemini base for managed installs.
 */
const antigravityHome = (): string =>
  path.join(process.env.GEMINI_CLI_HOME?.trim() || path.join(os.homedir(), '.gemini'), 'antigravity-cli');

const oauthTokenPath = (): string => path.join(antigravityHome(), 'antigravity-oauth-token-unified');

export class GeminiProviderAuth implements IProviderAuth {
  /**
   * Checks whether the agy CLI is available on this host.
   */
  private checkInstalled(): boolean {
    try {
      const result = spawn.sync('agy', ['--version'], { stdio: 'ignore', timeout: 15000 });
      return !result.error;
    } catch {
      return false;
    }
  }

  /**
   * Returns agy installation and login status.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const installed = this.checkInstalled();

    if (!installed) {
      return {
        installed,
        provider: 'gemini',
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity CLI (agy) is not installed',
      };
    }

    const login = await this.checkAgyLogin();

    return {
      installed,
      provider: 'gemini',
      authenticated: login.authenticated,
      email: login.email,
      method: login.method,
      error: login.authenticated ? undefined : login.error || 'Not logged in',
    };
  }

  /**
   * `agy login --status` is authoritative (exit 0 when signed in and prints
   * "Signed in as <email> (<method>)."). API-key mode is configured via
   * GEMINI_API_KEY / settings.json, OAuth tokens live on disk after
   * `agy login`.
   */
  private async checkAgyLogin(): Promise<GeminiLoginStatus> {
    if (process.env.GEMINI_API_KEY?.trim()) {
      return { authenticated: true, email: null, method: 'api-key' };
    }

    const statusResult = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      execFile('agy', ['login', '--status'], { timeout: 30000 }, (error, stdout) => {
        resolve({
          code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
          stdout: typeof stdout === 'string' ? stdout : '',
        });
      });
    });

    if (statusResult.code === 0) {
      const match = /Signed in as (\S+?)(?:\s*\(([^)]*)\))?\.?\s*$/m.exec(statusResult.stdout);
      return {
        authenticated: true,
        email: match?.[1] ?? null,
        method: match?.[2] || 'oauth-personal',
      };
    }

    // The status probe failed (e.g. no D-Bus keyring on a headless host) —
    // a token file on disk still means a completed `agy login`.
    if (await fileExists(oauthTokenPath())) {
      return { authenticated: true, email: null, method: 'oauth-personal' };
    }

    return { authenticated: false, email: null, method: null, error: 'Not logged in' };
  }
}
