import assert from 'node:assert/strict';
import test from 'node:test';

import { codexResetConfirmation, parseCodexUsage } from '../services/codex-account-limits.service.js';
import { parseDevinAccountUsage } from '../services/devin-account-limits.service.js';

const now = Date.UTC(2026, 11, 7);
const account = {
  account: { type: 'chatgpt', email: 'codex@example.test', planType: 'self_serve_business_prolite' },
  workspaceRouting: { chatgptAccountId: 'account-a' },
};

test('Codex preserves its observed weekly-only quota and separate model buckets', () => {
  const main = {
    limitId: 'codex',
    primary: { usedPercent: 17.5, windowDurationMins: 10080 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false },
  };
  const result = parseCodexUsage(account, {
    accountId: 'account-a', rateLimits: main, ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: main,
      separate: { limitName: 'Additional model', primary: { usedPercent: 0, windowDurationMins: 300 } },
    },
  }, now);
  assert.deepEqual(result.limits.map(({ percent, windowMinutes }) => [percent, windowMinutes]), [[17.5, 10080]]);
  assert.equal(result.additionalLimits[0].limits[0].percent, 0);
  assert.equal(result.credits?.hasCredits, false);
  assert.equal(result.usageAllowed, true);
  assert.equal(result.resetsAvailable, null);
});

test('Codex only confirms a named credit for the matching account and observed balance', () => {
  const rateLimits = { limitId: 'codex', primary: { usedPercent: 40 } };
  const credits = { availableCount: 2, credits: [{ id: 'earned-one', resetType: 'codexRateLimits', status: 'available' }] };
  const read = { rateLimits, accountId: 'account-a', rateLimitResetCredits: credits };
  const shown = parseCodexUsage(account, read, now);
  assert.ok(codexResetConfirmation(shown));
  assert.equal(codexResetConfirmation(parseCodexUsage(account, { ...read, accountId: 'other' }, now)), null);
  assert.notEqual(codexResetConfirmation(shown), codexResetConfirmation({ ...shown, resetsAvailable: 1 }));
  assert.equal(codexResetConfirmation(parseCodexUsage(account, {
    ...read, rateLimitResetCredits: { availableCount: 2, credits: null },
  }, now)), null);
});

test('Devin Max hides the daily quota and keeps a negative extra spend balance separate', () => {
  const result = parseDevinAccountUsage({ userStatus: {
    email: 'devin@example.test',
    planStatus: {
      planInfo: { planName: 'Max', hideDailyQuota: true },
      dailyQuotaRemainingPercent: 100, weeklyQuotaRemainingPercent: 93,
      overageBalanceMicros: '-172715',
    },
  } }, now);
  assert.equal(result.overageBalanceUsd, -0.172715);
  assert.deepEqual(result.limits.map(({ kind, percent }) => [kind, percent]), [['weekly', 7]]);
  assert.equal(result.fetchedAtMs, now);
});
