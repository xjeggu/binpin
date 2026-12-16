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
 * Join backslash-continued lines into logical lines while keeping line numbers.
 * @param {string} text
 * @param {number} startLine 1-based line number of the first line in text
 * @returns {{text: string, lineAt: (offset: number) => number}[]}
 */
export function joinBackslashLines(text, startLine = 1) {
  const rawLines = text.split(/\r?\n/);
  const result = [];
  let current = null;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = startLine + i;
    let line = rawLines[i];
    const trailing = line.match(/\\+$/);
    const continued = trailing ? trailing[0].length % 2 === 1 : false;
    if (continued) line = line.slice(0, -1);

    if (!current) current = { text: '', marks: [] };
    if (!current.marks.length || current.marks[current.marks.length - 1].line !== lineNo) {
      current.marks.push({ start: current.text.length, line: lineNo });
    }
    current.text += line + (continued ? ' ' : '');

    if (!continued) {
      result.push({ text: current.text, lineAt: makeLineAt(current.marks) });
      current = null;
    }
  }

  if (current) {
    result.push({ text: current.text, lineAt: makeLineAt(current.marks) });
  }
  return result;
}

/**
 * Tokenize a shell-like command segment. Quotes are removed, variables are
 * expanded into `value`, and `raw` keeps the unexpanded text.
 * @param {string} input
 * @param {Map<string, string> | Record<string, string>} vars
 * @param {(offset: number) => number} lineAt
 * @returns {{raw: string, value: string, line: number, pipe?: boolean}[]}
 */
export function tokenize(input, vars = new Map(), lineAt = () => 1) {
  const map = vars instanceof Map ? vars : new Map(Object.entries(vars || {}));
  const tokens = [];
  let i = 0;

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;

    if (input[i] === '|' && input[i + 1] !== '|') {
      tokens.push({ raw: '|', value: '|', line: lineAt(i), pipe: true });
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
      tokens.push({ raw, value, line: lineAt(start) });
    }
  }

  return tokens;
}

/**
 * Split a logical line into commands on &&, || and ; outside quotes.
 * @param {string} text
 * @param {(offset: number) => number} lineAt
 * @returns {{text: string, lineAt: (offset: number) => number}[]}
 */
export function splitSegments(text, lineAt) {
  const segments = [];

  const push = (start, end) => {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) {
      segments.push({
        text: text.slice(s, e),
        lineAt: (offset) => lineAt(s + offset),
      });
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
