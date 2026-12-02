import { MESSAGES } from './messages.mjs';

const MIN_SECRET_LENGTH = 8;
const ZERO_WIDTH_SPACE = '​';

const TOKEN_PATTERNS = [/sk-ant-[A-Za-z0-9_-]{10,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /github_pat_[A-Za-z0-9_]{20,}/g];
const CODE_SEGMENT = /~~~[\s\S]*?~~~|(?<![`\\])(`{3,})(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<![`\\])(`{1,2})(?!`)[^\n]*?(?<!`)\2(?!`)/g;
const INLINE_IMAGE = /!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g;
const REFERENCE_IMAGE = /!\[[^\]\n]*\]\[[^\]\n]*\]/g;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*\S.*$/gm;
const INLINE_LINK = /\[([^\]\n]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\)/g;
const HTML_OPENING = /<(?=[A-Za-z!/?])/g;
const MENTION = /(^|[^\w@/])@([A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9_.-]+)?)/g;

const secretVariants = (secret) => {
  const base64 = Buffer.from(secret).toString('base64');
  const base64url = Buffer.from(secret).toString('base64url');
  return [secret, base64, base64.replace(/=+$/, ''), base64url];
};

export const redactSecrets = ({ text, secrets, language = 'en' }) => {
  const { redacted: mark } = MESSAGES[language];
  const variants = secrets
    .filter((secret) => secret && secret.length >= MIN_SECRET_LENGTH)
    .flatMap(secretVariants)
    .sort((left, right) => right.length - left.length);
  const withoutKnown = variants.reduce((redacted, variant) => redacted.split(variant).join(mark), text);
  return TOKEN_PATTERNS.reduce((redacted, pattern) => redacted.replace(pattern, mark), withoutKnown);
};

const sanitizeProse = ({ prose, imagePlaceholder }) =>
  prose
    .replace(INLINE_IMAGE, imagePlaceholder)
    .replace(REFERENCE_IMAGE, imagePlaceholder)
    .replace(REFERENCE_DEFINITION, '')
    .replace(INLINE_LINK, '$1 ($2)')
    .replace(HTML_OPENING, '&lt;')
    .replace(MENTION, `$1@${ZERO_WIDTH_SPACE}$2`);

const neutraliseCode = (code) =>
  code.replace(HTML_OPENING, `<${ZERO_WIDTH_SPACE}`).replace(MENTION, `$1@${ZERO_WIDTH_SPACE}$2`);

const sanitizeOnce = ({ text, imagePlaceholder }) => {
  let sanitized = '';
  let position = 0;
  for (const { 0: code, index } of text.matchAll(CODE_SEGMENT)) {
    sanitized += `${sanitizeProse({ prose: text.slice(position, index), imagePlaceholder })}${neutraliseCode(code)}`;
    position = index + code.length;
  }
  return `${sanitized}${sanitizeProse({ prose: text.slice(position), imagePlaceholder })}`;
};

export const sanitizeMarkdown = ({ text, language = 'en' }) => {
  const { imagePlaceholder } = MESSAGES[language];
  let current = text;
  let next = sanitizeOnce({ text: current, imagePlaceholder });
  while (next !== current) {
    current = next;
    next = sanitizeOnce({ text: current, imagePlaceholder });
  }
  return next;
};

const LITERAL_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '`': '\\`',
  '[': '&#91;',
  ']': '&#93;',
  '@': `@${ZERO_WIDTH_SPACE}`,
};

export const quotedLiteral = (text) => JSON.stringify(text).replace(/[&<`[\]@]/g, (char) => LITERAL_ESCAPES[char]);

export const capLength = ({ text, maxChars, language = 'en' }) => {
  const { truncationMark } = MESSAGES[language];
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - truncationMark.length)}${truncationMark}`;
};

const cutAt = ({ text, end }) => text.slice(0, end);

const cutOutsideCode = ({ text, end }) => {
  for (const { 0: code, index } of text.matchAll(CODE_SEGMENT)) {
    if (index >= end) break;
    if (index + code.length > end) return text.slice(0, index);
  }
  return text.slice(0, end);
};

const capThenSanitize = ({ text, maxChars, language, cut }) => {
  const whole = sanitizeMarkdown({ text, language });
  if (whole.length <= maxChars) return whole;
  const { truncationMark } = MESSAGES[language];
  const room = maxChars - truncationMark.length;
  let end = room;
  for (;;) {
    const capped = cut({ text, end: Math.max(0, end) });
    const clean = sanitizeMarkdown({ text: capped, language });
    if (clean.length <= room) return `${clean}${truncationMark}`;
    end = Math.min(end - 1, Math.floor((end * room) / clean.length));
  }
};

export const capMarkdown = ({ text, maxChars, language = 'en' }) =>
  capThenSanitize({ text, maxChars, language, cut: cutAt });

export const capOutsideCode = ({ text, maxChars, language = 'en' }) =>
  capThenSanitize({ text, maxChars, language, cut: cutOutsideCode });

export const cleanModelText = ({ text, secrets, maxChars, language = 'en' }) =>
  capMarkdown({ text: redactSecrets({ text, secrets, language }), maxChars, language });
