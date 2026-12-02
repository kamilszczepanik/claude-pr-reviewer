import { skipError } from './failure.mjs';

export const GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/claude-code';

const MINUTE_MS = 60_000;
const ATTEMPT_TIMEOUT_MS = 15 * MINUTE_MS;
const REVIEW_DEADLINE_MS = 18 * MINUTE_MS;

export const firstRoute = ({ apiKey, gatewayKey }) => {
  if (apiKey) return 'api';
  if (gatewayKey) return 'gateway';
  throw skipError('no ANTHROPIC_API_KEY or AI_GATEWAY_API_KEY secret');
};

export const routeEnv = ({ route, baseEnv, gatewayKey }) => {
  if (route === 'gateway') {
    return { ...baseEnv, ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: GATEWAY_BASE_URL, ANTHROPIC_AUTH_TOKEN: gatewayKey };
  }
  return baseEnv;
};

const modelFor = ({ route, config }) => (route === 'gateway' ? config.gatewayModel : config.model);

const attemptOn = async ({ route, config, attempt, timeoutMs }) => {
  const model = modelFor({ route, config });
  return { ...(await attempt({ route, model, timeoutMs })), route, model };
};

const GATEWAY_NAME = 'AI gateway';

const gatewayJoinReason = (reason) => `${GATEWAY_NAME}: ${reason.replace(`${GATEWAY_NAME} `, '')}`;

const CARRIED_FIELDS = ['failsCheck', 'skipDetail', 'partLocal', 'costUsd', 'tokens', 'turns'];

const joinedSkip = ({ reason, cause }) =>
  Object.assign(
    skipError(reason),
    Object.fromEntries(CARRIED_FIELDS.filter((field) => cause[field] !== undefined).map((field) => [field, cause[field]])),
  );

const timeLeft = ({ deadline, now }) => Math.min(ATTEMPT_TIMEOUT_MS, Math.max(0, deadline - now()));

const onRoute = ({ error, route }) => {
  if (error !== null && typeof error === 'object') error.route = route;
  return error;
};

export const runRoutedReview = async ({ route, config, attempt, log, deadlineAt, now = Date.now }) => {
  const deadline = Math.min(now() + REVIEW_DEADLINE_MS, deadlineAt ?? Number.POSITIVE_INFINITY);
  try {
    return await attemptOn({ route, config, attempt, timeoutMs: timeLeft({ deadline, now }) });
  } catch (error) {
    if (route !== 'api' || !error.skipReason || error.fallback !== true) throw onRoute({ error, route });
    if (!config.gatewayKey) {
      throw onRoute({
        error: joinedSkip({
          reason: `${error.skipReason}; ${GATEWAY_NAME} not configured (no AI_GATEWAY_API_KEY secret)`,
          cause: error,
        }),
        route,
      });
    }
    log(`Route API credit: ${error.skipReason}; retrying through the ${GATEWAY_NAME}`);
    try {
      return await attemptOn({ route: 'gateway', config, attempt, timeoutMs: timeLeft({ deadline, now }) });
    } catch (gatewayError) {
      if (!gatewayError.skipReason) throw onRoute({ error: gatewayError, route: 'gateway' });
      throw onRoute({
        error: joinedSkip({
          reason: `${error.skipReason}; ${gatewayJoinReason(gatewayError.skipReason)}`,
          cause: gatewayError,
        }),
        route: 'gateway',
      });
    }
  }
};
