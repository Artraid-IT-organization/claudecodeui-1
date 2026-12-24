import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCodexModelList } from '../services/codex-account-limits.service.js';

test('Codex preserves account-specific efforts and defaults separately for each visible model', () => {
  const result = parseCodexModelList([
    { id: 'hidden', hidden: true, isDefault: true },
    { id: 'gpt-6-luna', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] },
    {
      id: 'gpt-6.3-astra', isDefault: true, defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Fast responses' },
        { reasoningEffort: 'persistent' },
        { reasoningEffort: 'low' }, null, {}, { reasoningEffort: 'default' },
      ],
    },
  ]);
  assert.deepEqual(result, {
    defaultId: 'gpt-6.3-astra',
    models: [
      { value: 'gpt-6-luna', effort: { values: [{ value: 'max' }] } },
      {
        value: 'gpt-6.3-astra',
        effort: {
          default: 'low',
          values: [{ value: 'low', description: 'Fast responses' }, { value: 'persistent' }],
        },
      },
    ],
  });
});

test('Codex distinguishes omitted effort metadata from no supported levels', () => {
  assert.deepEqual(parseCodexModelList([
    null, {}, { id: 'legacy' },
    { id: 'fixed', supportedReasoningEfforts: [], defaultReasoningEffort: 'low' },
  ]), {
    defaultId: 'legacy',
    models: [{ value: 'legacy' }, { value: 'fixed', effort: { values: [] } }],
  });
  assert.equal(parseCodexModelList([{ id: 'private', hidden: true }]), null);
  assert.equal(parseCodexModelList(null), null);
});

test('only offer Fast for an advertised priority tier or the legacy fast speed', () => {
  assert.deepEqual(parseCodexModelList([
    { id: 'astra', serviceTiers: [{ id: 'priority', name: 'Fast' }] },
    { id: 'older', additionalSpeedTiers: ['fast'] },
    { id: 'standard', serviceTiers: [], additionalSpeedTiers: ['fast'] },
  ])?.models, [
    { value: 'astra', serviceTiers: ['priority'] },
    { value: 'older', serviceTiers: ['priority'] },
    { value: 'standard' },
  ]);
});
