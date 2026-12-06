import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildChunkedReviewBody, buildChunkedShortBody } from '../scripts/lib/chunked-body.mjs';
import { MESSAGES } from '../scripts/lib/messages.mjs';
import { sanitizeMarkdown } from '../scripts/lib/sanitize.mjs';
import {
  buildReviewBody,
  buildShortBody,
  cleanReview,
  GITHUB_BODY_LIMIT,
  toInlineComment,
} from '../scripts/lib/review-body.mjs';

describe('review body', () => {
  it('cleans mentions and secrets out of the model output', () => {
    const review = cleanReview({
      review: {
        summary: '@kamil klucz sk-ant-api03-abcdefghijkl',
        comments: [{ path: 'a', line: 1, severity: 'low', body: '![x](https://e.test/p.png)' }],
      },
      secrets: [],
    });
    assert.equal(review.summary, '@​kamil klucz [redacted]');
    assert.equal(review.comments[0].body, '(image removed)');
  });

  it('stays under the GitHub body limit with the longest fallback list', () => {
    const long = 'x'.repeat(100_000);
    const review = cleanReview({
      review: {
        summary: long,
        comments: Array.from({ length: 30 }, (_, line) => ({
          path: 'a',
          line: line + 1,
          severity: 'high',
          body: long,
        })),
      },
      secrets: [],
    });
    const body = buildReviewBody({
      ...review,
      route: 'api',
      model: 'claude-opus-5-5',
      turns: 40,
      tokens: { input: 1, output: 1 },
      omittedFiles: ['b'],
      droppedOverCap: 0,
      fallbackComments: review.comments,
    });
    assert.ok(body.length <= GITHUB_BODY_LIMIT);
    assert.match(body, /<sub>Claude review · route: API credit · model claude-opus-5-5/);
  });

  it('names the gateway route in the status line of the full and the short body', () => {
    const input = {
      summary: 'Podsumowanie.',
      route: 'gateway',
      model: 'anthropic/claude-sonnet-5.5',
      turns: 2,
      tokens: { input: 1, output: 1 },
      omittedFiles: [],
      droppedOverCap: 0,
    };
    for (const body of [buildReviewBody(input), buildShortBody(input)]) {
      assert.ok(body.split('\n').at(-1).includes('route: AI gateway · model anthropic/claude-sonnet-5.5'));
    }
  });

  const fixedTexts = {
    en: {
      heading: '**Severity: medium**\n\nb',
      truncation:
        '**Diff truncated:** Claude did not see the changes in 1 files and this review does not cover them: "a.ts".',
      shortTruncation:
        '**Diff truncated:** Claude did not see the changes in 1 files and this review does not cover them.',
      dropped: 'Comments dropped over the limit: 3.',
      footer: '<sub>Claude review · route: API credit · model m · turns 2 · input tokens 4, output 5</sub>',
    },
    pl: {
      heading: '**Powaga: średnia**\n\nb',
      truncation: '**Diff obcięty:** Claude nie widział zmian w 1 plikach i ten przegląd ich nie obejmuje: "a.ts".',
      shortTruncation: '**Diff obcięty:** Claude nie widział zmian w 1 plikach i ten przegląd ich nie obejmuje.',
      dropped: 'Pominięte uwagi ponad limit: 3.',
      footer: '<sub>Przegląd Claude · trasa: kredyt API · model m · tury 2 · tokeny wejścia 4, wyjścia 5</sub>',
    },
  };
  for (const [language, texts] of Object.entries(fixedTexts)) {
    it(`writes the severity heading, truncation note, dropped count and footer in ${language}`, () => {
      const input = {
        summary: 'S',
        route: 'api',
        model: 'm',
        turns: 2,
        tokens: { input: 4, output: 5 },
        omittedFiles: ['a.ts'],
        droppedOverCap: 3,
        language,
      };
      const inline = toInlineComment({ path: 'a', line: 1, severity: 'medium', body: 'b', language });
      assert.equal(inline.body, texts.heading);
      assert.equal(buildReviewBody(input), [texts.truncation, 'S', texts.dropped, texts.footer].join('\n\n'));
      assert.equal(buildShortBody(input), [texts.shortTruncation, 'S', texts.footer].join('\n\n'));
    });
  }

  it('escapes model paths in the fallback list like omitted files', () => {
    const fallbackBody = (comment) =>
      buildReviewBody({
        summary: 'Podsumowanie.',
        route: 'api',
        model: 'claude-opus-5-5',
        turns: 1,
        tokens: { input: 1, output: 1 },
        omittedFiles: [],
        droppedOverCap: 0,
        fallbackComments: [{ line: 3, severity: 'high', ...comment }],
      });
    const body = fallbackBody({ path: 'src/`a`<img src=x>@kamil.ts', body: 'b' });
    assert.ok(body.includes('"src/'));
    assert.ok(body.includes(':3 (high): b'));
    assert.ok(!body.includes('<img'));
    assert.ok(body.includes('@\u200Bkamil'));
    assert.ok(!body.includes('`src/'));
    assert.ok(!fallbackBody({ path: 'src/`a.ts', body: 'x `<img src=y>`' }).includes('<img'));
  });
});

describe('chunked review body', () => {
  const chunkedInput = (language) => ({
    parts: [
      {
        index: 1,
        directories: ['', 'scripts/lib'],
        fileCount: 3,
        summary: language === 'en' ? 'No issues. First.' : 'Bez uwag. Pierwsza.',
        costUsd: 0.41,
      },
      {
        index: 2,
        directories: ['a', 'b', 'c', 'd'],
        fileCount: 12,
        summary: language === 'en' ? 'Second.' : 'Druga.',
        costUsd: null,
      },
      {
        index: 3,
        directories: ['test'],
        fileCount: 2,
        reason: MESSAGES[language].budgetReason('6.00 USD'),
        costUsd: null,
      },
    ],
    tooLarge: [{ path: 'data/big.json', bytes: 200_000 }],
    droppedOverCap: 2,
    routes: ['api', 'gateway'],
    model: 'm',
    turns: 7,
    tokens: { input: 4, output: 5, cacheRead: 1, cacheWrite: 2 },
    totalCostUsd: 0.41,
    costComplete: false,
    language,
  });
  const expectedTexts = {
    en: {
      heading: '**Reviewed in parts:** 2 of 3 parts checked, cost at least 0.41 USD.',
      parts: [
        '**Part 1** ("/", "scripts/lib", files: 3): No issues. First.',
        '**Part 2** ("a", "b", "c", …, files: 12): Second.',
      ],
      short:
        '**Not reviewed:** parts: 1.\n**Skipped files:** files larger than max-diff-bytes, not reviewed: 1.',
      notReviewed: '**Not reviewed:**\n- Part 3 ("test", files: 2): budget of 6.00 USD reached',
      rest: [
        '**Skipped files:** files larger than max-diff-bytes, not reviewed: 1 ("data/big.json").',
        'Comments dropped over the limit: 2.',
        'Cost per part: 1: 0.41 USD · 2: cost unknown',
      ],
      footer:
        '<sub>Claude review · route: API credit + AI gateway · model m · turns 7 · input tokens 4, output 5</sub>',
    },
    pl: {
      heading: '**Przegląd w częściach:** sprawdzone 2 z 3 części, koszt co najmniej 0.41 USD.',
      parts: [
        '**Część 1** ("/", "scripts/lib", plików: 3): Bez uwag. Pierwsza.',
        '**Część 2** ("a", "b", "c", …, plików: 12): Druga.',
      ],
      short: '**Nie sprawdzone:** części: 1.\n**Pominięte pliki:** pliki większe niż max-diff-bytes, nie sprawdzone: 1.',
      notReviewed: '**Nie sprawdzone:**\n- Część 3 ("test", plików: 2): osiągnięty budżet 6.00 USD',
      rest: [
        '**Pominięte pliki:** pliki większe niż max-diff-bytes, nie sprawdzone: 1 ("data/big.json").',
        'Pominięte uwagi ponad limit: 2.',
        'Koszt części: 1: 0.41 USD · 2: koszt nieznany',
      ],
      footer:
        '<sub>Przegląd Claude · trasa: kredyt API + bramka AI · model m · tury 7 · tokeny wejścia 4, wyjścia 5</sub>',
    },
  };
  for (const [language, texts] of Object.entries(expectedTexts)) {
    it(`writes the parts not reviewed first, then the parts, the skipped files and the costs in ${language}`, () => {
      const input = chunkedInput(language);
      assert.equal(
        buildChunkedReviewBody(input),
        [texts.heading, texts.notReviewed, ...texts.parts, ...texts.rest, texts.footer].join('\n\n'),
      );
      assert.equal(
        buildChunkedShortBody(input),
        [texts.heading, texts.short, ...texts.parts, texts.footer].join('\n\n'),
      );
    });
  }

  it('stays under the GitHub body limit with 60 parts and escapes hostile paths', () => {
    const path = (n) => `src/\`\`\`p${n}\`<img src=x>[a](b)@kamil${n}`;
    const { summary } = cleanReview({
      review: { summary: '@kamil <img src=x> '.repeat(400), comments: [] },
      secrets: [],
    });
    const span = (length) => `\`<details>${'y'.repeat(length)}\``;
    const parts = Array.from({ length: 60 }, (_, offset) => ({
      index: offset + 1,
      directories: [0, 100, 200, 300].map((shift) => path(offset + shift)),
      fileCount: 9,
      ...(offset < 50
        ? { summary: offset % 2 === 0 ? span(2_900) : summary, costUsd: 0.5 }
        : { reason: MESSAGES.en.deadlineReason, costUsd: null }),
    }));
    const input = {
      parts,
      tooLarge: Array.from({ length: 200 }, (_, offset) => ({ path: path(offset), bytes: 200_000 })),
      droppedOverCap: 0,
      fallbackComments: [
        { path: 'a.ts', line: 21, severity: 'high', body: 'see ```' },
        { path: 'a.ts', line: 22, severity: 'high', body: '```![i](https://e.test/p.png)```' },
        ...Array.from({ length: 20 }, (_, line) => ({
          path: 'a.ts',
          line: line + 1,
          severity: 'high',
          body: span(3_000),
        })),
      ],
      routes: ['api'],
      model: 'm',
      turns: 600,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      totalCostUsd: 25,
      costComplete: false,
    };
    const body = buildChunkedReviewBody(input);
    for (const text of [body, buildChunkedShortBody(input)]) {
      assert.equal(text.match(/&lt;details/g)?.length ?? 0, text.match(/`&lt;details>y+`/g)?.length ?? 0);
      assert.ok(!text.includes('<details'));
    }
    assert.ok(body.length < GITHUB_BODY_LIMIT);
    assert.ok(body.includes('("src/\\`\\`\\`p0\\`&lt;img src=x>&#91;a&#93;(b)@​kamil0"'));
    const content = body.slice(0, body.lastIndexOf('\n\n'));
    assert.equal(sanitizeMarkdown({ text: content }), content);
    assert.ok(body.includes('22 (high): ```(image removed)```'));
    assert.ok(!body.includes('<img'));
    assert.doesNotMatch(body, /@(?!​)/);
    assert.ok(body.includes('**Not reviewed:**\n- Part 51'));
    assert.ok(body.includes('**Skipped files:** files larger than max-diff-bytes, not reviewed: 200 ('));
    assert.ok(buildChunkedShortBody(input).includes('**Not reviewed:** parts: 10.\n**Skipped files:**'));
  });
});
