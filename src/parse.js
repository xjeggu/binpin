/**
 * Low-level line, token and command segment helpers.
 */
import { expandVars } from './vars.js';

/**
 * Build a function that maps a local offset to an original file line.
 * @param {{start: number, line: number}[]} marks
 * @returns {(offset: number) => number}
 */
export function makeLineAt(marks) {
  return (offset) => {
    let line = marks.length ? marks[0].line : 1;
    for (const mark of marks) {
      if (mark.start <= offset) line = mark.line;
      else break;
    }
    return line;
  };
}

/**
 * Split source text into physical line parts with absolute offsets.
 * @param {string} content
 * @returns {{text: string, line: number, sourceStart: number}[]}
 */
export function splitSourceLines(content) {
  const parts = [];
  let start = 0;
  let line = 1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      let end = i;
      if (end > start && content[end - 1] === '\r') end--;
      parts.push({ text: content.slice(start, end), line, sourceStart: start });
      start = i + 1;
      line++;
    }
  }
  let end = content.length;
  if (end > start && content[end - 1] === '\r') end--;
  parts.push({ text: content.slice(start, end), line, sourceStart: start });
  return parts;
}

/**
 * @param {{text?: string, pieces: {joinedStart: number, sourceStart: number, length: number}[], marks: {start: number, line: number}[]}} current
 */
function finalizeLogical(current) {
  const pieces = current.pieces;
  const offsetAt = (index) => {
    if (!pieces.length) return 0;
    for (let i = pieces.length - 1; i >= 0; i--) {
      const piece = pieces[i];
      if (index >= piece.joinedStart) {
        return piece.sourceStart + Math.min(index - piece.joinedStart, piece.length);
      }
    }
    return pieces[0].sourceStart;
  };
  const endAt = (index) => {
    if (index <= 0) return offsetAt(0);
    const target = index - 1;
    for (let i = pieces.length - 1; i >= 0; i--) {
      const piece = pieces[i];
      if (target >= piece.joinedStart && target < piece.joinedStart + piece.length) {
        return piece.sourceStart + (target - piece.joinedStart) + 1;
      }
    }
    return offsetAt(index);
  };
  return {
    text: current.text,
    lineAt: makeLineAt(current.marks),
    offsetAt,
    endAt,
  };
}

/**
 * Join physical line parts into logical lines, keeping line numbers and
 * absolute source offsets.
 * @param {{text: string, line: number, sourceStart: number}[]} parts
 * @returns {{text: string, lineAt: (offset: number) => number, offsetAt: (index: number) => number, endAt: (index: number) => number}[]}
 */
export function buildLogicalLines(parts) {
  const result = [];
  let current = null;

  for (const part of parts) {
    const trailing = part.text.match(/\\+$/);
    const continued = trailing ? trailing[0].length % 2 === 1 : false;
    const content = continued ? part.text.slice(0, -1) : part.text;

    if (!current) current = { text: '', pieces: [], marks: [] };
    if (!current.marks.length || current.marks[current.marks.length - 1].line !== part.line) {
      current.marks.push({ start: current.text.length, line: part.line });
    }
    if (content.length) {
      current.pieces.push({
        joinedStart: current.text.length,
        sourceStart: part.sourceStart,
        length: content.length,
      });
      current.text += content;
    }
    if (continued) {
      current.pieces.push({
        joinedStart: current.text.length,
        sourceStart: part.sourceStart + content.length,
        length: 1,
      });
      current.text += ' ';
    } else {
      result.push(finalizeLogical(current));
      current = null;
    }
  }

  if (current) result.push(finalizeLogical(current));
  return result;
}

/**
 * Join backslash-continued lines into logical lines while keeping line numbers.
 * @param {string} text
 * @param {number} startLine 1-based line number of the first line in text
 * @returns {{text: string, lineAt: (offset: number) => number}[]}
 */
export function joinBackslashLines(text, startLine = 1) {
  const parts = splitSourceLines(text).map((part) => ({
    ...part,
    line: part.line + startLine - 1,
  }));
  return buildLogicalLines(parts).map((line) => ({ text: line.text, lineAt: line.lineAt }));
}

/**
 * Tokenize a shell-like command segment. Quotes are removed, variables are
 * expanded into `value`, and `raw` keeps the unexpanded text.
 * @param {string} input
 * @param {Map<string, string> | Record<string, string>} vars
 * @param {(offset: number) => number} lineAt
 * @returns {{raw: string, value: string, line: number, start: number, end: number, pipe?: boolean}[]}
 */
export function tokenize(input, vars = new Map(), lineAt = () => 1) {
  const map = vars instanceof Map ? vars : new Map(Object.entries(vars || {}));
  const tokens = [];
  let i = 0;

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;

    if (input[i] === '|' && input[i + 1] !== '|') {
      tokens.push({ raw: '|', value: '|', line: lineAt(i), start: i, end: i + 1, pipe: true });
      i++;
      continue;
    }

    const start = i;
    let raw = '';
    const parts = [];

    const add = (ch, expand) => {
      const last = parts[parts.length - 1];
      if (last && last.expand === expand) last.text += ch;
      else parts.push({ text: ch, expand });
    };

    let quote = null;
    while (i < input.length) {
      const ch = input[i];
      if (!quote && (/\s/.test(ch) || ch === '|')) break;

      if (quote === "'") {
        if (ch === "'") {
          quote = null;
          i++;
          continue;
        }
        raw += ch;
        add(ch, false);
        i++;
        continue;
      }

      if (quote === '"') {
        if (ch === '"') {
          quote = null;
          i++;
          continue;
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        i++;
        continue;
      }

      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        raw += next;
        add(next, false);
        i += 2;
        continue;
      }

      raw += ch;
      add(ch, true);
      i++;
    }

    const value = parts
      .map((part) => (part.expand ? expandVars(part.text, map, { respectQuotes: false }) : part.text))
      .join('');

    if (raw.length > 0 || parts.length > 0) {
      tokens.push({ raw, value, line: lineAt(start), start, end: i });
    }
  }

  return tokens;
}

/**
 * Split a logical line into commands on &&, || and ; outside quotes.
 * @param {string} text
 * @param {(offset: number) => number} lineAt
 * @param {(offset: number) => number} [offsetAt]
 * @param {(offset: number) => number} [endAt]
 * @returns {{text: string, lineAt: (offset: number) => number, offsetAt?: (offset: number) => number, endAt?: (offset: number) => number}[]}
 */
export function splitSegments(text, lineAt, offsetAt, endAt) {
  const segments = [];

  const push = (start, end) => {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) {
      const segment = {
        text: text.slice(s, e),
        lineAt: (offset) => lineAt(s + offset),
      };
      if (offsetAt) segment.offsetAt = (offset) => offsetAt(s + offset);
      if (endAt) segment.endAt = (offset) => endAt(s + offset);
      segments.push(segment);
    }
  };

  let start = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      push(start, i);
      start = i + 1;
      continue;
    }
    if (ch === '&' && text[i + 1] === '&') {
      push(start, i);
      i++;
      start = i + 1;
      continue;
    }
    if (ch === '|' && text[i + 1] === '|') {
      push(start, i);
      i++;
      start = i + 1;
      continue;
    }
  }
  push(start, text.length);
  return segments;
}

/**
 * Remove an unquoted shell comment starting at '#'.
 * @param {string} text
 * @returns {string}
 */
export function stripShellComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i);
    }
  }
  return text;
}
