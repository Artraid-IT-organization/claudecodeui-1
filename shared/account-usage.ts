export type UsageAccountKey = 'codex' | 'gemini' | `devin:${number}`;

export type UsageLimit = {
  id: string;
  scope: string | null;
  label: string;
  unit: 'percent' | 'ACU' | 'USD';
  used: number;
  remaining: number | null;
  total: number | null;
  resetsAt: string | null;
};

export type AccountUsage = {
  key: UsageAccountKey;
  provider: 'codex' | 'devin' | 'gemini';
  account: string | null;
  plan: string | null;
  availability: 'ready' | 'limited' | 'blocked' | 'unknown';
  reason: string | null;
  detail: string | null;
  limits: UsageLimit[];
  resources: { label: string; value: string }[];
  fetchedAt: number | null;
  stale: boolean;
  settingsUrl: string;
  reset: { count: number; confirmation: string | null; expiresAt: string | null; windows: string[] } | null;
};
