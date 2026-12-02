import { rightLinesByPath, splitDiffByFile } from './diff.mjs';
import { SEVERITIES, selectComments } from './review-result.mjs';

const sumBytes = (items) => items.reduce((total, item) => total + item.bytes, 0);

const packGreedy = ({ items, maxBytes }) => {
  const groups = [];
  let current = [];
  let currentBytes = 0;
  for (const item of items) {
    if (current.length > 0 && currentBytes + item.bytes > maxBytes) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += item.bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
};

const newNode = (path) => ({ path, files: [], children: new Map(), bytes: 0 });

const buildTree = (files) => {
  const root = newNode('');
  for (const file of files) {
    let node = root;
    node.bytes += file.bytes;
    for (const segment of file.path.split('/').slice(0, -1)) {
      const childPath = node.path ? `${node.path}/${segment}` : segment;
      if (!node.children.has(segment)) node.children.set(segment, newNode(childPath));
      node = node.children.get(segment);
      node.bytes += file.bytes;
    }
    node.files.push(file);
  }
  return root;
};

const sortedChildren = (node) =>
  [...node.children.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, child]) => child);

const subtreeFiles = (node) => [...node.files, ...sortedChildren(node).flatMap(subtreeFiles)];

const unitsOf = ({ node, maxBytes }) => {
  if (node.bytes <= maxBytes) return [{ directory: node.path, files: subtreeFiles(node), bytes: node.bytes }];
  const ownUnits = packGreedy({ items: node.files, maxBytes }).map((files) => ({
    directory: node.path,
    files,
    bytes: sumBytes(files),
  }));
  return [...ownUnits, ...sortedChildren(node).flatMap((child) => unitsOf({ node: child, maxBytes }))];
};

export const splitDiffIntoParts = ({ diff, maxBytes }) => {
  const files = splitDiffByFile(diff).map((file) => ({ ...file, bytes: Buffer.byteLength(file.text) }));
  const tooLarge = files.filter((file) => file.bytes > maxBytes).map(({ path, bytes }) => ({ path, bytes }));
  const fitting = files.filter((file) => file.bytes <= maxBytes);
  if (fitting.length === 0) return { parts: [], tooLarge };
  const units = unitsOf({ node: buildTree(fitting), maxBytes });
  const parts = packGreedy({ items: units, maxBytes }).map((group, position) => {
    const partFiles = group.flatMap((unit) => unit.files);
    return {
      index: position + 1,
      files: partFiles,
      directories: [...new Set(group.map((unit) => unit.directory))],
      bytes: sumBytes(partFiles),
      diff: partFiles.map((file) => file.text).join(''),
    };
  });
  return { parts, tooLarge };
};

const severityRank = (severity) => SEVERITIES.indexOf(severity);

export const mergePartComments = ({ partResults, fullDiff, maxComments }) => {
  const byLocation = new Map();
  let droppedOutsidePart = 0;
  for (const { part, comments } of partResults) {
    const partPaths = new Set(part.files.map((file) => file.path));
    for (const comment of comments) {
      if (!partPaths.has(comment.path)) {
        droppedOutsidePart += 1;
        continue;
      }
      const location = `${comment.path}:${comment.line}`;
      const existing = byLocation.get(location);
      if (!existing || severityRank(comment.severity) < severityRank(existing.severity)) {
        byLocation.set(location, comment);
      }
    }
  }
  return {
    ...selectComments({ comments: [...byLocation.values()], validLines: rightLinesByPath(fullDiff), maxComments }),
    droppedOutsidePart,
  };
};
