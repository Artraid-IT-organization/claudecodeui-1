import os from 'node:os';
import path from 'node:path';
import { access } from 'node:fs/promises';
import spawn from 'cross-spawn';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';
import { readJsonConfig, readObjectRecord, readOptionalString } from '@/shared/utils.js';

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
 * Gemini CLI keeps its home under GEMINI_CLI_HOME when set, otherwise ~/.gemini.
 */
const geminiHome = (): string =>
  process.env.GEMINI_CLI_HOME?.trim() || path.join(os.homedir(), '.gemini');

export class GeminiProviderAuth implements IProviderAuth {
  /**
   * Checks whether the gemini CLI is available on this host.
   */
  private checkInstalled(): boolean {
    try {
      spawn.sync('gemini', ['--version'], { stdio: 'ignore', timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns Gemini CLI installation and login status.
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
        error: 'Gemini CLI is not installed',
      };
    }

    const login = await this.checkGeminiLogin();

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
   * Gemini CLI has no `auth status` subcommand; authentication state lives on
   * disk (OAuth creds cached after "Sign in with Google") or in env vars
   * (GEMINI_API_KEY, Vertex/GCA switches).
   */
  private async checkGeminiLogin(): Promise<GeminiLoginStatus> {
    if (process.env.GEMINI_API_KEY?.trim()) {
      return { authenticated: true, email: null, method: 'api-key' };
    }

    if (process.env.GOOGLE_GENAI_USE_VERTEXAI?.trim() === 'true') {
      return { authenticated: true, email: null, method: 'vertex-ai' };
    }

    if (process.env.GOOGLE_GENAI_USE_GCA?.trim() === 'true') {
      return { authenticated: true, email: null, method: 'gca' };
    }

    const home = geminiHome();
    const hasOAuthCreds = await fileExists(path.join(home, 'oauth_creds.json'));
    if (!hasOAuthCreds) {
      return { authenticated: false, email: null, method: null, error: 'Not logged in' };
    }

    // google_accounts.json caches the account chosen during OAuth sign-in.
    const accounts = readObjectRecord(await readJsonConfig(path.join(home, 'google_accounts.json')));
    const active = readObjectRecord(accounts?.active);
    const email = readOptionalString(active?.email)
      ?? readOptionalString(accounts?.active)
      ?? readOptionalString(accounts?.email)
      ?? null;

    return { authenticated: true, email, method: 'oauth-personal' };
  }
}
