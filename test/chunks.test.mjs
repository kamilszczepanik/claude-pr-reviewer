import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { splitDiffIntoParts } from '../scripts/lib/chunks.mjs';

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
