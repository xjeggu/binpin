/**
 * Rewrite unverified downloads to include SHA-256 verification.
 */
import fs from 'node:fs';
import { scanPathsDetailed } from './scan.js';
import { createHashResolver, detectArchPlaceholder } from './checksum.js';
import { unifiedDiff } from './diff.js';
import { tokenize } from './parse.js';

const STREAM_COMMANDS = new Set(['gunzip', 'gzip', 'bzip2', 'bunzip2', 'xz', 'unxz']);

/**
 * @param {string} url
 * @returns {string | null}
 */
function urlBasename(url) {
  const clean = url.split('#')[0].split('?')[0];
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  if (!base) return null;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/**
 * @param {string} raw
 * @returns {'curl' | 'wget' | null}
 */
function findDownloadCommand(raw) {
  const tokens = tokenize(raw, new Map(), () => 1);
  for (const token of tokens) {
    const value = token.value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) continue;
    if (['sudo', 'env', 'command', 'exec', 'nohup', 'time'].includes(value)) continue;
    if (value.startsWith('-')) continue;
    const base = value.split('/').pop();
    if (base === 'curl' || base === 'wget') return base;
    return null;
  }
  return null;
}

/**
 * @param {string} raw
 * @param {RegExp} regex
 * @param {string} replacement
 * @returns {string | null}
 */
function replaceExistingFlag(raw, regex, replacement) {
  if (!regex.test(raw)) return null;
  return raw.replace(regex, (match, lead) => `${lead || ''}${replacement}`);
}

/**
 * @param {string} raw
 * @param {string} temp
 * @returns {string}
 */
function addCurlOutput(raw, temp) {
  const regex = /(^|\s)(?:-o\s+-|-o-|--output(?:=|\s+)-)(?=\s|$)/;
  const replaced = replaceExistingFlag(raw, regex, `-o ${temp}`);
  if (replaced !== null) return replaced;
  return `${raw} -o ${temp}`;
}

/**
 * @param {string} raw
 * @param {string} temp
 * @returns {string}
 */
function addWgetOutput(raw, temp) {
  const separated = /(^|\s)(?:-O\s+-|--output-document(?:=|\s+)-)(?=\s|$)/;
  const replaced = replaceExistingFlag(raw, separated, `-O ${temp}`);
  if (replaced !== null) return replaced;

  const cluster = /(^|\s)-([A-Za-z]*)O-(?=\s|$)/;
  if (cluster.test(raw)) {
    return raw.replace(cluster, (match, lead, flags) => {
      const prefix = flags ? `-${flags} ` : '';
      return `${lead}${prefix}-O ${temp}`;
    });
  }
  return `${raw} -O ${temp}`;
}

/**
 * @param {string} raw
 * @param {string} temp
 * @returns {string}
 */
function addTarFile(raw, temp) {
  const regex = /(^|\s)(?:-f\s+-|-f-|--file(?:=|\s+)-)(?=\s|$)/;
  const replaced = replaceExistingFlag(raw, regex, `-f ${temp}`);
  if (replaced !== null) return replaced;
  return `${raw} -f ${temp}`;
}

/**
 * @param {string} raw
 * @param {string} temp
 * @returns {string}
 */
function addStdinRedirect(raw, temp) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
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
    if (ch === '|') {
      const left = raw.slice(0, i).trimEnd();
      const right = raw.slice(i);
      return `${left} < ${temp} ${right}`;
    }
  }
  return `${raw} < ${temp}`;
}

/**
 * @param {string} hash
 * @param {string} file
 * @returns {string}
 */
function singleVerify(hash, file) {
  return `echo "${hash}  ${file}" | sha256sum -c -`;
}

/**
 * Build a case statement that selects the hash for the current architecture.
 * @param {{expr: string, amd64: string, arm64: string}} arch
 * @param {{amd64: string, arm64: string}} hashes
 * @param {string} file
 * @returns {string}
 */
function buildArchVerify(arch, hashes, file) {
  return `case "${arch.expr}" in ${arch.amd64}) _binpin_sha=${hashes.amd64} ;; ${arch.arm64}) _binpin_sha=${hashes.arm64} ;; *) echo "binpin: unsupported architecture: ${arch.expr}" >&2; exit 1 ;; esac && echo "$_binpin_sha  ${file}" | sha256sum -c -`;
}

/**
 * Collect resolved variable pairs referenced by the raw URL.
 * @param {object} finding
 * @returns {string[]}
 */
function collectPinnedVars(finding) {
  const rawUrl = finding.rawUrl || '';
  const vars = finding._vars instanceof Map ? finding._vars : new Map();
  const names = [];
  const add = (name) => {
    if (name && !names.includes(name)) names.push(name);
  };

  let match;
  const expression = /\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
  while ((match = expression.exec(rawUrl))) add(match[1]);

  const braced = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
  while ((match = braced.exec(rawUrl))) add(match[1]);

  const bare = /\$([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((match = bare.exec(rawUrl))) add(match[1]);

  const pairs = [];
  for (const name of names) {
    if (vars.has(name)) {
      const value = vars.get(name);
      if (value !== undefined) pairs.push(`${name}=${value}`);
    }
  }
  return pairs;
}

/**
 * @param {string} content
 * @param {number} lineNo
 * @returns {{startOffset: number, indent: string, eol: string} | null}
 */
function getLineInfo(content, lineNo) {
  const lines = content.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let text = raw;
    let eol = '';
    if (i < lines.length - 1) {
      if (raw.endsWith('\r')) {
        text = raw.slice(0, -1);
        eol = '\r\n';
      } else {
        eol = '\n';
      }
    } else if (raw.endsWith('\r')) {
      text = raw.slice(0, -1);
    }
    if (i + 1 === lineNo) {
      const indentMatch = text.match(/^\s*/);
      return {
        startOffset: offset,
        indent: indentMatch ? indentMatch[0] : '',
        eol,
      };
    }
    offset += raw.length + 1;
  }
  return null;
}

/**
 * @param {string} content
 * @param {{start: number, end: number, text: string}[]} edits
 * @returns {string}
 */
function applyEdits(content, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let result = content;
  for (const edit of sorted) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/**
 * Plan and apply pin rewrites for the given paths.
 * @param {string[]} paths
 * @param {{cwd?: string, ignore?: string[], write?: boolean, fetch?: typeof fetch, env?: Record<string, string | undefined>, resolver?: {resolve: Function, resolveArch: Function}}} [options]
 * @returns {Promise<{results: object[], diffs: {file: string, diff: string}[]}>}
 */
export async function pinPaths(paths, options = {}) {
  const cwd = options.cwd || process.cwd();
  const write = Boolean(options.write);
  const resolver = options.resolver || createHashResolver({
    fetch: options.fetch,
    env: options.env,
    token: options.token,
  });
  const findings = scanPathsDetailed(paths.length ? paths : ['.'], {
    cwd,
    ignore: options.ignore || [],
  });
  const contentCache = new Map();
  const editsByFile = new Map();
  const resultsByAbs = new Map();
  const results = [];

  for (const finding of findings) {
    const result = {
      file: finding.file,
      line: finding.line,
      url: finding.url,
      rawUrl: finding.rawUrl,
      kind: finding.kind,
      status: 'not-pinned',
      source: null,
      hash: null,
      hashes: null,
      reason: null,
      warning: null,
      diff: null,
    };
    results.push(result);
    if (!resultsByAbs.has(finding.absPath)) resultsByAbs.set(finding.absPath, []);
    resultsByAbs.get(finding.absPath).push(result);

    if (!finding.fixable || finding.kind === 'pipe-to-shell' || finding.kind === 'stale-pin') {
      if (finding.kind === 'pipe-to-shell') {
        result.reason = 'pipe-to-shell install scripts are not rewritten';
      } else if (finding.kind === 'stale-pin') {
        result.reason = 'stale pin: variable value differs from the pinned comment';
      } else {
        result.reason = 'finding is not fixable';
      }
      continue;
    }

    const rewriteType = finding._rewriteType;
    if (!rewriteType) {
      result.reason = 'unsupported download form';
      continue;
    }
    if (rewriteType === 'command-pipe' && !finding._pipeStdout) {
      result.reason = 'unsupported pipeline form';
      continue;
    }

    const arch = detectArchPlaceholder(finding.rawUrl || finding.url);
    let hash = null;
    let hashes = null;
    let source = null;
    let warning = null;

    if (arch) {
      if (rewriteType === 'dockerfile-add') {
        result.reason = 'not fixable: unresolved architecture';
        continue;
      }
      const archResult = await resolver.resolveArch(finding.url, arch);
      if (!archResult.ok) {
        result.reason = archResult.error || 'not fixable: unresolved architecture';
        continue;
      }
      hashes = archResult.hashes;
      source = archResult.source;
    } else {
      const resolved = await resolver.resolve(finding.url);
      if (!resolved.ok) {
        result.reason = resolved.error || 'download failed';
        continue;
      }
      hash = resolved.hash;
      source = resolved.source;
      if (source === 'computed') {
        warning = `computed sha256 for ${finding.url} (trust on first use)`;
      }
    }

    let content;
    if (contentCache.has(finding.absPath)) {
      content = contentCache.get(finding.absPath);
    } else {
      try {
        content = fs.readFileSync(finding.absPath, 'utf8');
        contentCache.set(finding.absPath, content);
      } catch (error) {
        result.reason = `cannot read file: ${error.message}`;
        continue;
      }
    }

    const edits = [];
    const pinnedVars = collectPinnedVars(finding);
    if (pinnedVars.length) {
      const lineNo = finding._commandStartLine || finding.line;
      const info = getLineInfo(content, lineNo);
      if (info) {
        edits.push({
          start: info.startOffset,
          end: info.startOffset,
          text: `${info.indent}# binpin: sha256 pinned for ${pinnedVars.join(' ')}${info.eol || '\n'}`,
        });
      }
    }

    const verifyFor = (filePath) => (
      arch ? buildArchVerify(arch, hashes, filePath) : singleVerify(hash, filePath)
    );

    let edit = null;
    if (rewriteType === 'dockerfile-add') {
      if (typeof finding._insertOffset !== 'number') {
        result.reason = 'unsupported ADD form';
        continue;
      }
      edit = {
        start: finding._insertOffset,
        end: finding._insertOffset,
        text: `--checksum=sha256:${hash} `,
      };
    } else if (rewriteType === 'command-file') {
      if (typeof finding._insertOffset !== 'number' || !finding._target) {
        result.reason = 'unsupported download form';
        continue;
      }
      edit = {
        start: finding._insertOffset,
        end: finding._insertOffset,
        text: ` && ${verifyFor(finding._target)}`,
      };
    } else if (rewriteType === 'command-pipe') {
      if (!finding._downloadRaw || !finding._extractRaw || typeof finding._replaceStart !== 'number' ||
          typeof finding._replaceEnd !== 'number') {
        result.reason = 'unsupported pipeline form';
        continue;
      }
      const base = urlBasename(finding.url);
      if (!base) {
        result.reason = 'cannot determine file name from URL';
        continue;
      }
      const temp = `/tmp/binpin.${base}`;
      const downloadCommand = findDownloadCommand(finding._downloadRaw);
      if (!downloadCommand) {
        result.reason = 'unsupported download command';
        continue;
      }
      let download = finding._downloadRaw;
      if (downloadCommand === 'curl') download = addCurlOutput(download, temp);
      else download = addWgetOutput(download, temp);

      let extract = finding._extractRaw;
      if (finding._extractCommand === 'tar') {
        extract = addTarFile(extract, temp);
      } else if (STREAM_COMMANDS.has(finding._extractCommand)) {
        extract = addStdinRedirect(extract, temp);
      } else {
        result.reason = `unsupported pipeline command: ${finding._extractCommand}`;
        continue;
      }

      const verify = verifyFor(temp);
      const replacement = `${download} && ${verify} && ${extract} && rm -f ${temp}`;
      edit = {
        start: finding._replaceStart,
        end: finding._replaceEnd,
        text: replacement,
      };
    } else {
      result.reason = 'unsupported download form';
      continue;
    }

    edits.push(edit);
    result.status = 'pinned';
    result.source = source;
    result.hash = hash;
    result.hashes = hashes;
    result.warning = warning;

    if (!editsByFile.has(finding.absPath)) {
      editsByFile.set(finding.absPath, { displayFile: finding.file, edits: [] });
    }
    editsByFile.get(finding.absPath).edits.push(...edits);
  }

  const diffs = [];
  for (const [absPath, group] of editsByFile) {
    const content = contentCache.get(absPath);
    if (content === undefined) continue;
    const newContent = applyEdits(content, group.edits);
    if (newContent === content) continue;
    const diff = unifiedDiff(group.displayFile, content, newContent);
    diffs.push({ file: group.displayFile, diff });
    if (write) {
      fs.writeFileSync(absPath, newContent, 'utf8');
    } else {
      for (const result of resultsByAbs.get(absPath) || []) {
        if (result.status === 'pinned') result.diff = diff;
      }
    }
  }

  return { results, diffs };
}
