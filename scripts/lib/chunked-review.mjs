import { runAgentReview } from './agent.mjs';
import { buildChunkedReviewBody, buildChunkedShortBody } from './chunked-body.mjs';
import { mergePartComments, splitDiffIntoParts } from './chunks.mjs';
import { skipError } from './failure.mjs';
import { MESSAGES } from './messages.mjs';
import { buildPrompt, systemPromptFor } from './prompt.mjs';
import { publishReview } from './publish.mjs';
import { cleanReview, toInlineComment } from './review-body.mjs';
import { runRoutedReview } from './routes.mjs';
import { sanitizeMarkdown } from './sanitize.mjs';

const CHUNKED_DEADLINE_MS = 40 * 60_000;

const usd = (amount) => `${amount.toFixed(2)} USD`;

const knownCost = (value) => (typeof value === 'number' && value > 0 ? value : null);

const isLocalError = (error) => error?.partLocal === true || error?.name === 'InvalidReviewOutput';

const gateBefore = ({ isFirst, remaining, maxKnownPartCost, costComplete, maxBudgetUsd, deadlineAt, now }) => {
  if (now() >= deadlineAt) return { kind: 'deadline', text: MESSAGES.en.deadlineReason };
  if (!costComplete || remaining <= 0 || (!isFirst && remaining < maxKnownPartCost)) {
    return { kind: 'budget', text: MESSAGES.en.budgetReason(usd(maxBudgetUsd)) };
  }
  return null;
};

export const runParts = async ({
  parts,
  startRoute,
  maxBudgetUsd,
  deadlineAt,
  now = Date.now,
  reviewPart,
  onResult = () => {},
}) => {
  const results = [];
  let route = startRoute;
  let spent = 0;
  let charged = 0;
  let maxKnownPartCost = 0;
  let costComplete = true;
  let failsCheck = false;
  let stop = null;
  let stopError = null;
  let firstLocalError = null;
  const record = ({ part, outcome = null, reason = null, costUsd = null }) => {
    const result = { part, outcome, reason, costUsd };
    results.push(result);
    onResult(result);
  };
  const charge = ({ value, allowance }) => {
    const cost = knownCost(value);
    if (cost === null) {
      costComplete = false;
      charged += allowance;
      return null;
    }
    spent += cost;
    charged += cost;
    maxKnownPartCost = Math.max(maxKnownPartCost, cost);
    return cost;
  };
  for (const [position, part] of parts.entries()) {
    const remaining = maxBudgetUsd - charged;
    stop ??= gateBefore({
      isFirst: position === 0,
      remaining,
      maxKnownPartCost,
      costComplete,
      maxBudgetUsd,
      deadlineAt,
      now,
    });
    if (stop) {
      record({ part, reason: stop });
      continue;
    }
    try {
      const outcome = await reviewPart({ part, route, maxBudgetUsd: remaining });
      route = outcome.route;
      record({ part, outcome, costUsd: charge({ value: outcome.costUsd, allowance: remaining }) });
    } catch (error) {
      const costUsd = charge({ value: error?.costUsd, allowance: remaining });
      if (isLocalError(error)) {
        firstLocalError ??= error;
        failsCheck = true;
        record({ part, reason: { kind: 'error', text: error.skipReason ?? 'model output rejected' }, costUsd });
        continue;
      }
      stop = { kind: 'error', text: error?.skipReason ?? 'review failed' };
      failsCheck ||= error?.skipReason ? error.failsCheck === true : true;
      stopError = error;
      record({ part, reason: stop, costUsd });
    }
  }
  return { results, spent, costComplete, failsCheck, firstError: stopError ?? firstLocalError };
};

const partLogLine = ({ result: { part, outcome, reason, costUsd }, count }) => {
  const label = `Part ${part.index}/${count}`;
  if (!outcome) return `${label}: not reviewed: ${reason.text}`;
  const { route, model, turns, tokens } = outcome;
  const cost = costUsd === null ? 'cost unknown' : `cost ${usd(costUsd)}`;
  return `${label}: ${part.bytes} B, ${part.files.length} files, route ${MESSAGES.en.routes[route]}, model ${model}, turns ${turns}, tokens ${tokens.input}/${tokens.output}, cache read ${tokens.cacheRead}, cache write ${tokens.cacheWrite}, ${cost}`;
};

const reasonText = ({ reason, maxBudgetUsd, language }) => {
  if (reason.kind === 'budget') return MESSAGES[language].budgetReason(usd(maxBudgetUsd));
  if (reason.kind === 'deadline') return MESSAGES[language].deadlineReason;
  return reason.text;
};

const cleanSummary = ({ summary, secrets, language }) =>
  cleanReview({ review: { summary, comments: [] }, secrets, language }).summary;

const bodyParts = ({ results, maxBudgetUsd, secrets, language }) =>
  results.map(({ part, outcome, reason, costUsd }) => ({
    index: part.index,
    directories: part.directories,
    fileCount: part.files.length,
    costUsd,
    ...(outcome
      ? { summary: cleanSummary({ summary: outcome.review.summary, secrets, language }) }
      : { reason: reasonText({ reason, maxBudgetUsd, language }) }),
  }));

const sumUsage = (outcomes) =>
  outcomes.reduce(
    (total, { turns, tokens, denials }) => ({
      turns: total.turns + turns,
      tokens: { input: total.tokens.input + tokens.input, output: total.tokens.output + tokens.output },
      denials: total.denials + denials,
    }),
    { turns: 0, tokens: { input: 0, output: 0 }, denials: 0 },
  );

const chunkedAttempts = ({ headSha, comments, bodyInput }) => {
  const inline = comments.map((comment) => toInlineComment({ ...comment, language: bodyInput.language }));
  return [
    { commitId: headSha, body: buildChunkedReviewBody(bodyInput), comments: inline },
    ...(inline.length > 0
      ? [
          {
            commitId: headSha,
            body: buildChunkedReviewBody({ ...bodyInput, fallbackComments: comments }),
            comments: [],
          },
        ]
      : []),
    { body: buildChunkedShortBody(bodyInput), comments: [] },
  ];
};

const nothingReviewed = ({ parts, run }) => {
  if (run.firstError) return run.firstError;
  if (parts.length === 0) return skipError('every file is larger than max-diff-bytes');
  return skipError(run.results[0].reason.text);
};

export const reviewInParts = async ({
  config,
  github,
  secrets,
  route,
  pullRequest,
  headSha,
  fullDiff,
  rubric,
  language,
  split,
  log,
  now = Date.now,
  runAgent = runAgentReview,
}) => {
  const { parts, tooLarge } = split ?? splitDiffIntoParts({ diff: fullDiff, maxBytes: config.maxDiffBytes });
  const deadlineAt = now() + CHUNKED_DEADLINE_MS;
  log(
    `Review of PR #${config.prNumber}: chunked, parts ${parts.length}, diff ${Buffer.byteLength(fullDiff)} B, too large files ${tooLarge.length}, rubric from ${rubric.source}, language ${language}`,
  );
  const reviewPart = ({ part, route: partRoute, maxBudgetUsd }) => {
    const prompt = buildPrompt({
      title: pullRequest.title,
      description: pullRequest.body,
      rubric: rubric.text,
      diff: part.diff,
      omittedFiles: [],
      maxComments: config.maxComments,
      part: { index: part.index, count: parts.length },
    });
    return runRoutedReview({
      route: partRoute,
      config,
      log,
      deadlineAt,
      now,
      attempt: ({ route: used, model, timeoutMs }) =>
        runAgent({
          model,
          route: used,
          timeoutMs,
          gatewayKey: config.gatewayKey,
          maxBudgetUsd,
          secrets,
          cwd: config.repoDir,
          systemPrompt: systemPromptFor(language),
          prompt,
        }),
    });
  };
  const run = await runParts({
    parts,
    startRoute: route,
    maxBudgetUsd: config.maxBudgetUsd,
    deadlineAt,
    now,
    reviewPart,
    onResult: (result) => log(partLogLine({ result, count: parts.length })),
  });
  const reviewed = run.results.filter(({ outcome }) => outcome);
  if (reviewed.length === 0) throw nothingReviewed({ parts, run });
  const merged = mergePartComments({
    partResults: reviewed.map(({ part, outcome }) => ({ part, comments: outcome.review.comments })),
    fullDiff,
    maxComments: config.maxComments,
  });
  const comments = cleanReview({ review: { summary: '', comments: merged.comments }, secrets, language }).comments.map(
    (comment) => ({ ...comment, body: sanitizeMarkdown({ text: comment.body, language }) }),
  );
  const outcomes = reviewed.map(({ outcome }) => outcome);
  const usage = sumUsage(outcomes);
  const bodyInput = {
    parts: bodyParts({ results: run.results, maxBudgetUsd: config.maxBudgetUsd, secrets, language }),
    tooLarge,
    droppedOverCap: merged.droppedOverCap,
    routes: outcomes.map((outcome) => outcome.route),
    model: [...new Set(outcomes.map((outcome) => outcome.model))].join(' + '),
    turns: usage.turns,
    tokens: usage.tokens,
    totalCostUsd: run.spent,
    costComplete: run.costComplete,
    language,
  };
  const used = await publishReview({ github, attempts: chunkedAttempts({ headSha, comments, bodyInput }) });
  const total = `${run.costComplete ? '' : 'at least '}${usd(run.spent)}`;
  log(
    `Result: ${comments.length} comments, publish variant ${used}, outside the diff ${merged.droppedOutsideDiff}, outside the part ${merged.droppedOutsidePart}, parts reviewed ${reviewed.length}/${parts.length}, cost ${total}, tool denials ${usage.denials}`,
  );
  if (run.failsCheck) {
    throw new Error(`Review published for ${reviewed.length} of ${parts.length} parts; a part failed`);
  }
};
