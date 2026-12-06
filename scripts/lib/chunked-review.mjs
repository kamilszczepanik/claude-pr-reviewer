import { runAgentReview } from './agent.mjs';
import { buildChunkedReviewBody, buildChunkedShortBody, buildNotReviewedNote } from './chunked-body.mjs';
import { mergePartComments, splitDiffIntoParts } from './chunks.mjs';
import { MAX_LOG_CHARS } from './config.mjs';
import { knownCost, usd } from './cost.mjs';
import { skipError } from './failure.mjs';
import { MESSAGES } from './messages.mjs';
import { buildPrompt, systemPromptFor } from './prompt.mjs';
import { errorCause, publishReview } from './publish.mjs';
import { cleanReview, MAX_SUMMARY_CHARS, reviewAttempts } from './review-body.mjs';
import { runRoutedReview } from './routes.mjs';
import { cleanModelText } from './sanitize.mjs';

const MINUTE_MS = 60_000;
const CHUNKED_DEADLINE_MS = 40 * MINUTE_MS;
const MIN_PART_TIME_MS = 5 * MINUTE_MS;

const isLocalError = (error) => error?.partLocal === true || error?.name === 'InvalidReviewOutput';

const gateBefore = ({ isFirst, remaining, maxKnownPartCost, costComplete, maxBudgetUsd, deadlineAt, now }) => {
  if (deadlineAt - now() < MIN_PART_TIME_MS) return { kind: 'deadline', text: MESSAGES.en.deadlineReason };
  if (!costComplete || remaining <= 0 || (!isFirst && remaining < maxKnownPartCost)) {
    return { kind: 'budget', text: MESSAGES.en.budgetReason(usd(maxBudgetUsd)) };
  }
  return null;
};

export const runParts = async ({
  parts,
  startRoute,
  maxBudgetUsd,
  maxParts = Infinity,
  maxPartBudgetUsd = Infinity,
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
  const record = ({ part, outcome = null, reason = null, costUsd = null, error = null }) => {
    const result = { part, outcome, reason, costUsd, error };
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
    if (position >= maxParts) {
      record({ part, reason: { kind: 'parts', text: MESSAGES.en.partsReason(maxParts) } });
      continue;
    }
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
    const allowance = Math.min(remaining, maxPartBudgetUsd);
    try {
      const outcome = await reviewPart({ part, route, maxBudgetUsd: allowance });
      route = outcome.route;
      record({ part, outcome, costUsd: charge({ value: outcome.costUsd, allowance: remaining }) });
    } catch (error) {
      route = error?.route ?? route;
      const costUsd = charge({ value: error?.costUsd, allowance: remaining });
      if (error?.overBudget === true && allowance < remaining) {
        record({ part, reason: { kind: 'error', text: error.skipReason }, costUsd, error });
        continue;
      }
      if (isLocalError(error)) {
        firstLocalError ??= error;
        failsCheck = true;
        record({ part, reason: { kind: 'error', text: error.skipReason ?? 'model output rejected' }, costUsd, error });
        continue;
      }
      stop = { kind: 'error', text: error?.skipReason ?? 'review failed' };
      failsCheck ||= error?.skipReason ? error.failsCheck === true : true;
      stopError = error;
      record({ part, reason: stop, costUsd, error });
    }
  }
  return { results, spent, costComplete, failsCheck, firstError: stopError ?? firstLocalError };
};

const usageText = ({ turns, tokens }) =>
  `turns ${turns}, tokens ${tokens.input}/${tokens.output}, cache read ${tokens.cacheRead}, cache write ${tokens.cacheWrite}`;

const costText = (costUsd) => (costUsd === null ? 'cost unknown' : `cost ${usd(costUsd)}`);

const failureCause = ({ error, secrets }) => {
  if (!error.skipReason) return errorCause({ error, secrets });
  return error.skipDetail ? `API response: ${error.skipDetail}` : '';
};

const notReviewedLogLine = ({ label, reason, costUsd, error, secrets }) => {
  if (!error) return `${label}: not reviewed: ${reason.text}`;
  const usage = error.tokens ? `, ${usageText({ turns: error.turns ?? 0, tokens: error.tokens })}` : '';
  const cause = failureCause({ error, secrets });
  return `${label}: not reviewed: ${reason.text}${usage}, ${costText(costUsd)}${cause ? `; ${cause}` : ''}`.slice(
    0,
    MAX_LOG_CHARS,
  );
};

const partLogLine = ({ result: { part, outcome, reason, costUsd, error }, count, secrets }) => {
  const label = `Part ${part.index}/${count}`;
  if (!outcome) return notReviewedLogLine({ label, reason, costUsd, error, secrets });
  const { route, model } = outcome;
  return `${label}: ${part.bytes} B, ${part.files.length} files, route ${MESSAGES.en.routes[route]}, model ${model}, ${usageText(outcome)}, ${costText(costUsd)}`;
};

const reasonText = ({ reason, maxBudgetUsd, maxParts, language }) => {
  if (reason.kind === 'budget') return MESSAGES[language].budgetReason(usd(maxBudgetUsd));
  if (reason.kind === 'parts') return MESSAGES[language].partsReason(maxParts);
  if (reason.kind === 'deadline') return MESSAGES[language].deadlineReason;
  return reason.text;
};

const cleanSummary = ({ summary, secrets, language }) =>
  cleanModelText({ text: summary, secrets, maxChars: MAX_SUMMARY_CHARS, language });

const bodyParts = ({ results, maxBudgetUsd, maxParts, secrets, language }) =>
  results.map(({ part, outcome, reason, costUsd }) => ({
    index: part.index,
    directories: part.directories,
    fileCount: part.files.length,
    costUsd,
    ...(outcome
      ? { summary: cleanSummary({ summary: outcome.review.summary, secrets, language }) }
      : { reason: reasonText({ reason, maxBudgetUsd, maxParts, language }) }),
  }));

const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'];

const sumUsage = (results) =>
  results
    .map(({ outcome, error }) => outcome ?? error)
    .filter((usage) => usage?.tokens)
    .reduce(
      (total, { turns = 0, tokens, denials = 0 }) => ({
        turns: total.turns + turns,
        tokens: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, total.tokens[field] + (tokens[field] ?? 0)])),
        denials: total.denials + denials,
      }),
      { turns: 0, tokens: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, 0])), denials: 0 },
    );

const nothingReviewed = ({ parts, run, note }) => {
  if (parts.length === 0) {
    return Object.assign(skipError('every file is larger than max-diff-bytes'), { skipNote: note });
  }
  const first = (run.firstError && run.results.find(({ error }) => error === run.firstError)) ?? run.results[0];
  return Object.assign(skipError(`${first.reason.text}; parts reviewed: 0 of ${parts.length}`), {
    skipDetail: run.firstError?.skipDetail,
    skipNote: note,
    failsCheck: run.failsCheck,
  });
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
    `Review of PR #${config.prNumber}: chunked, parts ${parts.length}, diff ${Buffer.byteLength(fullDiff)} B, too large files ${tooLarge.length}, rubric from ${rubric.source}, language ${language}, max parts ${config.maxParts}, part budget ${usd(config.maxPartBudgetUsd)}`,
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
    maxParts: config.maxParts,
    maxPartBudgetUsd: config.maxPartBudgetUsd,
    deadlineAt,
    now,
    reviewPart,
    onResult: (result) => log(partLogLine({ result, count: parts.length, secrets })),
  });
  const reviewed = run.results.filter(({ outcome }) => outcome);
  const partsForBody = bodyParts({
    results: run.results,
    maxBudgetUsd: config.maxBudgetUsd,
    maxParts: config.maxParts,
    secrets,
    language,
  });
  if (reviewed.length === 0) {
    throw nothingReviewed({ parts, run, note: buildNotReviewedNote({ parts: partsForBody, tooLarge, language }) });
  }
  const merged = mergePartComments({
    partResults: reviewed.map(({ part, outcome }) => ({ part, comments: outcome.review.comments })),
    fullDiff,
    maxComments: config.maxComments,
  });
  const { comments } = cleanReview({ review: { summary: '', comments: merged.comments }, secrets, language });
  const outcomes = reviewed.map(({ outcome }) => outcome);
  const usage = sumUsage(run.results);
  const bodyInput = {
    parts: partsForBody,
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
  const attempts = reviewAttempts({
    headSha,
    comments,
    bodyInput,
    buildBody: buildChunkedReviewBody,
    buildShort: buildChunkedShortBody,
  });
  const used = await publishReview({ github, attempts });
  const total = `${run.costComplete ? '' : 'at least '}${usd(run.spent)}`;
  log(
    `Result: ${comments.length} comments, publish variant ${used}, outside the diff ${merged.droppedOutsideDiff}, outside the part ${merged.droppedOutsidePart}, parts reviewed ${reviewed.length}/${parts.length}, ${usageText(usage)}, cost ${total}, tool denials ${usage.denials}`,
  );
  if (run.failsCheck) {
    throw new Error(`Review published for ${reviewed.length} of ${parts.length} parts; a part failed`, {
      cause: run.firstError,
    });
  }
};
