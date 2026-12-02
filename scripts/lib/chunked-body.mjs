import { MESSAGES } from './messages.mjs';
import { statusLine } from './review-body.mjs';
import { capLength, sanitizeMarkdown } from './sanitize.mjs';

const MAX_BODY_CHARS = 60_000;
const MAX_PART_LINES_CHARS = 30_000;
const MAX_TOO_LARGE_NOTE_CHARS = 5_000;
const MAX_SHORT_SUMMARY_CHARS = 1_000;
const MAX_LISTED_DIRECTORIES = 3;

const usd = (amount) => `${amount.toFixed(2)} USD`;

const hasCost = (costUsd) => typeof costUsd === 'number' && costUsd > 0;

const directoriesText = (directories) => {
  const listed = directories
    .slice(0, MAX_LISTED_DIRECTORIES)
    .map((directory) => JSON.stringify(directory === '' ? '/' : directory));
  return [...listed, directories.length > MAX_LISTED_DIRECTORIES ? '…' : ''].filter(Boolean).join(', ');
};

const isReviewed = (part) => typeof part.summary === 'string';

const heading = ({ parts, totalCostUsd, costComplete, messages }) =>
  messages.chunkedHeading({
    reviewed: parts.filter(isReviewed).length,
    total: parts.length,
    cost: costComplete ? usd(totalCostUsd) : messages.costAtLeast(usd(totalCostUsd)),
  });

const partLines = ({ parts, language }) =>
  parts.filter(isReviewed).map(({ index, directories, fileCount, summary }) =>
    sanitizeMarkdown({
      text: MESSAGES[language].partLine({ index, dirs: directoriesText(directories), files: fileCount, summary }),
      language,
    }),
  );

const notReviewedBlock = ({ parts, language }) => {
  const messages = MESSAGES[language];
  const lines = parts
    .filter((part) => !isReviewed(part))
    .map(({ index, directories, fileCount, reason }) =>
      sanitizeMarkdown({
        text: messages.notReviewedLine({ index, dirs: directoriesText(directories), files: fileCount, reason }),
        language,
      }),
    );
  return lines.length > 0 ? [messages.notReviewedHeading, ...lines].join('\n') : '';
};

const tooLargeNote = ({ tooLarge, language }) =>
  tooLarge.length > 0
    ? capLength({
        text: sanitizeMarkdown({
          text: `${MESSAGES[language].tooLargeNote(tooLarge.length)}: ${tooLarge.map(({ path }) => JSON.stringify(path)).join(', ')}.`,
          language,
        }),
        maxChars: MAX_TOO_LARGE_NOTE_CHARS,
        language,
      })
    : '';

const fallbackList = ({ fallbackComments, language }) =>
  fallbackComments
    .map(({ path, line, severity, body }) =>
      sanitizeMarkdown({
        text: `- ${JSON.stringify(path)}:${line} (${MESSAGES[language].severities[severity]}): ${body}`,
        language,
      }),
    )
    .join('\n');

const partCostsLine = ({ parts, language }) => {
  const messages = MESSAGES[language];
  const list = parts
    .filter((part) => isReviewed(part) || hasCost(part.costUsd))
    .map(({ index, costUsd }) => `${index}: ${hasCost(costUsd) ? usd(costUsd) : messages.costUnknown}`)
    .join(' · ');
  return list ? messages.partCosts(list) : '';
};

const footer = ({ routes, model, turns, tokens, language }) =>
  statusLine({ route: [...new Set(routes)], model, turns, tokens, language });

export const buildChunkedReviewBody = ({
  parts,
  tooLarge,
  droppedOverCap,
  fallbackComments = [],
  routes,
  model,
  turns,
  tokens,
  totalCostUsd,
  costComplete,
  language = 'en',
}) => {
  const messages = MESSAGES[language];
  const content = [
    heading({ parts, totalCostUsd, costComplete, messages }),
    capLength({ text: partLines({ parts, language }).join('\n\n'), maxChars: MAX_PART_LINES_CHARS, language }),
    notReviewedBlock({ parts, language }),
    tooLargeNote({ tooLarge, language }),
    droppedOverCap > 0 ? messages.droppedOverCap(droppedOverCap) : '',
    fallbackList({ fallbackComments, language }),
    partCostsLine({ parts, language }),
  ]
    .filter(Boolean)
    .join('\n\n');
  return `${capLength({ text: content, maxChars: MAX_BODY_CHARS, language })}\n\n${footer({ routes, model, turns, tokens, language })}`;
};

export const buildChunkedShortBody = ({
  parts,
  routes,
  model,
  turns,
  tokens,
  totalCostUsd,
  costComplete,
  language = 'en',
}) => {
  const summaries = capLength({
    text: partLines({ parts, language }).join('\n\n'),
    maxChars: MAX_SHORT_SUMMARY_CHARS,
    language,
  });
  return [
    heading({ parts, totalCostUsd, costComplete, messages: MESSAGES[language] }),
    summaries,
    footer({ routes, model, turns, tokens, language }),
  ]
    .filter(Boolean)
    .join('\n\n');
};
