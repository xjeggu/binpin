/**
 * Verify already pinned downloads by downloading them again.
 */
import fs from 'node:fs';
import { discoverFiles, createIgnoreMatcher } from './scan.js';
import { resolveFetch, fetchUrlSha256 } from './checksum.js';
import {
  buildLogicalLines,
  splitSourceLines,
  tokenize,
  stripShellComment,
} from './parse.js';
import { expandVars } from './vars.js';

const CONCURRENCY = 4;
const TIMEOUT_MS = 60000;

/**
 * @param {string} value
 * @returns {string}
 */
function unquote(value) {
  const text = String(value).trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * Update a variable map from assignments and pinned comments in a line.
 * @param {string} text
 * @param {Map<string, string>} vars
 */
function collectVars(text, vars) {
  const pinned = /#\s*binpin:\s*sha256 pinned for\s+(.+?)\s*$/.exec(text);
  if (pinned) {
    for (const part of pinned[1].split(/\s+/)) {
      const eq = part.indexOf('=');
      if (eq > 0) vars.set(part.slice(0, eq), part.slice(eq + 1));
    }
  }
  if (text.trim().startsWith('#')) return;

  const assignment = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/g;
  let match;
  while ((match = assignment.exec(text))) {
    const raw = match[2] ?? match[3] ?? match[4] ?? '';
    vars.set(match[1], expandVars(unquote(raw), vars, { respectQuotes: false }));
  }

  const dockerVar = /^\s*(?:ARG|ENV)\s+([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(text);
  if (dockerVar) {
    const raw = dockerVar[2] ?? dockerVar[3] ?? dockerVar[4] ?? '';
    vars.set(dockerVar[1], expandVars(unquote(raw), vars, { respectQuotes: false }));
  }

  const yamlVar = /^\s*([A-Z_][A-Z0-9_]*):\s*("([^"]*)"|'([^']*)'|[^\s#]+)\s*$/.exec(text);
  if (yamlVar) {
    const raw = yamlVar[3] ?? yamlVar[4] ?? yamlVar[2] ?? '';
    vars.set(yamlVar[1], expandVars(unquote(raw), vars, { respectQuotes: false }));
  }
}

/**
 * Find HTTP URLs in a command line with current variables.
 * @param {string} text
 * @param {Map<string, string>} vars
 * @param {{lineAt: (offset: number) => number}} logical
 * @returns {{url: string, raw: string, line: number}[]}
 */
function findUrls(text, vars, logical) {
  const urls = [];
  for (const token of tokenize(text, vars, logical.lineAt)) {
    const value = expandVars(token.raw, vars, { respectQuotes: false });
    if (/^https?:\/\//i.test(value)) {
      urls.push({ url: value, raw: token.raw, line: token.line });
    } else if (/^https?:\/\//i.test(token.value)) {
      urls.push({ url: token.value, raw: token.raw, line: token.line });
    }
  }
  return urls;
}

/**
 * Find pinned download checks in a file.
 * @param {string} file
 * @param {string} content
 * @returns {{file: string, line: number, url: string, expected: string, source: string, arch?: string}[]}
 */
export function findPins(file, content) {
  const items = [];
  const parts = splitSourceLines(content);
  const logicalLines = buildLogicalLines(parts);
  const vars = new Map();

  for (const line of logicalLines) {
    const text = line.text;
    collectVars(text, vars);
    const clean = stripShellComment(text);
    if (!clean.trim()) continue;

    // Dockerfile: ADD --checksum=sha256:<hash> URL dest
    const addMatch = /^\s*ADD\s+([\s\S]*)$/i.exec(clean);
    if (addMatch) {
      const urls = findUrls(addMatch[1], vars, { lineAt: (offset) => line.lineAt(addMatch[0].length - addMatch[1].length + offset) });
      const hashMatch = /--checksum=sha256:([0-9a-fA-F]{64})\b/i.exec(addMatch[1]);
      const separate = /--checksum\s+sha256:([0-9a-fA-F]{64})\b/i.exec(addMatch[1]);
      const hash = hashMatch ? hashMatch[1] : separate ? separate[1] : null;
      if (hash && urls.length) {
        items.push({
          file,
          line: urls[0].line,
          url: urls[0].url,
          expected: hash.toLowerCase(),
          source: 'add-checksum',
        });
        continue;
      }
    }

    // Shell/workflow pin: echo "<hash>  <file>" | sha256sum -c -
    const verifyMatch = /echo\s+(?:"|')([0-9a-fA-F]{64})\s+([^"']+?)(?:"|')\s*\|\s*sha256sum\s+(?:-c|--check)(?=\s|$)/.exec(clean);
    if (verifyMatch) {
      const urls = findUrls(clean, vars, line);
      if (urls.length) {
        items.push({
          file,
          line: urls[0].line,
          url: urls[0].url,
          expected: verifyMatch[1].toLowerCase(),
          source: 'sha256sum',
        });
      }
      continue;
    }

    // Multi-arch pin: case ... _binpin_sha=<hash> ... esac && echo "$_binpin_sha  file" | sha256sum -c -
    const archVerify = /echo\s+"?\$\{?_binpin_sha\}?\s+([^"']+)"?\s*\|\s*sha256sum\s+(?:-c|--check)(?=\s|$)/.exec(clean);
    if (archVerify) {
      const urls = findUrls(clean, vars, line);
      if (urls.length) {
        const archHashes = [];
        const archRegex = /([A-Za-z0-9_-]+)\)\s*_binpin_sha=([0-9a-fA-F]{64})/g;
        let match;
        while ((match = archRegex.exec(clean))) {
          archHashes.push({ arch: match[1], hash: match[2].toLowerCase() });
        }
        for (const entry of archHashes) {
          items.push({
            file,
            line: urls[0].line,
            url: urls[0].url,
            expected: entry.hash,
            source: 'sha256sum',
            arch: entry.arch,
          });
        }
      }
    }
  }

  return items;
}

/**
 * Verify pinned downloads under the given paths.
 * @param {string[]} paths
 * @param {{cwd?: string, ignore?: string[], fetch?: typeof fetch, env?: Record<string, string | undefined>, timeoutMs?: number}} [options]
 * @returns {Promise<{results: object[]}>}
 */
export async function verifyPaths(paths, options = {}) {
  const cwd = options.cwd || process.cwd();
  const ignoreMatcher = createIgnoreMatcher(options.ignore || []);
  const files = discoverFiles(paths.length ? paths : ['.'], { cwd, ignore: ignoreMatcher });
  const fetchImpl = resolveFetch(options.fetch, options.env || process.env);
  const timeoutMs = options.timeoutMs || TIMEOUT_MS;

  const items = [];
  for (const { absPath, displayPath } of files) {
    let content;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;
    for (const item of findPins(displayPath, content)) items.push(item);
  }

  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      const item = items[index];
      const result = {
        file: item.file,
        line: item.line,
        url: item.url,
        expected: item.expected,
        actual: null,
        status: 'error',
        error: null,
        source: item.source,
      };
      if (item.arch) result.arch = item.arch;
      try {
        const actual = await fetchUrlSha256(item.url, fetchImpl, timeoutMs);
        result.actual = actual;
        result.status = actual === item.expected ? 'ok' : 'mismatch';
      } catch (error) {
        result.error = error && error.message ? error.message : String(error);
      }
      results[index] = result;
    }
  };
  const count = Math.min(CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return { results };
}
