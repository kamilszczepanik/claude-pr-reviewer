import { readFile } from 'node:fs/promises';

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_GATEWAY_MODEL = 'anthropic/claude-sonnet-5.5';
const DEFAULT_MAX_COMMENTS = 15;
const DEFAULT_MAX_DIFF_BYTES = 150_000;
const DEFAULT_MAX_BUDGET_USD = 2;
const DEFAULT_MAX_PARTS = 20;

export const MAX_TURNS = 20;
export const REVIEW_MODES = ['single', 'chunked'];
export const MAX_LOG_CHARS = 300;

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const positiveNumber = (value, fallback) => {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const reviewModeOf = (value) => {
  if (!value) return 'single';
  if (REVIEW_MODES.includes(value)) return value;
  throw new Error('review-mode must be single or chunked');
};

const readEvent = async (eventPath) => (eventPath ? JSON.parse(await readFile(eventPath, 'utf8')) : {});

export const readConfig = async (env) => {
  const event = await readEvent(env.GITHUB_EVENT_PATH);
  const prNumber = event.pull_request?.number ?? positiveInt(env.PR_NUMBER, null);
  if (!prNumber) throw new Error('No PR number: neither a pull_request event nor a pr-number input');
  if (!env.GITHUB_REPOSITORY || !env.GH_TOKEN) throw new Error('Missing GITHUB_REPOSITORY or GH_TOKEN');
  const maxBudgetUsd = positiveNumber(env.MAX_BUDGET_USD, DEFAULT_MAX_BUDGET_USD);
  return {
    repo: env.GITHUB_REPOSITORY,
    prNumber,
    headSha: env.HEAD_SHA || event.pull_request?.head?.sha || null,
    model: env.REVIEW_MODEL || DEFAULT_MODEL,
    maxComments: positiveInt(env.MAX_COMMENTS, DEFAULT_MAX_COMMENTS),
    maxDiffBytes: positiveInt(env.MAX_DIFF_BYTES, DEFAULT_MAX_DIFF_BYTES),
    maxBudgetUsd,
    maxPartBudgetUsd: Math.min(maxBudgetUsd, positiveNumber(env.MAX_PART_BUDGET_USD, maxBudgetUsd)),
    maxParts: positiveInt(env.MAX_PARTS, DEFAULT_MAX_PARTS),
    reviewMode: reviewModeOf(env.REVIEW_MODE),
    repoDir: env.REPO_DIR || process.cwd(),
    githubToken: env.GH_TOKEN,
    apiKey: env.ANTHROPIC_API_KEY || null,
    gatewayKey: env.AI_GATEWAY_API_KEY || null,
    gatewayModel: env.GATEWAY_MODEL || DEFAULT_GATEWAY_MODEL,
  };
};
