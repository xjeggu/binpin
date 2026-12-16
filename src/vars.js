/**
 * Variable expansion helpers for shell, Dockerfile and workflow inputs.
 */

/**
 * @param {Map<string, string> | Record<string, string>} vars
 * @returns {Map<string, string>}
 */
function toMap(vars) {
  if (vars instanceof Map) return vars;
  return new Map(Object.entries(vars || {}));
}

/**
 * Expand one pass of variables.
 * @param {string} input
 * @param {Map<string, string>} vars
 * @param {boolean} respectQuotes
 * @returns {string}
 */
function expandOnce(input, vars, respectQuotes) {
  let out = '';
  let i = 0;
  let quote = null;

  while (i < input.length) {
    const ch = input[i];

    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length) {
        out += ch + input[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        out += ch;
        i++;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      if (respectQuotes) quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      out += ch + input[i + 1];
      i += 2;
      continue;
    }

    if (ch === '$' && input[i + 1] === '{' && input[i + 2] === '{') {
      const rest = input.slice(i);
      const m = /^\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/.exec(rest);
      if (m) {
        const value = vars.get(m[1]);
        if (value !== undefined) {
          out += value;
          i += m[0].length;
          continue;
        }
      }
      out += ch;
      i++;
      continue;
    }

    if (ch === '$' && input[i + 1] === '(') {
      const close = input.indexOf(')', i + 2);
      if (close !== -1) {
        const inner = input.slice(i + 2, close);
        const simple = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner);
        if (simple && vars.has(simple[1])) {
          out += vars.get(simple[1]);
          i = close + 1;
          continue;
        }
      }
    }

    if (ch === '{' && input[i + 1] === '{') {
      const rest = input.slice(i);
      const m = /^\{\{\s*\.?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/.exec(rest);
      if (m && vars.has(m[1])) {
        out += vars.get(m[1]);
        i += m[0].length;
        continue;
      }
    }

    if (ch === '$' && input[i + 1] === '{') {
      const end = input.indexOf('}', i + 2);
      if (end !== -1) {
        const inner = input.slice(i + 2, end);
        const simple = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner);
        if (simple) {
          const value = vars.get(simple[1]);
          if (value !== undefined) {
            out += value;
            i = end + 1;
            continue;
          }
          out += input.slice(i, end + 1);
          i = end + 1;
          continue;
        }
        const op = /^([A-Za-z_][A-Za-z0-9_]*)(:-|:=|:\+|-|\+|=)([\s\S]*)$/.exec(inner);
        if (op) {
          const [, name, operator, word] = op;
          const value = vars.get(name);
          const isSet = value !== undefined;
          const isNonEmpty = isSet && value !== '';
          if (operator === ':-' || operator === '=' || operator === ':=') {
            if (isNonEmpty) {
              out += value;
            } else {
              out += expandVars(word, vars, { respectQuotes: false });
            }
          } else if (operator === '-') {
            if (isSet) out += value;
            else out += expandVars(word, vars, { respectQuotes: false });
          } else if (operator === ':+') {
            if (isNonEmpty) out += expandVars(word, vars, { respectQuotes: false });
          } else if (operator === '+') {
            if (isSet) out += expandVars(word, vars, { respectQuotes: false });
          }
          i = end + 1;
          continue;
        }
        out += input.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }

    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(input.slice(i));
      if (m) {
        const value = vars.get(m[1]);
        if (value !== undefined) {
          out += value;
        } else {
          out += m[0];
        }
        i += m[0].length;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Expand shell-style variables in a string.
 * Supports $VAR, ${VAR}, ${VAR:-default}, ${VAR-default}, ${VAR:+alt}
 * and GitHub Actions ${{ env.NAME }}. Unknown variables are kept as written.
 * @param {string} input
 * @param {Map<string, string> | Record<string, string>} vars
 * @param {{respectQuotes?: boolean}} [options]
 * @returns {string}
 */
export function expandVars(input, vars, options = {}) {
  const map = toMap(vars);
  const respectQuotes = options.respectQuotes !== false;
  let current = input;
  for (let round = 0; round < 5; round++) {
    const next = expandOnce(current, map, respectQuotes);
    if (next === current) return next;
    current = next;
  }
  return current;
}

/**
 * Parse a shell-style NAME=value assignment token.
 * @param {string} token
 * @returns {{name: string, value: string} | null}
 */
export function parseAssignment(token) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(token);
  if (!m) return null;
  return { name: m[1], value: m[2] };
}

/**
 * Remove one pair of matching quotes around a scalar value.
 * @param {string} value
 * @returns {string}
 */
export function stripQuotes(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}
