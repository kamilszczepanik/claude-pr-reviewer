import { knownCost, usd } from './cost.mjs';
import { MESSAGES } from './messages.mjs';
import { MAX_BODY_CHARS, MAX_SHORT_SUMMARY_CHARS, statusLine } from './review-body.mjs';
import { capOutsideCode, quotedLiteral, sanitizeMarkdown } from './sanitize.mjs';

const MAX_PART_LINES_CHARS = 30_000;
const MAX_TOO_LARGE_NOTE_CHARS = 5_000;
const MAX_NOT_REVIEWED_CHARS = 10_000;
const MAX_LISTED_DIRECTORIES = 3;

const hasCost = (costUsd) => knownCost(costUsd) !== null;

const directoriesText = (directories) => {
  const listed = directories
    .slice(0, MAX_LISTED_DIRECTORIES)
    .map((directory) => quotedLiteral(directory === '' ? '/' : directory));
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
    MESSAGES[language].partLine({
      index,
      dirs: directoriesText(directories),
      files: fileCount,
      summary: sanitizeMarkdown({ text: summary, language }),
    }),
  );

const notReviewedBlock = ({ parts, language }) => {
  const messages = MESSAGES[language];
  const lines = parts
    .filter((part) => !isReviewed(part))
    .map(({ index, directories, fileCount, reason }) =>
      messages.notReviewedLine({
        index,
        dirs: directoriesText(directories),
        files: fileCount,
        reason: sanitizeMarkdown({ text: reason, language }),
      }),
    );
  return lines.length > 0
    ? capOutsideCode({
        text: [messages.notReviewedHeading, ...lines].join('\n'),
        maxChars: MAX_NOT_REVIEWED_CHARS,
        language,
      })
    : '';
};

const tooLargeNote = ({ tooLarge, language }) =>
  tooLarge.length > 0
    ? capOutsideCode({
        text: `${MESSAGES[language].tooLargeNote(tooLarge.length)} (${tooLarge.map(({ path }) => quotedLiteral(path)).join(', ')}).`,
        maxChars: MAX_TOO_LARGE_NOTE_CHARS,
        language,
      })
    : '';

export const buildNotReviewedNote = ({ parts, tooLarge, language = 'en' }) =>
  [notReviewedBlock({ parts, language }), tooLargeNote({ tooLarge, language })].filter(Boolean).join('\n\n');

const shortOmissions = ({ parts, tooLarge, language }) => {
  const messages = MESSAGES[language];
  const notReviewed = parts.filter((part) => !isReviewed(part)).length;
  return [
    notReviewed > 0 ? messages.notReviewedCount(notReviewed) : '',
    tooLarge.length > 0 ? `${messages.tooLargeNote(tooLarge.length)}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
};

const fallbackList = ({ fallbackComments, language }) =>
  fallbackComments
    .map(
      ({ path, line, severity, body }) =>
        `- ${quotedLiteral(path)}:${line} (${MESSAGES[language].severities[severity]}): ${sanitizeMarkdown({ text: body, language })}`,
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
    notReviewedBlock({ parts, language }),
    capOutsideCode({ text: partLines({ parts, language }).join('\n\n'), maxChars: MAX_PART_LINES_CHARS, language }),
    tooLargeNote({ tooLarge, language }),
    droppedOverCap > 0 ? messages.droppedOverCap(droppedOverCap) : '',
    partCostsLine({ parts, language }),
    fallbackList({ fallbackComments, language }),
  ]
    .filter(Boolean)
    .join('\n\n');
  return `${capOutsideCode({ text: content, maxChars: MAX_BODY_CHARS, language })}\n\n${footer({ routes, model, turns, tokens, language })}`;
};

export const buildChunkedShortBody = ({
  parts,
  tooLarge,
  routes,
  model,
  turns,
  tokens,
  totalCostUsd,
  costComplete,
  language = 'en',
}) => {
  const summaries = capOutsideCode({
    text: partLines({ parts, language }).join('\n\n'),
    maxChars: MAX_SHORT_SUMMARY_CHARS,
    language,
  });
  return [
    heading({ parts, totalCostUsd, costComplete, messages: MESSAGES[language] }),
    shortOmissions({ parts, tooLarge, language }),
    summaries,
    footer({ routes, model, turns, tokens, language }),
  ]
    .filter(Boolean)
    .join('\n\n');
};
