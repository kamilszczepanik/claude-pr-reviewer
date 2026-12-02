import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { capMarkdown, redactSecrets, sanitizeMarkdown } from '../scripts/lib/sanitize.mjs';

const ZWSP = '​';
const API_KEY = 'sk-ant-api03-secretsecretsecret';
const GITHUB_TOKEN = 'ghs_abcdefghijklmnopqrstuvwxyz0123';

describe('sanitizeMarkdown', () => {
  const cases = [
    { label: 'a user mention', text: '@kamil zobacz', expected: `@${ZWSP}kamil zobacz` },
    { label: 'a team mention', text: 'cc (@org/team).', expected: `cc (@${ZWSP}org/team).` },
    { label: 'an e-mail address', text: 'mail a@b.pl', expected: 'mail a@b.pl' },
    { label: 'a mention inside inline code', text: 'pakiet `@types/node`', expected: `pakiet \`@${ZWSP}types/node\`` },
    { label: 'an inline image', text: '![x](https://evil.test/a.png?d=(1)) ok', expected: '(image removed) ok' },
    {
      label: 'an inline image in Polish',
      text: '![x](https://evil.test/a.png) ok',
      language: 'pl',
      expected: '(obraz usunięty) ok',
    },
    {
      label: 'a reference image and its definition',
      text: '![x][1]\n\n[1]: https://evil.test/a.png',
      expected: '(image removed)\n\n',
    },
    {
      label: 'an html image',
      text: '<img src="https://evil.test/a.png">',
      expected: '&lt;img src="https://evil.test/a.png">',
    },
    { label: 'an html comment', text: '<!-- ukryte --> tekst', expected: '&lt;!-- ukryte --> tekst' },
    { label: 'a comparison', text: 'gdy a < b', expected: 'gdy a < b' },
    {
      label: 'html after a backtick run that no run of the same length closes',
      text: '"src/```<img src=x>`"',
      expected: '"src/```&lt;img src=x>`"',
    },
    { label: 'html after an escaped backtick', text: 'c\\``<img src=z>``', expected: 'c\\``&lt;img src=z>``' },
    { label: 'a mention after a lone backtick', text: 'd`@kamil', expected: `d\`@${ZWSP}kamil` },
    { label: 'a disguised link', text: '[kliknij](https://evil.test)', expected: 'kliknij (https://evil.test)' },
    {
      label: 'a fenced code block',
      text: '```html\n<div>@x ![a](b)</div>\n```',
      expected: `\`\`\`html\n&lt;div>@${ZWSP}x (image removed)&lt;/div>\n\`\`\``,
    },
    {
      label: 'html and a mention in a fence that a blank line breaks',
      text: '```\n\n<img src=x> @kamil\n\n```',
      expected: `\`\`\`\n\n&lt;img src=x> @${ZWSP}kamil\n\n\`\`\``,
    },
    {
      label: 'an image and a link in a code span and in a fake fence',
      text: 'a `![x](https://evil.test/a.png) [b](https://evil.test)` c ~~~ ![y](https://evil.test/c.png) [d](https://evil.test/d) ~~~',
      expected: 'a `(image removed) b (https://evil.test)` c ~~~ (image removed) d (https://evil.test/d) ~~~',
    },
    { label: 'a link nested in link text', text: '[[x](y)](z)', expected: 'x (y) (z)' },
  ];
  for (const { label, text, language, expected } of cases) {
    it(`neutralises ${label}`, () => {
      assert.equal(sanitizeMarkdown({ text, language }), expected);
      assert.equal(sanitizeMarkdown({ text: expected, language }), expected);
    });
  }
});

describe('capMarkdown', () => {
  const cases = [
    {
      text: `ok \`<img src=x> @user ${'z'.repeat(40)}\``,
      maxChars: 40,
      expected: `ok \`&lt;img src=x> @${ZWSP}user z… (truncated)`,
    },
    { text: 'krótko', maxChars: 20, expected: 'krótko' },
    { text: 'a'.repeat(50), maxChars: 20, expected: `${'a'.repeat(7)}… (truncated)` },
    { text: 'a'.repeat(50), maxChars: 20, language: 'pl', expected: `${'a'.repeat(10)}… (ucięte)` },
  ];
  for (const { text, maxChars, language, expected } of cases) {
    it(`caps ${text.length} chars at ${maxChars} in ${language ?? 'en'}`, () => {
      const capped = capMarkdown({ text, maxChars, language });
      assert.equal(capped, expected);
      assert.ok(capped.length <= maxChars);
    });
  }
});

describe('redactSecrets', () => {
  const secrets = [API_KEY, GITHUB_TOKEN, 'short'];
  const cases = [
    { label: 'the literal key', text: `klucz ${API_KEY}`, expected: 'klucz [redacted]' },
    { label: 'the base64 key', text: `b64 ${Buffer.from(API_KEY).toString('base64')}`, expected: 'b64 [redacted]' },
    { label: 'the base64url token', text: Buffer.from(GITHUB_TOKEN).toString('base64url'), expected: '[redacted]' },
    { label: 'an unknown Anthropic key', text: 'x sk-ant-api03-OTHERkey_123456 y', expected: 'x [redacted] y' },
    { label: 'an unknown GitHub token', text: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWX', expected: '[redacted]' },
    { label: 'a known key in Polish', text: `klucz ${API_KEY}`, language: 'pl', expected: 'klucz [ukryte]' },
    { label: 'a short secret', text: 'short', expected: 'short' },
  ];
  for (const { label, text, language, expected } of cases) {
    it(`hides ${label}`, () => {
      assert.equal(redactSecrets({ text, secrets, language }), expected);
    });
  }
});
