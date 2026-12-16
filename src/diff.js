/**
 * Small unified diff helper without dependencies.
 */

/**
 * Compute line diff operations with a longest common subsequence table.
 * @param {string[]} oldLines
 * @param {string[]} newLines
 * @returns {{type: 'equal' | 'delete' | 'insert', line: string}[]}
 */
function diffLines(oldLines, newLines) {
  const n = oldLines.length;
  const m = newLines.length;

  if (n * m > 4_000_000) {
    const ops = [];
    for (const line of oldLines) ops.push({ type: 'delete', line });
    for (const line of newLines) ops.push({ type: 'insert', line });
    return ops;
  }

  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) table[i][j] = table[i + 1][j + 1] + 1;
      else table[i][j] = Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'equal', line: oldLines[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: 'delete', line: oldLines[i] });
      i++;
    } else {
      ops.push({ type: 'insert', line: newLines[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'delete', line: oldLines[i++] });
  while (j < m) ops.push({ type: 'insert', line: newLines[j++] });
  return ops;
}

/**
 * Create a unified diff between two texts.
 * @param {string} filePath
 * @param {string} oldText
 * @param {string} newText
 * @param {number} [context]
 * @returns {string}
 */
export function unifiedDiff(filePath, oldText, newText, context = 3) {
  if (oldText === newText) return '';
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const ops = diffLines(oldLines, newLines);

  const changed = [];
  for (let index = 0; index < ops.length; index++) {
    if (ops[index].type !== 'equal') changed.push(index);
  }
  if (!changed.length) return '';

  const ranges = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (let k = 1; k < changed.length; k++) {
    const nextStart = Math.max(0, changed[k] - context);
    const nextEnd = Math.min(ops.length - 1, changed[k] + context);
    if (nextStart <= end + 1) {
      end = Math.max(end, nextEnd);
    } else {
      ranges.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  ranges.push([start, end]);

  const oldLineAt = new Array(ops.length + 1).fill(0);
  const newLineAt = new Array(ops.length + 1).fill(0);
  let oldCount = 1;
  let newCount = 1;
  for (let index = 0; index < ops.length; index++) {
    oldLineAt[index] = oldCount;
    newLineAt[index] = newCount;
    if (ops[index].type !== 'insert') oldCount++;
    if (ops[index].type !== 'delete') newCount++;
  }
  oldLineAt[ops.length] = oldCount;
  newLineAt[ops.length] = newCount;

  const normalized = String(filePath)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
  const out = [`--- a/${normalized}`, `+++ b/${normalized}`];
  for (const [rangeStart, rangeEnd] of ranges) {
    const slice = ops.slice(rangeStart, rangeEnd + 1);
    let oldLen = 0;
    let newLen = 0;
    for (const op of slice) {
      if (op.type !== 'insert') oldLen++;
      if (op.type !== 'delete') newLen++;
    }
    const oldStart = oldLen === 0 ? oldLineAt[rangeStart] - 1 : oldLineAt[rangeStart];
    const newStart = newLen === 0 ? newLineAt[rangeStart] - 1 : newLineAt[rangeStart];
    out.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`);
    for (const op of slice) {
      const prefix = op.type === 'equal' ? ' ' : op.type === 'delete' ? '-' : '+';
      out.push(prefix + op.line);
    }
  }
  return `${out.join('\n')}\n`;
}
