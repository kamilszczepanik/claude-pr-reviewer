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

export const sanitizeMarkdown = ({ text, language = 'en' }) => {
  const clean = (prose) => sanitizeProse({ prose, imagePlaceholder: MESSAGES[language].imagePlaceholder });
  let sanitized = '';
  let position = 0;
  for (const { 0: code, index } of text.matchAll(CODE_SEGMENT)) {
    sanitized += `${clean(text.slice(position, index))}${code}`;
    position = index + code.length;
  }
  return `${sanitized}${clean(text.slice(position))}`;
};

const LITERAL_ESCAPES = { '&': '&amp;', '<': '&lt;', '`': '\\`', '[': '\\[', ']': '\\]', '@': `@${ZERO_WIDTH_SPACE}` };

export const quotedLiteral = (text) => JSON.stringify(text).replace(/[&<`[\]@]/g, (char) => LITERAL_ESCAPES[char]);

export const capLength = ({ text, maxChars, language = 'en' }) => {
  const { truncationMark } = MESSAGES[language];
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - truncationMark.length)}${truncationMark}`;
};

export const capOutsideCode = ({ text, maxChars, language = 'en' }) => {
  if (text.length <= maxChars) return text;
  const { truncationMark } = MESSAGES[language];
  let end = maxChars - truncationMark.length;
  for (const { 0: code, index } of text.matchAll(CODE_SEGMENT)) {
    if (index >= end) break;
    if (index + code.length > end) {
      end = index;
      break;
    }
  }
  return `${text.slice(0, end)}${truncationMark}`;
};

export const cleanModelText =({ text, secrets, maxChars, language = 'en' }) =>
  capLength({
    text: sanitizeMarkdown({ text: redactSecrets({ text, secrets, language }), language }),
    maxChars,
    language,
  });
