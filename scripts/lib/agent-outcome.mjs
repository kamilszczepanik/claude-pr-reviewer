import { MAX_TURNS } from './config.mjs';
import { usd } from './cost.mjs';
import { apiErrorDetail, apiSkipError, skipError } from './failure.mjs';
import { parseReview } from './review-result.mjs';

const sumTokens = (modelUsage = {}) =>
  Object.values(modelUsage).reduce(
    (total, usage) => ({
      input: total.input + usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens,
      output: total.output + usage.outputTokens,
      cacheRead: total.cacheRead + usage.cacheReadInputTokens,
      cacheWrite: total.cacheWrite + usage.cacheCreationInputTokens,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );

const sdkErrorText = (result) => {
  if (result.subtype !== 'success') return (result.errors ?? []).join(' ');
  return result.is_error === true ? (result.result ?? '') : '';
};

const interrupted = ({ subtype, detail }) =>
  new Error(`Review interrupted: ${subtype}${detail ? `; API response: ${detail}` : ''}`);

const partLocal = (error) => Object.assign(error, { partLocal: true });

const parsedReview = (result) => {
  try {
    return parseReview(result.structured_output ?? result.result);
  } catch (error) {
    throw error.name === 'InvalidReviewOutput' ? partLocal(error) : error;
  }
};

const settle = ({ result, maxBudgetUsd, guardDenials, secrets, route }) => {
  if (result.subtype === 'error_max_turns') throw partLocal(skipError(`turn limit of ${MAX_TURNS} exhausted`));
  if (result.subtype === 'error_max_budget_usd') {
    throw Object.assign(skipError(`budget of ${usd(maxBudgetUsd)} exceeded`), { overBudget: true });
  }
  const errorText = sdkErrorText(result);
  if (result.is_error) {
    const skip = apiSkipError({ status: result.api_error_status ?? null, message: errorText, secrets, route });
    if (skip) throw skip;
  }
  if (result.subtype !== 'success' || result.is_error) {
    throw interrupted({ subtype: result.subtype, detail: apiErrorDetail({ text: errorText, secrets }) });
  }
  return {
    review: parsedReview(result),
    turns: result.num_turns,
    tokens: sumTokens(result.modelUsage),
    costUsd: result.total_cost_usd ?? 0,
    denials: guardDenials + (result.permission_denials?.length ?? 0),
  };
};

export const reviewOutcome = ({ result, maxBudgetUsd, guardDenials, secrets, route = 'api' }) => {
  try {
    return settle({ result, maxBudgetUsd, guardDenials, secrets, route });
  } catch (error) {
    throw Object.assign(error, {
      costUsd: result.total_cost_usd ?? 0,
      tokens: sumTokens(result.modelUsage),
      turns: result.num_turns ?? 0,
    });
  }
};
