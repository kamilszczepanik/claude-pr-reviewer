import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reviewOutcome } from '../scripts/lib/agent-outcome.mjs';

const REPO_SECRET = 'tajny-klucz-repo-123';

describe('reviewOutcome', () => {
  const outcomeOf = (input) => {
    try {
      return { returned: reviewOutcome({ ...input, secrets: [REPO_SECRET] }) };
    } catch ({ message, skipReason, failsCheck, skipDetail, costUsd, tokens, partLocal }) {
      return { thrown: { message, skipReason, failsCheck, skipDetail, costUsd, tokens, partLocal } };
    }
  };
  const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const USAGE = {
    'claude-sonnet-5-5': {
      inputTokens: 10,
      outputTokens: 20,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 4000,
    },
    'claude-haiku-5-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 30, cacheCreationInputTokens: 400 },
  };
  const USAGE_TOKENS = { input: 4741, output: 22, cacheRead: 330, cacheWrite: 4400 };
  const unpriced = { costUsd: 0, tokens: NO_TOKENS, partLocal: undefined };
  const skipped = (reason, extra = unpriced) => ({
    message: reason,
    skipReason: reason,
    failsCheck: undefined,
    skipDetail: undefined,
    ...extra,
  });
  const cases = [
    {
      label: 'the turn limit',
      input: {
        result: {
          subtype: 'error_max_turns',
          is_error: true,
          errors: [],
          num_turns: 20,
          modelUsage: USAGE,
          total_cost_usd: 0.42,
        },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: skipped('turn limit of 20 exhausted', { costUsd: 0.42, tokens: USAGE_TOKENS, partLocal: true }),
      },
    },
    {
      label: 'the budget',
      input: {
        result: { subtype: 'error_max_budget_usd', is_error: true, errors: [], total_cost_usd: 2.03 },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: skipped('budget of 2.00 USD exceeded', { costUsd: 2.03, tokens: NO_TOKENS, partLocal: undefined }),
      },
    },
    {
      label: 'an unexplained API rejection',
      input: {
        result: {
          subtype: 'success',
          is_error: true,
          api_error_status: 400,
          result: 'API Error: 400 prompt is too long',
        },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: {
          message: 'Anthropic API rejected the request (400)',
          skipReason: 'Anthropic API rejected the request (400)',
          failsCheck: true,
          skipDetail: 'API Error: 400 prompt is too long',
          ...unpriced,
        },
      },
    },
    {
      label: 'an exhausted gateway key budget',
      input: {
        route: 'gateway',
        result: { subtype: 'success', is_error: true, api_error_status: 402, result: 'quota_for_entity_exceeded' },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: {
          message: 'AI gateway key budget exhausted',
          skipReason: 'AI gateway key budget exhausted',
          failsCheck: false,
          skipDetail: 'quota_for_entity_exceeded',
          ...unpriced,
        },
      },
    },
    {
      label: 'an execution error',
      input: {
        result: { subtype: 'error_during_execution', is_error: true, errors: [`boom ${REPO_SECRET}`, 'again'] },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: {
          message: 'Review interrupted: error_during_execution; API response: boom [redacted] again',
          skipReason: undefined,
          failsCheck: undefined,
          skipDetail: undefined,
          ...unpriced,
        },
      },
    },
    {
      label: 'an API error the classifier does not know',
      input: {
        result: { subtype: 'success', is_error: true, api_error_status: null, result: 'Invalid API key\n  · Fix it' },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: {
          message: 'Review interrupted: success; API response: Invalid API key · Fix it',
          skipReason: undefined,
          failsCheck: undefined,
          skipDetail: undefined,
          ...unpriced,
        },
      },
    },
    {
      label: 'a rejected model answer',
      input: {
        result: {
          subtype: 'success',
          is_error: false,
          structured_output: { summary: '' },
          num_turns: 4,
          modelUsage: USAGE,
          total_cost_usd: 0.31,
        },
        maxBudgetUsd: 2,
        guardDenials: 0,
      },
      outcome: {
        thrown: {
          message: 'Model output rejected: does not match the schema (2 errors)',
          skipReason: undefined,
          failsCheck: undefined,
          skipDetail: undefined,
          costUsd: 0.31,
          tokens: USAGE_TOKENS,
          partLocal: true,
        },
      },
    },
    {
      label: 'a finished review',
      input: {
        result: {
          subtype: 'success',
          is_error: false,
          structured_output: { summary: 'ok', comments: [] },
          num_turns: 3,
          modelUsage: {},
          total_cost_usd: 0.1,
          permission_denials: [],
        },
        maxBudgetUsd: 2,
        guardDenials: 1,
      },
      outcome: {
        returned: {
          review: { summary: 'ok', comments: [] },
          turns: 3,
          tokens: NO_TOKENS,
          costUsd: 0.1,
          denials: 1,
        },
      },
    },
  ];
  for (const { label, input, outcome } of cases) {
    it(`maps the SDK result to a review or a skip: ${label}`, () => {
      assert.deepEqual(outcomeOf(input), outcome);
    });
  }
});
