import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runParts } from '../scripts/lib/chunked-review.mjs';
import { skipError } from '../scripts/lib/failure.mjs';

const MINUTE = 60_000;

const partsOf = (count) =>
  Array.from({ length: count }, (_, position) => ({ index: position + 1, files: [], bytes: 0, diff: '' }));

const done = ({ costUsd, route = 'api' }) => ({
  review: { summary: 'ok', comments: [] },
  turns: 2,
  tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  costUsd,
  route,
  model: 'claude-sonnet-5-5',
  denials: 0,
});

const withCost = ({ error, costUsd }) => Object.assign(error, { costUsd });

const timedOut = () =>
  withCost({ error: Object.assign(skipError('timed out after 15 min'), { partLocal: true }), costUsd: 0 });

const rejectedOutput = () =>
  withCost({
    error: Object.assign(new Error('Model output rejected: not JSON'), { name: 'InvalidReviewOutput' }),
    costUsd: 0.25,
  });

const exhausted = Object.assign(skipError('Anthropic API credit exhausted; AI gateway: key budget exhausted'), {
  failsCheck: false,
  costUsd: 0,
});

const budget = { kind: 'budget', text: 'budget of 1.75 USD reached' };
const deadline = { kind: 'deadline', text: 'time limit of the review reached' };

describe('runParts', () => {
  const cases = [
    {
      label: 'reviews every part in order, each with the rest of the budget',
      count: 3,
      maxBudgetUsd: 4,
      script: [
        { outcome: done({ costUsd: 0.5 }) },
        { outcome: done({ costUsd: 0.25 }) },
        { outcome: done({ costUsd: 0.75 }) },
      ],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'api', maxBudgetUsd: 3.5 },
        { index: 3, route: 'api', maxBudgetUsd: 3.25 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: true, reason: null, costUsd: 0.25 },
        { index: 3, reviewed: true, reason: null, costUsd: 0.75 },
      ],
      spent: 1.5,
      costComplete: true,
      failsCheck: false,
    },
    {
      label: 'stops before a part the rest of the budget cannot cover',
      count: 4,
      maxBudgetUsd: 1.75,
      script: [{ outcome: done({ costUsd: 0.5 }) }, { outcome: done({ costUsd: 0.75 }) }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 1.75 },
        { index: 2, route: 'api', maxBudgetUsd: 1.25 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: true, reason: null, costUsd: 0.75 },
        { index: 3, reviewed: false, reason: budget, costUsd: null },
        { index: 4, reviewed: false, reason: budget, costUsd: null },
      ],
      spent: 1.25,
      costComplete: true,
      failsCheck: false,
    },
    {
      label: 'marks a timed out part and a rejected answer and goes on',
      count: 3,
      maxBudgetUsd: 4,
      script: [{ error: timedOut() }, { error: rejectedOutput() }, { outcome: done({ costUsd: 0.5 }) }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'api', maxBudgetUsd: 4 },
        { index: 3, route: 'api', maxBudgetUsd: 3.75 },
      ],
      results: [
        { index: 1, reviewed: false, reason: { kind: 'error', text: 'timed out after 15 min' }, costUsd: null },
        { index: 2, reviewed: false, reason: { kind: 'error', text: 'model output rejected' }, costUsd: 0.25 },
        { index: 3, reviewed: true, reason: null, costUsd: 0.5 },
      ],
      spent: 0.75,
      costComplete: false,
      failsCheck: false,
    },
    {
      label: 'stops on a key exhausted on both routes and marks the rest with its reason',
      count: 3,
      maxBudgetUsd: 4,
      script: [{ outcome: done({ costUsd: 0.5 }) }, { error: exhausted }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'api', maxBudgetUsd: 3.5 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: false, reason: { kind: 'error', text: exhausted.skipReason }, costUsd: null },
        { index: 3, reviewed: false, reason: { kind: 'error', text: exhausted.skipReason }, costUsd: null },
      ],
      spent: 0.5,
      costComplete: false,
      failsCheck: false,
      firstError: exhausted,
    },
    {
      label: 'starts the next part on the gateway once a part moved there',
      count: 2,
      maxBudgetUsd: 4,
      script: [
        { outcome: done({ costUsd: 0.5, route: 'gateway' }) },
        { outcome: done({ costUsd: 0.5, route: 'gateway' }) },
      ],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'gateway', maxBudgetUsd: 3.5 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: true, reason: null, costUsd: 0.5 },
      ],
      spent: 1,
      costComplete: true,
      failsCheck: false,
    },
    {
      label: 'marks the parts after the deadline of the whole review',
      count: 3,
      maxBudgetUsd: 4,
      script: [{ outcome: done({ costUsd: 0.5 }), minutesAfter: 41 }],
      calls: [{ index: 1, route: 'api', maxBudgetUsd: 4 }],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: false, reason: deadline, costUsd: null },
        { index: 3, reviewed: false, reason: deadline, costUsd: null },
      ],
      spent: 0.5,
      costComplete: true,
      failsCheck: false,
    },
  ];
  for (const row of cases) {
    const { label, count, maxBudgetUsd, script, calls, results, spent, costComplete, failsCheck, firstError } = row;
    it(`runs the parts one by one within the budget and the deadline: ${label}`, async () => {
      const seen = [];
      let clock = 0;
      const reviewPart = async ({ part, route, maxBudgetUsd: remaining }) => {
        seen.push({ index: part.index, route, maxBudgetUsd: remaining });
        const step = script[part.index - 1];
        if (step.minutesAfter) clock = step.minutesAfter * MINUTE;
        if (step.error) throw step.error;
        return step.outcome;
      };
      const run = await runParts({
        parts: partsOf(count),
        startRoute: 'api',
        maxBudgetUsd,
        deadlineAt: 40 * MINUTE,
        now: () => clock,
        reviewPart,
      });
      assert.deepEqual(seen, calls);
      assert.deepEqual(
        run.results.map(({ part, outcome, reason, costUsd }) => ({
          index: part.index,
          reviewed: outcome !== null,
          reason,
          costUsd,
        })),
        results,
      );
      assert.deepEqual(
        { spent: run.spent, costComplete: run.costComplete, failsCheck: run.failsCheck },
        { spent, costComplete, failsCheck },
      );
      if (firstError) assert.equal(run.firstError, firstError);
    });
  }
});
