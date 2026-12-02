import { runAgentReview } from './lib/agent.mjs';
import { reviewInParts } from './lib/chunked-review.mjs';
import { splitDiffIntoParts } from './lib/chunks.mjs';
import { readConfig } from './lib/config.mjs';
import { rightLinesByPath, truncateDiff } from './lib/diff.mjs';
import { skipError } from './lib/failure.mjs';
import { createGithub } from './lib/github.mjs';
import { detectReviewLanguage } from './lib/language.mjs';
import { MESSAGES } from './lib/messages.mjs';
import { buildPrompt, readRubric, systemPromptFor } from './lib/prompt.mjs';
import { publishReview, runReviewProcess, settleReview, withLanguage } from './lib/publish.mjs';
import { buildReviewBody, buildShortBody, cleanReview, toInlineComment } from './lib/review-body.mjs';
import { selectComments } from './lib/review-result.mjs';
import { firstRoute, runRoutedReview } from './lib/routes.mjs';

const DIFF_TOO_LARGE = 406;

const log = (line) => console.log(line);

const costLine = ({ route, costUsd }) =>
  route === 'gateway' && costUsd === 0 ? 'cost unknown' : `cost ${costUsd.toFixed(2)} USD`;

const fetchDiff = async ({ github, baseSha, headSha }) => {
  try {
    return await github.diff({ baseSha, headSha });
  } catch (error) {
    if (error.status === DIFF_TOO_LARGE) throw skipError('diff too large for the GitHub API');
    throw error;
  }
};

const reviewAttempts = ({ headSha, review, bodyInput }) => {
  const inline = review.comments.map((comment) => toInlineComment({ ...comment, language: bodyInput.language }));
  return [
    { commitId: headSha, body: buildReviewBody(bodyInput), comments: inline },
    ...(inline.length > 0
      ? [
          {
            commitId: headSha,
            body: buildReviewBody({ ...bodyInput, fallbackComments: review.comments }),
            comments: [],
          },
        ]
      : []),
    { body: buildShortBody(bodyInput), comments: [] },
  ];
};

const reviewWithRubric = async ({
  config,
  github,
  secrets,
  route,
  pullRequest,
  headSha,
  fullDiff,
  rubric,
  language,
}) => {
  const { diff, omittedFiles } = truncateDiff({ diff: fullDiff, maxBytes: config.maxDiffBytes });
  log(
    `Review of PR #${config.prNumber}: diff ${Buffer.byteLength(diff)} B, omitted files ${omittedFiles.length}, rubric from ${rubric.source}, language ${language}`,
  );
  const prompt = buildPrompt({
    title: pullRequest.title,
    description: pullRequest.body,
    rubric: rubric.text,
    diff,
    omittedFiles,
    maxComments: config.maxComments,
  });
  const outcome = await runRoutedReview({
    route,
    config,
    log,
    attempt: ({ route: used, model, timeoutMs }) =>
      runAgentReview({
        model,
        route: used,
        timeoutMs,
        gatewayKey: config.gatewayKey,
        maxBudgetUsd: config.maxBudgetUsd,
        secrets,
        cwd: config.repoDir,
        systemPrompt: systemPromptFor(language),
        prompt,
      }),
  });
  const { review, turns, tokens, costUsd, denials, model } = outcome;
  const { comments, droppedOutsideDiff, droppedOverCap } = selectComments({
    comments: review.comments,
    validLines: rightLinesByPath(fullDiff),
    maxComments: config.maxComments,
  });
  const clean = cleanReview({
    review: { summary: review.summary, comments },
    secrets,
    language,
  });
  const bodyInput = {
    summary: clean.summary,
    route: outcome.route,
    model,
    turns,
    tokens,
    omittedFiles,
    droppedOverCap,
    language,
  };
  const used = await publishReview({ github, attempts: reviewAttempts({ headSha, review: clean, bodyInput }) });
  log(
    `Result: ${comments.length} comments, publish variant ${used}, outside the diff ${droppedOutsideDiff}, route ${MESSAGES.en.routes[outcome.route]}, model ${model}, turns ${turns}, tokens ${tokens.input}/${tokens.output}, ${costLine({ route: outcome.route, costUsd })}, tool denials ${denials}`,
  );
};

const chunkedSplit = ({ config, fullDiff }) => {
  if (config.reviewMode !== 'chunked') return null;
  const split = splitDiffIntoParts({ diff: fullDiff, maxBytes: config.maxDiffBytes });
  return split.parts.length > 1 || split.tooLarge.length > 0 ? split : null;
};

const reviewPullRequest = async ({ config, github, secrets }) => {
  const pullRequest = await github.pullRequest();
  const rubric = await readRubric({ repoDir: config.repoDir, baseSha: pullRequest.base.sha });
  const language = detectReviewLanguage(rubric);
  return withLanguage({
    language,
    run: async () => {
      const route = firstRoute(config);
      const headSha = config.headSha ?? pullRequest.head.sha;
      const fullDiff = await fetchDiff({ github, baseSha: pullRequest.base.sha, headSha });
      const review = { config, github, secrets, route, pullRequest, headSha, fullDiff, rubric, language };
      const split = chunkedSplit({ config, fullDiff });
      return split ? reviewInParts({ ...review, split, log }) : reviewWithRubric(review);
    },
  });
};

const main = async () => {
  const config = await readConfig(process.env);
  const github = createGithub({ token: config.githubToken, repo: config.repo, prNumber: config.prNumber, log });
  const secrets = [config.apiKey, config.gatewayKey, config.githubToken].filter(Boolean);
  return settleReview({ run: () => reviewPullRequest({ config, github, secrets }), github, log, secrets });
};

process.exitCode = await runReviewProcess({ main, env: process.env, log: (line) => console.error(line) });
