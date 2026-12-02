import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mergePartComments, splitDiffIntoParts } from '../scripts/lib/chunks.mjs';

const fileDiff = ({ path, bytes }) => {
  const head = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+`;
  return `${head}${'x'.repeat(bytes - Buffer.byteLength(head) - 1)}\n`;
};

const diffOf = (files) => files.map(fileDiff).join('');

describe('splitDiffIntoParts', () => {
  const cases = [
    {
      label: 'keeps a diff that fits in one part',
      maxBytes: 1000,
      files: [
        { path: 'docs/c.md', bytes: 200 },
        { path: 'src/a.ts', bytes: 200 },
        { path: 'src/b.ts', bytes: 200 },
      ],
      parts: [['docs/c.md', 'src/a.ts', 'src/b.ts']],
      directories: [['']],
      tooLarge: [],
    },
    {
      label: 'keeps a directory that fits within the limit in one part',
      maxBytes: 1000,
      files: [
        { path: 'a/x1.ts', bytes: 300 },
        { path: 'a/x2.ts', bytes: 300 },
        { path: 'b/y1.ts', bytes: 300 },
        { path: 'b/y2.ts', bytes: 300 },
      ],
      parts: [
        ['a/x1.ts', 'a/x2.ts'],
        ['b/y1.ts', 'b/y2.ts'],
      ],
      directories: [['a'], ['b']],
      tooLarge: [],
    },
    {
      label: 'splits a directory over the limit into its own files and subdirectories in path order',
      maxBytes: 1000,
      files: [
        { path: 'pkg/a/one.ts', bytes: 500 },
        { path: 'pkg/b/one.ts', bytes: 400 },
        { path: 'pkg/b/two.ts', bytes: 400 },
        { path: 'pkg/z.ts', bytes: 300 },
      ],
      parts: [
        ['pkg/z.ts', 'pkg/a/one.ts'],
        ['pkg/b/one.ts', 'pkg/b/two.ts'],
      ],
      directories: [['pkg', 'pkg/a'], ['pkg/b']],
      tooLarge: [],
    },
    {
      label: 'lists a file over the limit as too large and keeps it out of every part',
      maxBytes: 1000,
      files: [
        { path: 'big/huge.bin', bytes: 1500 },
        { path: 'src/a.ts', bytes: 200 },
      ],
      parts: [['src/a.ts']],
      directories: [['']],
      tooLarge: [{ path: 'big/huge.bin', bytes: 1500 }],
    },
    {
      label: 'returns nothing for an empty diff',
      maxBytes: 1000,
      files: [],
      parts: [],
      directories: [],
      tooLarge: [],
    },
  ];
  for (const { label, maxBytes, files, parts, directories, tooLarge } of cases) {
    it(label, () => {
      const result = splitDiffIntoParts({ diff: diffOf(files), maxBytes });
      assert.deepEqual(
        result.parts.map((part) => part.files.map((file) => file.path)),
        parts,
      );
      assert.deepEqual(
        result.parts.map((part) => part.directories),
        directories,
      );
      assert.deepEqual(result.tooLarge, tooLarge);
      for (const [position, part] of result.parts.entries()) {
        assert.equal(part.index, position + 1);
        assert.ok(part.bytes <= maxBytes);
        assert.equal(part.bytes, Buffer.byteLength(part.diff));
        assert.equal(part.diff, part.files.map((file) => file.text).join(''));
      }
      const seen = [...result.parts.flatMap((part) => part.files), ...result.tooLarge].map((file) => file.path);
      assert.deepEqual(
        [...seen].sort(),
        files.map((file) => file.path).sort(),
      );
    });
  }
});

const threeLineDiff = (path) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -0,0 +1,3 @@', '+a', '+b', '+c', ''].join(
    '\n',
  );

const FULL_DIFF = ['a.ts', 'b.ts'].map(threeLineDiff).join('');

const partOf = (...paths) => ({ files: paths.map((path) => ({ path })) });

const comment = (path, line, severity, body = severity) => ({ path, line, severity, body });

describe('mergePartComments', () => {
  const cases = [
    {
      label: 'drops and counts a comment on a file of another part',
      partResults: [
        { part: partOf('a.ts'), comments: [comment('a.ts', 1, 'low'), comment('b.ts', 2, 'high')] },
        { part: partOf('b.ts'), comments: [] },
      ],
      maxComments: 10,
      kept: ['a.ts:1:low:low'],
      droppedOutsidePart: 1,
      droppedOutsideDiff: 0,
      droppedOverCap: 0,
    },
    {
      label: 'merges a path and line from two parts into the most severe comment',
      partResults: [
        { part: partOf('a.ts'), comments: [comment('a.ts', 2, 'high', 'one')] },
        {
          part: partOf('a.ts', 'b.ts'),
          comments: [
            comment('a.ts', 2, 'medium', 'two'),
            comment('b.ts', 1, 'low'),
            comment('a.ts', 2, 'high', 'three'),
          ],
        },
      ],
      maxComments: 10,
      kept: ['a.ts:2:high:one', 'b.ts:1:low:low'],
      droppedOutsidePart: 0,
      droppedOutsideDiff: 0,
      droppedOverCap: 0,
    },
    {
      label: 'applies one cap across parts, ranked by severity',
      partResults: [
        { part: partOf('a.ts'), comments: [comment('a.ts', 1, 'low'), comment('a.ts', 2, 'medium')] },
        {
          part: partOf('b.ts'),
          comments: [
            comment('b.ts', 1, 'critical'),
            comment('b.ts', 2, 'high'),
            comment('b.ts', 3, 'low'),
            comment('b.ts', 9, 'critical'),
          ],
        },
      ],
      maxComments: 2,
      kept: ['b.ts:1:critical:critical', 'b.ts:2:high:high'],
      droppedOutsidePart: 0,
      droppedOutsideDiff: 1,
      droppedOverCap: 3,
    },
  ];
  for (const { label, partResults, maxComments, kept, ...dropped } of cases) {
    it(label, () => {
      const result = mergePartComments({ partResults, fullDiff: FULL_DIFF, maxComments });
      assert.deepEqual(
        result.comments.map(({ path, line, severity, body }) => `${path}:${line}:${severity}:${body}`),
        kept,
      );
      assert.deepEqual(
        {
          droppedOutsidePart: result.droppedOutsidePart,
          droppedOutsideDiff: result.droppedOutsideDiff,
          droppedOverCap: result.droppedOverCap,
        },
        dropped,
      );
    });
  }
});
