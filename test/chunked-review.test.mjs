import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reviewInParts, runParts } from '../scripts/lib/chunked-review.mjs';
import { apiSkipError, skipError } from '../scripts/lib/failure.mjs';
import { settleReview } from '../scripts/lib/publish.mjs';

const MINUTE = 60_000;

const partsOf = (count) =>
  Array.from({ length: count }, (_, position) => ({ index: position + 1, files: [], bytes: 0, diff: '' }));

const done = ({ costUsd, route = 'api', comments = [] }) => ({
  review: { summary: 'ok', comments },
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
const budgetOf4 = { kind: 'budget', text: 'budget of 4.00 USD reached' };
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
      label: 'marks a rejected answer of known cost, goes on and fails the check',
      count: 3,
      maxBudgetUsd: 4,
      script: [
        { error: rejectedOutput() },
        { outcome: done({ costUsd: 0.5 }) },
        { outcome: done({ costUsd: 0.25 }) },
      ],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'api', maxBudgetUsd: 3.75 },
        { index: 3, route: 'api', maxBudgetUsd: 3.25 },
      ],
      results: [
        { index: 1, reviewed: false, reason: { kind: 'error', text: 'model output rejected' }, costUsd: 0.25 },
        { index: 2, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 3, reviewed: true, reason: null, costUsd: 0.25 },
      ],
      spent: 1,
      costComplete: true,
      failsCheck: true,
    },
    {
      label: 'charges a timed out part of unknown cost at its whole allowance and starts no more parts',
      count: 3,
      maxBudgetUsd: 4,
      script: [{ outcome: done({ costUsd: 0.5 }) }, { error: timedOut() }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'api', maxBudgetUsd: 3.5 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: false, reason: { kind: 'error', text: 'timed out after 15 min' }, costUsd: null },
        { index: 3, reviewed: false, reason: budgetOf4, costUsd: null },
      ],
      spent: 0.5,
      costComplete: false,
      failsCheck: true,
    },
    {
      label: 'stops after a reviewed part of unknown cost',
      count: 2,
      maxBudgetUsd: 4,
      script: [{ outcome: done({ costUsd: 0 }) }],
      calls: [{ index: 1, route: 'api', maxBudgetUsd: 4 }],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: null },
        { index: 2, reviewed: false, reason: budgetOf4, costUsd: null },
      ],
      spent: 0,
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

describe('reviewInParts', () => {
  const PATHS = ['a/x.ts', 'b/y.ts', 'c/z.ts'];
  const fileDiff = (path) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -0,0 +1,2 @@', '+a', '+b', ''].join('\n');
  const comment = ({ path, line, severity }) => ({ path, line, severity, body: `${severity} ${path}` });
  const config = {
    prNumber: 7,
    maxDiffBytes: Buffer.byteLength(fileDiff(PATHS[0])) + 10,
    maxComments: 2,
    maxBudgetUsd: 4,
    model: 'claude-sonnet-5-5',
    gatewayModel: 'anthropic/claude-sonnet-5.5',
    gatewayKey: null,
    repoDir: '/repo',
  };
  const firstPart = done({
    costUsd: 0.5,
    comments: [
      comment({ path: 'a/x.ts', line: 1, severity: 'high' }),
      comment({ path: 'a/x.ts', line: 2, severity: 'low' }),
    ],
  });
  const cases = [
    {
      label: 'publishes the merged comments of every part once under one cap',
      script: [
        { outcome: firstPart },
        {
          outcome: done({
            costUsd: 0.25,
            comments: [
              comment({ path: 'b/y.ts', line: 1, severity: 'critical' }),
              comment({ path: 'a/x.ts', line: 2, severity: 'medium' }),
            ],
          }),
        },
        { outcome: done({ costUsd: 0.75 }) },
      ],
      calls: 3,
      published: ['b/y.ts:1', 'a/x.ts:1'],
      notReviewed: null,
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 1, parts reviewed 3/3, cost 1.50 USD, tool denials 0',
      exitCode: 0,
    },
    {
      label: 'publishes the parts reviewed before a failing part and fails the check',
      script: [{ outcome: firstPart }, { error: apiSkipError({ status: 400, message: 'bad request', secrets: [] }) }],
      calls: 2,
      published: ['a/x.ts:1', 'a/x.ts:2'],
      notReviewed:
        '- Part 2 ("b", 1 files): Anthropic API rejected the request (400)\n- Part 3 ("c", 1 files): Anthropic API rejected the request (400)',
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 0, parts reviewed 1/3, cost at least 0.50 USD, tool denials 0',
      exitCode: 1,
    },
    {
      label: 'publishes the other parts around a rejected answer and fails the check',
      script: [{ outcome: firstPart }, { error: rejectedOutput() }, { outcome: done({ costUsd: 0.75 }) }],
      calls: 3,
      published: ['a/x.ts:1', 'a/x.ts:2'],
      notReviewed: '- Part 2 ("b", 1 files): model output rejected',
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 0, parts reviewed 2/3, cost 1.50 USD, tool denials 0',
      exitCode: 1,
    },
  ];
  for (const { label, script, calls, published, notReviewed, result, exitCode } of cases) {
    it(`reviews the parts in order through the agent: ${label}`, async () => {
      const prompts = [];
      const runAgent = async ({ prompt }) => {
        prompts.push(prompt);
        const step = script[prompts.length - 1];
        if (step.error) throw step.error;
        return step.outcome;
      };
      const reviews = [];
      const lines = [];
      const github = { postReview: async (review) => reviews.push(review) };
      const run = () =>
        reviewInParts({
          config,
          github,
          secrets: [],
          route: 'api',
          pullRequest: { title: 'T', body: 'B' },
          headSha: 'abc',
          fullDiff: PATHS.map(fileDiff).join(''),
          rubric: { text: '', source: 'base' },
          language: 'en',
          log: (line) => lines.push(line),
          runAgent,
        });
      assert.equal(await settleReview({ run, github, log: (line) => lines.push(line) }), exitCode);
      assert.equal(prompts.length, calls);
      prompts.forEach((prompt, position) => {
        assert.ok(prompt.includes(`reviewed in 3 parts; the diff below is part ${position + 1}.`));
        assert.deepEqual(PATHS.filter((path) => prompt.includes(path)), [PATHS[position]]);
      });
      assert.equal(reviews.length, 1);
      assert.deepEqual(reviews[0].comments.map(({ path, line }) => `${path}:${line}`), published);
      assert.equal(reviews[0].body.includes('**Not reviewed:**'), notReviewed !== null);
      if (notReviewed) assert.ok(reviews[0].body.includes(notReviewed));
      assert.ok(lines.includes(result));
    });
  }
});
