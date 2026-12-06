import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reviewOutcome } from '../scripts/lib/agent-outcome.mjs';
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
    error: Object.assign(new Error('Model output rejected: not JSON'), {
      name: 'InvalidReviewOutput',
      turns: 1,
      tokens: { input: 5, output: 2, cacheRead: 3, cacheWrite: 4 },
    }),
    costUsd: 0.25,
  });

const overBudget = ({ maxBudgetUsd, costUsd }) => {
  try {
    return reviewOutcome({
      result: { subtype: 'error_max_budget_usd', is_error: true, errors: [], total_cost_usd: costUsd },
      maxBudgetUsd,
      guardDenials: 0,
      secrets: [],
    });
  } catch (error) {
    return error;
  }
};

const exhausted = Object.assign(skipError('Anthropic API credit exhausted; AI gateway: key budget exhausted'), {
  failsCheck: false,
  costUsd: 0,
});

const budget = { kind: 'budget', text: 'budget of 1.75 USD reached' };
const budgetOf4 = { kind: 'budget', text: 'budget of 4.00 USD reached' };
const budgetOf3 = { kind: 'budget', text: 'budget of 3.00 USD reached' };
const budgetOf6 = { kind: 'budget', text: 'budget of 6.00 USD reached' };
const deadline = { kind: 'deadline', text: 'time limit of the review reached' };
const partLimit = { kind: 'parts', text: 'part limit of 2 reached' };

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
      label: 'starts the next part on the gateway once a part failed there',
      count: 2,
      maxBudgetUsd: 4,
      script: [
        { error: Object.assign(rejectedOutput(), { route: 'gateway' }) },
        { outcome: done({ costUsd: 0.5, route: 'gateway' }) },
      ],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 4 },
        { index: 2, route: 'gateway', maxBudgetUsd: 3.75 },
      ],
      results: [
        { index: 1, reviewed: false, reason: { kind: 'error', text: 'model output rejected' }, costUsd: 0.25 },
        { index: 2, reviewed: true, reason: null, costUsd: 0.5 },
      ],
      spent: 0.75,
      costComplete: true,
      failsCheck: true,
    },
    {
      label: 'starts no part with less than five minutes left before the deadline',
      count: 2,
      maxBudgetUsd: 4,
      script: [{ outcome: done({ costUsd: 0.5 }), minutesAfter: 36 }],
      calls: [{ index: 1, route: 'api', maxBudgetUsd: 4 }],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: false, reason: deadline, costUsd: null },
      ],
      spent: 0.5,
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
    {
      label: 'marks the parts over the part limit as not reviewed',
      count: 4,
      maxBudgetUsd: 8,
      maxParts: 2,
      script: [{ outcome: done({ costUsd: 0.5 }) }, { outcome: done({ costUsd: 0.5 }) }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 8 },
        { index: 2, route: 'api', maxBudgetUsd: 7.5 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 2, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 3, reviewed: false, reason: partLimit, costUsd: null },
        { index: 4, reviewed: false, reason: partLimit, costUsd: null },
      ],
      spent: 1,
      costComplete: true,
      failsCheck: false,
    },
    {
      label: 'gives each part at most the part budget',
      count: 2,
      maxBudgetUsd: 8,
      maxPartBudgetUsd: 2,
      script: [{ outcome: done({ costUsd: 0.5 }) }, { outcome: done({ costUsd: 0.5 }) }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 2 },
        { index: 2, route: 'api', maxBudgetUsd: 2 },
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
      label: 'gives a part the rest of the total when it is below the part budget',
      count: 3,
      maxBudgetUsd: 3,
      maxPartBudgetUsd: 2,
      script: [{ outcome: done({ costUsd: 1.5 }) }, { outcome: done({ costUsd: 1.25 }) }],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 2 },
        { index: 2, route: 'api', maxBudgetUsd: 1.5 },
      ],
      results: [
        { index: 1, reviewed: true, reason: null, costUsd: 1.5 },
        { index: 2, reviewed: true, reason: null, costUsd: 1.25 },
        { index: 3, reviewed: false, reason: budgetOf3, costUsd: null },
      ],
      spent: 2.75,
      costComplete: true,
      failsCheck: false,
    },
    {
      label: 'goes on after a part that reached the part budget, within the rest of the total',
      count: 4,
      maxBudgetUsd: 6,
      maxPartBudgetUsd: 2,
      script: [
        { error: overBudget({ maxBudgetUsd: 2, costUsd: 2.25 }) },
        { outcome: done({ costUsd: 1.5 }) },
        { outcome: done({ costUsd: 0.5 }) },
      ],
      calls: [
        { index: 1, route: 'api', maxBudgetUsd: 2 },
        { index: 2, route: 'api', maxBudgetUsd: 2 },
        { index: 3, route: 'api', maxBudgetUsd: 2 },
      ],
      results: [
        { index: 1, reviewed: false, reason: { kind: 'error', text: 'budget of 2.00 USD exceeded' }, costUsd: 2.25 },
        { index: 2, reviewed: true, reason: null, costUsd: 1.5 },
        { index: 3, reviewed: true, reason: null, costUsd: 0.5 },
        { index: 4, reviewed: false, reason: budgetOf6, costUsd: null },
      ],
      spent: 4.25,
      costComplete: true,
      failsCheck: false,
    },
  ];
  for (const row of cases) {
    const { label, count, maxBudgetUsd, script, calls, results, spent, costComplete, failsCheck, firstError } = row;
    const caps = {
      ...(row.maxParts === undefined ? {} : { maxParts: row.maxParts }),
      ...(row.maxPartBudgetUsd === undefined ? {} : { maxPartBudgetUsd: row.maxPartBudgetUsd }),
    };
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
        ...caps,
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
    maxPartBudgetUsd: 4,
    maxParts: 20,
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
      partLog:
        'Part 3/3: 77 B, 1 files, route API credit, model claude-sonnet-5-5, turns 2, tokens 1/1, cache read 0, cache write 0, cost 0.75 USD',
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 1, parts reviewed 3/3, turns 6, tokens 3/3, cache read 0, cache write 0, cost 1.50 USD, tool denials 0',
      exitCode: 0,
    },
    {
      label: 'publishes the parts reviewed before a failing part and fails the check',
      script: [{ outcome: firstPart }, { error: apiSkipError({ status: 400, message: 'bad request', secrets: [] }) }],
      calls: 2,
      published: ['a/x.ts:1', 'a/x.ts:2'],
      notReviewed:
        '- Part 2 ("b", files: 1): Anthropic API rejected the request (400)\n- Part 3 ("c", files: 1): Anthropic API rejected the request (400)',
      partLog: 'Part 2/3: not reviewed: Anthropic API rejected the request (400), cost unknown; API response: bad request',
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 0, parts reviewed 1/3, turns 2, tokens 1/1, cache read 0, cache write 0, cost at least 0.50 USD, tool denials 0',
      exitCode: 1,
    },
    {
      label: 'publishes the other parts around a rejected answer and fails the check',
      script: [{ outcome: firstPart }, { error: rejectedOutput() }, { outcome: done({ costUsd: 0.75 }) }],
      calls: 3,
      published: ['a/x.ts:1', 'a/x.ts:2'],
      notReviewed: '- Part 2 ("b", files: 1): model output rejected',
      partLog:
        'Part 2/3: not reviewed: model output rejected, turns 1, tokens 5/2, cache read 3, cache write 4, cost 0.25 USD; InvalidReviewOutput: Model output rejected: not JSON',
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 0, parts reviewed 2/3, turns 5, tokens 7/4, cache read 3, cache write 4, cost 1.50 USD, tool denials 0',
      exitCode: 1,
    },
    {
      label: 'fails the check with a skip comment when a local failure leaves no part reviewed',
      script: [{ error: timedOut() }],
      calls: 1,
      published: null,
      notReviewed: 'Claude review skipped: timed out after 15 min; parts reviewed: 0 of 3.',
      partLog: 'Part 1/3: not reviewed: timed out after 15 min, cost unknown',
      result: 'Claude review skipped: timed out after 15 min; parts reviewed: 0 of 3',
      exitCode: 1,
    },
    {
      label: 'lists every part in the skip comment when each part is over its budget, without a red check',
      caps: { maxPartBudgetUsd: 1.5 },
      script: [
        { error: overBudget({ maxBudgetUsd: 1.5, costUsd: 1.75 }) },
        { error: overBudget({ maxBudgetUsd: 1.5, costUsd: 1.75 }) },
      ],
      calls: 2,
      published: null,
      notReviewed:
        '**Not reviewed:**\n- Part 1 ("a", files: 1): budget of 1.50 USD exceeded\n- Part 2 ("b", files: 1): budget of 1.50 USD exceeded\n- Part 3 ("c", files: 1): budget of 4.00 USD reached',
      partLog: 'Part 3/3: not reviewed: budget of 4.00 USD reached',
      result: 'Claude review skipped: budget of 1.50 USD exceeded; parts reviewed: 0 of 3',
      exitCode: 0,
    },
    {
      label: 'lists the oversize files in the skip comment when every file is over max-diff-bytes',
      caps: { maxDiffBytes: 10 },
      script: [],
      calls: 0,
      published: null,
      notReviewed:
        '**Skipped files:** files larger than max-diff-bytes, not reviewed: 3 ("a/x.ts", "b/y.ts", "c/z.ts").',
      partLog:
        'Review of PR #7: chunked, parts 0, diff 231 B, too large files 3, rubric from base, language en, max parts 20, part budget 4.00 USD',
      result: 'Claude review skipped: every file is larger than max-diff-bytes',
      exitCode: 0,
    },
    {
      label: 'lists the parts over the part limit as not reviewed',
      caps: { maxParts: 1 },
      script: [{ outcome: firstPart }],
      calls: 1,
      published: ['a/x.ts:1', 'a/x.ts:2'],
      notReviewed:
        '- Part 2 ("b", files: 1): part limit of 1 reached\n- Part 3 ("c", files: 1): part limit of 1 reached',
      partLog: 'Part 2/3: not reviewed: part limit of 1 reached',
      result:
        'Result: 2 comments, publish variant 0, outside the diff 0, outside the part 0, parts reviewed 1/3, turns 2, tokens 1/1, cache read 0, cache write 0, cost 0.50 USD, tool denials 0',
      exitCode: 0,
    },
  ];
  for (const { label, caps, script, calls, published, notReviewed, partLog, result, exitCode } of cases) {
    it(`reviews the parts in order through the agent: ${label}`, async () => {
      const prompts = [];
      const runAgent = async ({ prompt }) => {
        prompts.push(prompt);
        const step = script[prompts.length - 1];
        if (step.error) throw step.error;
        return step.outcome;
      };
      const reviews = [];
      const posted = [];
      const lines = [];
      const github = {
        postReview: async (review) => reviews.push(review),
        listComments: async () => [],
        postComment: async (body) => posted.push(body),
      };
      const run = () =>
        reviewInParts({
          config: { ...config, ...caps },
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
      assert.equal(reviews.length, published ? 1 : 0);
      if (published) {
        assert.deepEqual(reviews[0].comments.map(({ path, line }) => `${path}:${line}`), published);
        assert.equal(reviews[0].body.includes('**Not reviewed:**'), notReviewed !== null);
      }
      if (notReviewed) assert.ok([...reviews.map(({ body }) => body), ...posted].some((body) => body.includes(notReviewed)));
      assert.ok(lines.includes(partLog), lines.join('\n'));
      assert.ok(lines.includes(result), lines.join('\n'));
    });
  }
});
