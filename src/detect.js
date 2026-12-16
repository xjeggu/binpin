/**
 * Detection logic for unverified downloads.
 */
import { expandVars, parseAssignment } from './vars.js';
import {
  buildLogicalLines,
  makeLineAt,
  splitSourceLines,
  tokenize,
  splitSegments,
  stripShellComment,
} from './parse.js';

const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const ARCHIVE_COMMANDS = new Set([
  'tar', 'unzip', '7z', 'gunzip', 'gzip', 'bzip2', 'bunzip2', 'xz', 'unxz',
]);
const PACKAGE_COMMANDS = new Set([
  'dpkg', 'rpm', 'apk', 'apt', 'apt-get', 'yum', 'dnf', 'zypper', 'pacman',
]);
const PREFIX_COMMANDS = new Set(['sudo', 'env', 'command', 'exec', 'nohup', 'time']);

const CURL_LONG_VALUE_OPTS = new Set([
  '--output', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode',
  '--json', '--form', '--form-string', '--user', '--user-agent', '--referer',
  '--cookie', '--cookie-jar', '--request', '--upload-file', '--proxy', '--connect-timeout',
  '--max-time', '--retry', '--retry-delay', '--retry-max-time', '--write-out', '--config',
  '--cacert', '--capath', '--cert', '--key', '--pass', '--resolve', '--interface',
  '--range', '--output-dir', '--url', '--connect-to', '--max-redirs', '--limit-rate',
  '--proxy-user', '--oauth2-bearer', '--aws-sigv4', '--variable',
]);
const CURL_SHORT_VALUE_OPTS = new Set([
  'H', 'd', 'F', 'u', 'A', 'e', 'b', 'c', 'X', 'T', 'x', 'E', 'K', 'r', 'C', 'm', 'w',
  'U', 'Q', 'Y', 'y', 'z', 't',
]);

const WGET_LONG_VALUE_OPTS = new Set([
  '--output-document', '--directory-prefix', '--output-file', '--append-output',
  '--tries', '--timeout', '--wait', '--waitretry', '--user-agent', '--header',
  '--user', '--password', '--http-user', '--http-password', '--post-data',
  '--post-file', '--method', '--body-data', '--body-file', '--ca-certificate',
  '--certificate', '--private-key', '--load-cookies', '--save-cookies', '--limit-rate',
  '--execute', '--input-file', '--base', '--referer', '--level', '--accept', '--reject',
  '--domains', '--exclude-domains', '--quota',
]);
const WGET_SHORT_VALUE_OPTS = new Set([
  'O', 'P', 'o', 'a', 't', 'T', 'w', 'U', 'e', 'i', 'B', 'Q', 'l', 'A', 'R', 'D', 'X',
]);

const INTERNAL_KEYS = [
  '_unitLine', '_commandStartLine', '_rewriteType', '_insertOffset', '_replaceStart',
  '_replaceEnd', '_downloadRaw', '_extractRaw', '_extractCommand', '_pipeStdout',
  '_target', '_vars',
];

/**
 * Split tokens into pipeline stages on unquoted pipe tokens.
 * @param {{raw: string, value: string, line: number, start: number, end: number, pipe?: boolean}[]} tokens
 */
function splitStages(tokens) {
  const stages = [];
  let current = [];
  for (const token of tokens) {
    if (token.pipe) {
      if (current.length) stages.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) stages.push(current);
  return stages;
}

/**
 * Strip leading variable assignments and wrapper commands from a command stage.
 * @param {{raw: string, value: string, line: number, start: number, end: number}[]} tokens
 */
function stripPrefix(tokens) {
  let i = 0;
  const assignments = [];

  while (i < tokens.length) {
    const value = tokens[i].value;
    const assignment = parseAssignment(value);
    if (assignment) {
      assignments.push(assignment);
      i++;
      continue;
    }
    if (PREFIX_COMMANDS.has(value)) {
      i++;
      while (i < tokens.length && tokens[i].value.startsWith('-')) {
        if ((tokens[i].value === '-u' || tokens[i].value === '-g') && i + 1 < tokens.length) {
          i += 2;
        } else {
          i++;
        }
      }
      while (i < tokens.length) {
        const nested = parseAssignment(tokens[i].value);
        if (nested) {
          assignments.push(nested);
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }

  if (i >= tokens.length) {
    return { assignments, name: null, args: [], cmdToken: null };
  }
  const cmdToken = tokens[i];
  const name = cmdToken.value.replace(/^.*\//, '');
  return { assignments, name, args: tokens.slice(i + 1), cmdToken };
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isUrl(value) {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i.test(value);
}

/**
 * Check whether a token looks like an unresolved URL variable.
 * @param {{raw: string, value: string}} token
 * @returns {boolean}
 */
function isUnresolvedUrlToken(token) {
  const value = token.value || token.raw || '';
  if (!value || isUrl(value)) return false;
  return /\$/.test(value);
}

/**
 * Check whether a file name is data or metadata, not an executable or archive.
 * @param {string} name
 * @returns {boolean}
 */
function isDataFile(name) {
  if (!name) return false;
  const clean = name.split(/[?#]/)[0];
  const base = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase();
  if (!base) return false;
  if (/\.(?:json|json\.gz|service|conf|txt|md|ya?ml|asc|sig|sha256)$/.test(base)) return true;
  if (/^(?:packages(?:\.(?:gz|bz2|xz))?|release(?:\.gpg)?|inrelease|repomd\.xml)$/.test(base)) {
    return true;
  }
  return false;
}

/**
 * @param {string} url
 * @returns {string | null}
 */
function urlBasename(url) {
  let value = url.split('#')[0].split('?')[0];
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const base = value.slice(value.lastIndexOf('/') + 1);
  if (!base) return null;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/**
 * @param {string} p
 * @returns {string}
 */
function pathBasename(p) {
  const trimmed = p.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/**
 * @param {string} p
 * @returns {string}
 */
function stripDotSlash(p) {
  return p.startsWith('./') ? p.slice(2) : p;
}

/**
 * @param {string} tokenValue
 * @param {string} target
 * @returns {boolean}
 */
function matchesFile(tokenValue, target) {
  const tv = stripDotSlash(tokenValue.replace(/^["']|["']$/g, ''));
  const tt = stripDotSlash(target);
  if (tv === tt) return true;
  const tb = pathBasename(tt);
  if (!tb) return false;
  return pathBasename(tv) === tb;
}

/**
 * @param {string} target
 * @returns {boolean}
 */
function isBinPath(target) {
  return /^\/(?:usr\/local\/)?s?bin\//.test(target);
}

/**
 * Parse curl arguments for URLs and output behaviour.
 * @param {{raw: string, value: string, line: number}[]} args
 */
function parseCurl(args) {
  const urls = [];
  const unresolved = [];
  let mode = 'stdout';
  let outputPath = null;
  let outputPathRaw = null;
  let outputDir = null;

  const setOutput = (value, raw) => {
    outputPath = value;
    outputPathRaw = raw === undefined ? value : raw;
    mode = value === '-' ? 'stdout' : 'file';
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const value = token.value;

    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) {
        if (isUrl(args[j].value)) urls.push(args[j]);
      }
      break;
    }

    if (value.startsWith('--')) {
      if (value === '--output') {
        const next = args[++i];
        if (next) setOutput(next.value, next.raw);
        continue;
      }
      if (value.startsWith('--output=')) {
        setOutput(value.slice('--output='.length), value.slice('--output='.length));
        continue;
      }
      if (value === '--remote-name' || value === '--remote-name-all') {
        if (mode === 'stdout') mode = 'remote';
        continue;
      }
      if (value === '--output-dir') {
        const next = args[++i];
        if (next) outputDir = next.value;
        continue;
      }
      if (value.startsWith('--output-dir=')) {
        outputDir = value.slice('--output-dir='.length);
        continue;
      }
      if (value === '--url') {
        const next = args[++i];
        if (next && isUrl(next.value)) urls.push(next);
        continue;
      }
      if (CURL_LONG_VALUE_OPTS.has(value) && i + 1 < args.length) i++;
      continue;
    }

    if (value.startsWith('-') && value.length > 1) {
      let j = 1;
      while (j < value.length) {
        const flag = value[j];
        if (flag === 'o') {
          const rest = value.slice(j + 1);
          if (rest) {
            setOutput(rest, rest);
          } else if (i + 1 < args.length) {
            i++;
            setOutput(args[i].value, args[i].raw);
          }
          break;
        }
        if (flag === 'O') {
          if (mode === 'stdout') mode = 'remote';
          j++;
          continue;
        }
        if (CURL_SHORT_VALUE_OPTS.has(flag)) {
          const rest = value.slice(j + 1);
          if (!rest && i + 1 < args.length) i++;
          break;
        }
        j++;
      }
      continue;
    }

    if (isUrl(value)) urls.push(token);
    else if (isUnresolvedUrlToken(token)) unresolved.push(token);
  }

  return { urls, unresolved, mode, path: outputPath, rawPath: outputPathRaw, dir: outputDir };
}

/**
 * Parse wget arguments for URLs and output behaviour.
 * @param {{raw: string, value: string, line: number}[]} args
 */
function parseWget(args) {
  const urls = [];
  const unresolved = [];
  let mode = 'remote';
  let outputPath = null;
  let outputPathRaw = null;
  let prefix = null;

  const setOutput = (value, raw) => {
    outputPath = value;
    outputPathRaw = raw === undefined ? value : raw;
    mode = value === '-' ? 'stdout' : 'file';
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const value = token.value;

    if (value === '--') {
      for (let j = i + 1; j < args.length; j++) {
        if (isUrl(args[j].value)) urls.push(args[j]);
      }
      break;
    }

    if (value.startsWith('--')) {
      if (value === '--output-document') {
        const next = args[++i];
        if (next) setOutput(next.value, next.raw);
        continue;
      }
      if (value.startsWith('--output-document=')) {
        setOutput(value.slice('--output-document='.length), value.slice('--output-document='.length));
        continue;
      }
      if (value === '--directory-prefix') {
        const next = args[++i];
        if (next) prefix = next.value;
        continue;
      }
      if (value.startsWith('--directory-prefix=')) {
        prefix = value.slice('--directory-prefix='.length);
        continue;
      }
      if (WGET_LONG_VALUE_OPTS.has(value) && i + 1 < args.length) i++;
      continue;
    }

    if (value.startsWith('-') && value.length > 1) {
      let j = 1;
      while (j < value.length) {
        const flag = value[j];
        if (flag === 'O') {
          const rest = value.slice(j + 1);
          if (rest) {
            setOutput(rest, rest);
          } else if (i + 1 < args.length) {
            i++;
            setOutput(args[i].value, args[i].raw);
          }
          break;
        }
        if (flag === 'P') {
          const rest = value.slice(j + 1);
          if (rest) {
            prefix = rest;
          } else if (i + 1 < args.length) {
            i++;
            prefix = args[i].value;
          }
          break;
        }
        if (WGET_SHORT_VALUE_OPTS.has(flag)) {
          const rest = value.slice(j + 1);
          if (!rest && i + 1 < args.length) i++;
          break;
        }
        j++;
      }
      continue;
    }

    if (isUrl(value)) urls.push(token);
    else if (isUnresolvedUrlToken(token)) unresolved.push(token);
  }

  return { urls, unresolved, mode, path: outputPath, rawPath: outputPathRaw, dir: prefix };
}

/**
 * Classify the commands after a download in a pipeline.
 * @param {{value: string}[]} stages
 * @returns {'pipe-to-shell' | 'archive' | 'binary' | 'package' | null}
 */
function classifyPipeStages(stages) {
  let shell = false;
  let archive = false;
  let binary = false;
  let pkg = false;

  for (const stage of stages) {
    const info = stripPrefix(stage);
    if (!info.name) continue;
    if (SHELL_COMMANDS.has(info.name)) shell = true;
    else if (ARCHIVE_COMMANDS.has(info.name)) archive = true;
    else if (PACKAGE_COMMANDS.has(info.name)) pkg = true;
    else if (info.name === 'install') binary = true;
  }

  if (shell) return 'pipe-to-shell';
  if (archive) return 'archive';
  if (pkg) return 'package';
  if (binary) return 'binary';
  return null;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isVerificationText(text) {
  if (/\bsha(?:256|512)sum\b/.test(text)) return true;
  if (/\bshasum\b/.test(text)) return true;
  if (/\bopenssl\b/.test(text) && /(?:^|\s)(?:dgst\s+)?-(?:sha256|sha512)(?=\s|$)/.test(text)) return true;
  if (/\bgpg\b/.test(text) && /(?:^|\s)--verify(?=\s|$)/.test(text)) return true;
  if (/\bcosign\b/.test(text) && /(?:^|\s)verify-blob(?=\s|$)/.test(text)) return true;
  if (/\bminisign\b/.test(text) && /(?:^|\s)-V[A-Za-z]*(?=\s|$)/.test(text)) return true;
  return false;
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} text
 * @param {string[]} aliases
 * @returns {boolean}
 */
function referencesFile(text, aliases, vars) {
  const aliasBases = new Set();
  for (const alias of aliases) {
    if (!alias) continue;
    aliasBases.add(alias);
    aliasBases.add(pathBasename(alias));
  }
  for (const alias of aliases) {
    if (!alias) continue;
    if (alias.startsWith('$')) {
      const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*|\d+)/.exec(alias);
      if (!match) continue;
      const regex = new RegExp(`\\$\\{?${escapeRegExp(match[1])}(?![A-Za-z0-9_])`);
      if (regex.test(text)) return true;
      continue;
    }
    if (text.includes(alias)) return true;
    const base = alias.slice(alias.lastIndexOf('/') + 1);
    if (base && base !== alias) {
      const regex = new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(base)}(?![A-Za-z0-9_.-])`);
      if (regex.test(text)) return true;
    }
    // A checksum file next to the download (b.sha512 for b.tar.gz) refers to it.
    const slash = alias.lastIndexOf('/');
    const dir = slash >= 0 ? alias.slice(0, slash + 1) : '';
    const dot = base.indexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    if (stem) {
      const stemRegex = new RegExp(
        `(?:^|[^A-Za-z0-9_.-])${escapeRegExp(dir + stem)}\\.[A-Za-z0-9._-]+`,
      );
      if (stemRegex.test(text)) return true;
    }
  }
  if (vars instanceof Map) {
    for (const [name, value] of vars) {
      if (!value) continue;
      if (!aliasBases.has(value) && !aliasBases.has(pathBasename(value))) continue;
      const regex = new RegExp(`\\$\\{?${escapeRegExp(name)}(?![A-Za-z0-9_])`);
      if (regex.test(text)) return true;
    }
  }
  return false;
}

/**
 * @param {{text: string, order: number}[]} allParts
 * @param {number} downloadIndex
 * @param {string[]} aliases
 * @param {Map<string, string>} [vars]
 * @returns {boolean}
 */
function isVerifiedLater(allParts, downloadIndex, aliases, vars) {
  for (const part of allParts) {
    if (part.order <= downloadIndex) continue;
    if (!isVerificationText(part.text)) continue;
    if (referencesFile(part.text, aliases, vars)) return true;
    if (vars instanceof Map) {
      const expanded = expandVars(part.text, vars, { respectQuotes: false });
      if (expanded !== part.text && referencesFile(expanded, aliases, vars)) return true;
    }
  }
  return false;
}

/**
 * Find the shell function that encloses a given line.
 * @param {string[]} sourceLines
 * @param {number} line 1-based
 * @returns {{startLine: number, endLine: number} | null}
 */
function findFunctionRange(sourceLines, line) {
  if (!Array.isArray(sourceLines) || !line) return null;
  let startLine = null;
  for (let i = Math.min(line - 1, sourceLines.length - 1); i >= 0; i--) {
    if (/^\s*(?:function\s+)?[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\)\s*\{\s*$/.test(sourceLines[i])) {
      startLine = i + 1;
      break;
    }
    if (/^\}/.test(sourceLines[i])) break;
  }
  if (startLine === null) return null;
  let endLine = sourceLines.length;
  for (let i = startLine; i < sourceLines.length; i++) {
    if (/^\}/.test(sourceLines[i])) {
      endLine = i + 1;
      break;
    }
  }
  return { startLine, endLine };
}

/**
 * Look for a later command that uses the downloaded file.
 * @param {{tokens: {value: string}[], lineAt?: (offset: number) => number}[]} segments
 * @param {number} downloadIndex
 * @param {string} target
 * @param {{startLine: number, endLine: number} | null} [lineRange]
 * @returns {{kind: string} | null}
 */
function findUsage(segments, downloadIndex, target, lineRange = null) {
  for (let j = downloadIndex + 1; j < segments.length; j++) {
    if (lineRange && typeof segments[j].lineAt === 'function') {
      const segmentLine = segments[j].lineAt(0);
      if (segmentLine < lineRange.startLine || segmentLine > lineRange.endLine) continue;
    }
    const stages = splitStages(segments[j].tokens);
    for (const stage of stages) {
      const info = stripPrefix(stage);
      if (!info.name) continue;
      if (info.name === 'curl' || info.name === 'wget') continue;

      const tokens = [info.cmdToken, ...info.args].filter(Boolean);
      const hasFile = tokens.some((token) => matchesFile(token.value, target));

      if (info.name.toLowerCase() === 'expand-archive') {
        if (hasFile) return { kind: 'archive' };
        continue;
      }
      if (info.name === 'source' || info.name === '.') {
        if (hasFile) return { kind: 'binary' };
        continue;
      }
      if (info.name === 'gawk' || info.name === 'awk') {
        let runsFile = false;
        for (let k = 0; k < info.args.length; k++) {
          const arg = info.args[k].value;
          if (arg === '-f' && info.args[k + 1] && matchesFile(info.args[k + 1].value, target)) {
            runsFile = true;
          } else if (arg.startsWith('-f') && matchesFile(arg.slice(2), target)) {
            runsFile = true;
          }
        }
        if (runsFile) return { kind: 'binary' };
        continue;
      }
      if (SHELL_COMMANDS.has(info.name)) {
        if (hasFile) return { kind: 'pipe-to-shell' };
        if (matchesFile(info.cmdToken?.value ?? '', target)) return { kind: 'binary' };
        continue;
      }
      if (ARCHIVE_COMMANDS.has(info.name)) {
        if (info.name === 'unzip' && info.args.some((arg) => /^-[A-Za-z]*p/.test(arg.value))) {
          continue;
        }
        if (hasFile) return { kind: 'archive' };
        continue;
      }
      if (PACKAGE_COMMANDS.has(info.name)) {
        if (hasFile) return { kind: 'package' };
        continue;
      }
      if (info.name === 'chmod' || info.name === 'mv' || info.name === 'cp' ||
          info.name === 'ln' || info.name === 'install' || info.name === 'chown') {
        if (hasFile) return { kind: 'binary' };
        continue;
      }
      if (matchesFile(info.cmdToken?.value ?? '', target)) {
        return { kind: 'binary' };
      }
    }
  }
  return null;
}

/**
 * Parse a pin comment with pinned variable values.
 * @param {string} line
 * @returns {Map<string, string> | null}
 */
function parsePinCommentLine(line) {
  const match = /#\s*binpin:\s*sha256 pinned for\s+(.+?)\s*$/.exec(line);
  if (!match) return null;
  const pinned = new Map();
  for (const part of match[1].split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) pinned.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return pinned.size ? pinned : null;
}

/**
 * @param {string[]} sourceLines
 * @param {(number | undefined)[]} lineNumbers
 * @returns {Map<string, string> | null}
 */
function findPinComment(sourceLines, lineNumbers) {
  for (const lineNo of lineNumbers) {
    if (!lineNo || lineNo < 2) continue;
    const above = sourceLines[lineNo - 2];
    if (typeof above !== 'string') continue;
    const pinned = parsePinCommentLine(above);
    if (pinned) return pinned;
  }
  return null;
}

/**
 * @param {string} rawUrl
 * @param {Map<string, string>} currentVars
 * @param {Map<string, string>} pinnedVars
 * @returns {boolean}
 */
function isStalePin(rawUrl, currentVars, pinnedVars) {
  if (!/\$/.test(rawUrl)) return false;
  for (const [name, value] of pinnedVars) {
    const current = currentVars.get(name);
    if (current === undefined || current !== value) return true;
  }
  return false;
}

/**
 * @param {{line: number, rawUrl: string, url: string, kind: string, unitLine: number}} data
 */
function makeFinding(data) {
  const defaultFixable = data.kind !== 'pipe-to-shell' && data.kind !== 'stale-pin';
  const result = {
    line: data.line,
    url: data.url || data.rawUrl,
    rawUrl: data.rawUrl,
    kind: data.kind,
    fixable: data.fixable !== undefined ? data.fixable : defaultFixable,
    _unitLine: data.unitLine,
    _commandStartLine: data.commandStartLine ?? data.unitLine,
  };
  if (data.rewriteType !== undefined) result._rewriteType = data.rewriteType;
  if (data.insertOffset !== undefined) result._insertOffset = data.insertOffset;
  if (data.replaceStart !== undefined) result._replaceStart = data.replaceStart;
  if (data.replaceEnd !== undefined) result._replaceEnd = data.replaceEnd;
  if (data.downloadRaw !== undefined) result._downloadRaw = data.downloadRaw;
  if (data.extractRaw !== undefined) result._extractRaw = data.extractRaw;
  if (data.extractCommand !== undefined) result._extractCommand = data.extractCommand;
  if (data.pipeStdout !== undefined) result._pipeStdout = data.pipeStdout;
  if (data.target !== undefined) result._target = data.target;
  if (data.varsSnapshot) result._vars = data.varsSnapshot;
  return result;
}

/**
 * @param {{raw: string, value: string, line: number}} token
 * @param {Map<string, string> | null} prefixVars
 * @returns {string}
 */
function resolveUrl(token, prefixVars) {
  if (prefixVars) return expandVars(token.raw, prefixVars, { respectQuotes: false });
  return token.value;
}

/**
 * Analyze a set of logical shell lines.
 * @param {{text: string, lineAt: (offset: number) => number, offsetAt?: (offset: number) => number, endAt?: (offset: number) => number}[]} logicalLines
 * @param {Map<string, string>} initialVars
 * @param {number} unitLine
 * @param {string[]} sourceLines
 */
function analyzeCommands(logicalLines, initialVars, unitLine, sourceLines) {
  const vars = new Map(initialVars);
  const segments = [];
  const textParts = [];

  // First pass: tokenize, collect variables and command segments.
  for (const line of logicalLines) {
    const clean = stripShellComment(line.text);
    if (!clean.trim()) continue;
    const parts = splitSegments(clean, line.lineAt, line.offsetAt, line.endAt);

    for (const part of parts) {
      const tokens = tokenize(part.text, vars, part.lineAt);
      if (!tokens.length) continue;
      textParts.push({ text: part.text, order: segments.length });
      const first = tokens[0].value;

      if (first === 'export' || first === 'local' || first === 'declare' || first === 'readonly') {
        for (const token of tokens.slice(1)) {
          const assignment = parseAssignment(token.value);
          if (assignment) vars.set(assignment.name, assignment.value);
        }
        continue;
      }

      const info = stripPrefix(tokens);
      if (!info.name) {
        for (const assignment of info.assignments) {
          vars.set(assignment.name, assignment.value);
        }
        continue;
      }

      let prefixVars = null;
      if (info.assignments.length) {
        prefixVars = new Map(vars);
        for (const assignment of info.assignments) {
          prefixVars.set(assignment.name, assignment.value);
        }
      }

      segments.push({
        tokens,
        text: tokens.map((token) => token.value).join(' '),
        partText: part.text,
        lineAt: part.lineAt,
        sourceOffsetAt: part.offsetAt,
        sourceEndAt: part.endAt,
        prefixVars,
        varsSnapshot: prefixVars ? new Map(prefixVars) : new Map(vars),
      });
    }
  }

  // Second pass: find downloads and decide whether they are verified and used.
  const pendingFiles = [];
  const immediate = [];

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const stages = splitStages(segment.tokens);
    if (!stages.length) continue;

    const head = stripPrefix(stages[0]);
    if (!head.name || (head.name !== 'curl' && head.name !== 'wget')) continue;

    const parsed = head.name === 'curl' ? parseCurl(head.args) : parseWget(head.args);
    if (!parsed.urls.length && !parsed.unresolved.length) continue;

    const pipeKind = stages.length > 1 ? classifyPipeStages(stages.slice(1)) : null;

    const firstToken = segment.tokens[0];
    const downloadStageTokens = stages[0];
    const lastDownloadToken = downloadStageTokens[downloadStageTokens.length - 1];
    const lastToken = segment.tokens[segment.tokens.length - 1];
    const commandStartLine = segment.lineAt(firstToken.start);
    const downloadRaw = segment.partText.slice(firstToken.start, lastDownloadToken.end).trim();
    const insertOffset = segment.sourceEndAt(lastDownloadToken.end);

    let pipeMeta = null;
    if (pipeKind) {
      const pipeIndex = segment.tokens.findIndex((token) => token.pipe);
      const firstExtractToken = segment.tokens[pipeIndex + 1];
      const firstExtractInfo = stripPrefix(stages[1]);
      pipeMeta = {
        rewriteType: 'command-pipe',
        replaceStart: segment.sourceOffsetAt(firstToken.start),
        replaceEnd: segment.sourceEndAt(lastToken.end),
        downloadRaw,
        extractRaw: segment.partText.slice(firstExtractToken.start, lastToken.end).trim(),
        extractCommand: firstExtractInfo.name,
        pipeStdout: parsed.mode === 'stdout',
        commandStartLine,
        varsSnapshot: segment.varsSnapshot,
      };
    }

    for (const urlToken of parsed.urls) {
      const rawUrl = urlToken.raw;
      const url = resolveUrl(urlToken, segment.prefixVars);
      const line = urlToken.line;
      const base = urlBasename(url);
      if (base && isDataFile(base)) continue;
      if (parsed.path && !/\$/.test(parsed.path) && isDataFile(parsed.path)) continue;
      if (parsed.mode === 'remote' && base && isDataFile(base)) continue;

      const verifyAliases = [];
      if (parsed.mode === 'file' && parsed.path && parsed.path !== '-') {
        verifyAliases.push(parsed.path);
        if (parsed.rawPath) verifyAliases.push(parsed.rawPath);
      } else if (parsed.mode === 'remote' && base) {
        const target = parsed.dir ? `${parsed.dir.replace(/\/+$/, '')}/${base}` : base;
        verifyAliases.push(target, base);
      }
      const verified = verifyAliases.length > 0 &&
        isVerifiedLater(textParts, index, verifyAliases, segment.varsSnapshot);

      if (verified) {
        if (rawUrl.includes('$')) {
          const pinned = findPinComment(sourceLines, [line, commandStartLine, unitLine]);
          if (pinned && isStalePin(rawUrl, segment.varsSnapshot, pinned)) {
            immediate.push(
              makeFinding({
                line,
                rawUrl,
                url,
                kind: 'stale-pin',
                unitLine,
                commandStartLine,
                varsSnapshot: segment.varsSnapshot,
              }),
            );
          }
        }
        continue;
      }

      if (parsed.mode === 'stdout') {
        if (pipeKind) {
          immediate.push(
            makeFinding({
              line,
              rawUrl,
              url,
              kind: pipeKind,
              unitLine,
              ...pipeMeta,
            }),
          );
        }
        continue;
      }

      if (parsed.mode === 'remote') {
        if (pipeKind) {
          immediate.push(
            makeFinding({
              line,
              rawUrl,
              url,
              kind: pipeKind,
              unitLine,
              ...pipeMeta,
            }),
          );
          continue;
        }
        const base = urlBasename(url);
        if (!base) continue;
        const target = parsed.dir ? `${parsed.dir.replace(/\/+$/, '')}/${base}` : base;
        pendingFiles.push({
          index,
          line,
          rawUrl,
          url,
          target,
          unitLine,
          commandStartLine,
          rewriteType: 'command-file',
          insertOffset,
          varsSnapshot: segment.varsSnapshot,
        });
        continue;
      }

      // explicit output file
      if (parsed.path && parsed.path !== '-') {
        pendingFiles.push({
          index,
          line,
          rawUrl,
          url,
          target: parsed.path,
          unitLine,
          commandStartLine,
          rewriteType: 'command-file',
          insertOffset,
          varsSnapshot: segment.varsSnapshot,
        });
      } else if (pipeKind) {
        immediate.push(
          makeFinding({
            line,
            rawUrl,
            url,
            kind: pipeKind,
            unitLine,
            ...pipeMeta,
          }),
        );
      }
    }

    // Unresolved URL variables still produce best-effort findings.
    const unresolvedAliases = [];
    if (parsed.mode === 'file' && parsed.path && parsed.path !== '-') {
      unresolvedAliases.push(parsed.path);
      if (parsed.rawPath) unresolvedAliases.push(parsed.rawPath);
    }
    for (const urlToken of parsed.unresolved) {
      const rawUrl = urlToken.raw;
      const url = rawUrl;
      const line = urlToken.line;
      if (unresolvedAliases.length > 0 &&
          isVerifiedLater(textParts, index, unresolvedAliases, segment.varsSnapshot)) {
        continue;
      }

      if (parsed.mode === 'stdout') {
        if (pipeKind) {
          immediate.push(
            makeFinding({
              line,
              rawUrl,
              url,
              kind: pipeKind,
              fixable: false,
              unitLine,
              ...pipeMeta,
            }),
          );
        }
        continue;
      }

      if (parsed.mode === 'remote') {
        if (pipeKind) {
          immediate.push(
            makeFinding({
              line,
              rawUrl,
              url,
              kind: pipeKind,
              fixable: false,
              unitLine,
              ...pipeMeta,
            }),
          );
        }
        continue;
      }

      if (parsed.path && parsed.path !== '-') {
        pendingFiles.push({
          index,
          line,
          rawUrl,
          url,
          target: parsed.path,
          unitLine,
          commandStartLine,
          fixable: false,
          varsSnapshot: segment.varsSnapshot,
        });
      } else if (pipeKind) {
        immediate.push(
          makeFinding({
            line,
            rawUrl,
            url,
            kind: pipeKind,
            fixable: false,
            unitLine,
            ...pipeMeta,
          }),
        );
      }
    }
  }

  for (const pending of pendingFiles) {
    const lineRange = /\$[0-9]/.test(pending.target)
      ? findFunctionRange(sourceLines, pending.commandStartLine)
      : null;
    const usage = findUsage(segments, pending.index, pending.target, lineRange);
    let kind = usage ? usage.kind : null;
    if (!kind && !/\$/.test(pending.target) && isBinPath(pending.target)) kind = 'binary';
    if (kind) {
      immediate.push(
        makeFinding({
          line: pending.line,
          rawUrl: pending.rawUrl,
          url: pending.url,
          kind,
          fixable: pending.fixable,
          unitLine: pending.unitLine,
          commandStartLine: pending.commandStartLine,
          rewriteType: pending.rewriteType,
          insertOffset: pending.insertOffset,
          target: pending.target,
          varsSnapshot: pending.varsSnapshot,
        }),
      );
    }
  }

  return immediate;
}

/**
 * @param {string} content
 * @returns {{keyword: string, rest: string, lineAt: (offset: number) => number, offsetAt: (offset: number) => number, endAt: (offset: number) => number, startLine: number}[]}
 */
function parseDockerfileInstructions(content) {
  const sourceParts = splitSourceLines(content);
  const instructions = [];
  let i = 0;

  while (i < sourceParts.length) {
    const trimmed = sourceParts[i].text.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const startLine = sourceParts[i].line;
    const instructionParts = [];

    while (i < sourceParts.length) {
      const part = sourceParts[i];
      if (part.line !== startLine && part.text.trim().startsWith('#')) {
        i++;
        continue;
      }
      instructionParts.push(part);
      const trailing = part.text.match(/\\+$/);
      const continued = trailing ? trailing[0].length % 2 === 1 : false;
      i++;
      if (!continued) break;
    }

    const logicalLines = buildLogicalLines(instructionParts);
    if (!logicalLines.length) continue;
    const logical = logicalLines[0];
    const text = logical.text;
    const match = /^\s*([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) continue;
    const keyword = match[1].toUpperCase();
    const rest = match[2] ?? '';
    const restStart = text.length - rest.length;
    const baseLineAt = logical.lineAt;
    const baseOffsetAt = logical.offsetAt;
    const baseEndAt = logical.endAt;

    instructions.push({
      keyword,
      rest,
      startLine,
      lineAt: (offset) => baseLineAt(restStart + offset),
      offsetAt: (offset) => baseOffsetAt(restStart + offset),
      endAt: (offset) => baseEndAt(restStart + offset),
    });
  }

  return instructions;
}

/**
 * @param {string} url
 * @param {string} dest
 * @returns {string}
 */
function classifyAddKind(url, dest) {
  const clean = url.split('#')[0].split('?')[0].toLowerCase();
  const urlName = clean.slice(clean.lastIndexOf('/') + 1);
  const destName = dest.toLowerCase().replace(/\/+$/, '').slice(dest.lastIndexOf('/') + 1);
  const candidates = [urlName, destName];
  const archive = /\.(?:tar|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2|tar\.zst|tzst|zip|7z|gz|xz|bz2)$/;
  const pkg = /\.(?:deb|rpm|apk)$/;
  for (const name of candidates) {
    if (!name) continue;
    if (archive.test(name)) return 'archive';
  }
  for (const name of candidates) {
    if (!name) continue;
    if (pkg.test(name)) return 'package';
  }
  return 'binary';
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runDockerfileAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const vars = new Map();
  const findings = [];

  for (const inst of parseDockerfileInstructions(content)) {
    if (inst.keyword === 'ARG') {
      const tokens = tokenize(inst.rest, vars, inst.lineAt);
      for (const token of tokens) {
        const assignment = parseAssignment(token.value);
        if (assignment) vars.set(assignment.name, assignment.value);
      }
      continue;
    }

    if (inst.keyword === 'ENV') {
      const tokens = tokenize(inst.rest, vars, inst.lineAt);
      if (!tokens.length) continue;
      if (parseAssignment(tokens[0].value)) {
        for (const token of tokens) {
          const assignment = parseAssignment(token.value);
          if (assignment) vars.set(assignment.name, assignment.value);
        }
      } else {
        const key = tokens[0].value;
        const value = tokens.slice(1).map((token) => token.value).join(' ');
        if (key) vars.set(key, value);
      }
      continue;
    }

    if (inst.keyword === 'RUN') {
      const stripped = inst.rest.replace(/^(?:--\S+\s+)+/, '');
      const removed = inst.rest.length - stripped.length;
      const runLineAt = (offset) => inst.lineAt(removed + offset);
      const runOffsetAt = (offset) => inst.offsetAt(removed + offset);
      const runEndAt = (offset) => inst.endAt(removed + offset);
      const rawFindings = analyzeCommands(
        [{ text: stripped, lineAt: runLineAt, offsetAt: runOffsetAt, endAt: runEndAt }],
        vars,
        inst.startLine,
        lines,
      );
      findings.push(...rawFindings);
      continue;
    }

    if (inst.keyword === 'ADD') {
      const tokens = tokenize(inst.rest, vars, inst.lineAt);
      let hasChecksum = false;
      const positional = [];

      for (let i = 0; i < tokens.length; i++) {
        const value = tokens[i].value;
        if (value.startsWith('--checksum=')) {
          hasChecksum = true;
          continue;
        }
        if (value === '--checksum') {
          hasChecksum = true;
          if (tokens[i + 1]) i++;
          continue;
        }
        if (value.startsWith('--')) continue;
        positional.push(tokens[i]);
      }

      if (positional.length < 2) continue;
      const dest = positional[positional.length - 1].value;
      for (const source of positional.slice(0, -1)) {
        const url = source.value;
        if (!/^https?:\/\//i.test(url)) continue;
        const rawUrl = source.raw;
        const line = source.line;
        const varsSnapshot = new Map(vars);
        if (hasChecksum) {
          if (rawUrl.includes('$')) {
            const pinned = findPinComment(lines, [line, inst.startLine]);
            if (pinned && isStalePin(rawUrl, varsSnapshot, pinned)) {
              findings.push(
                makeFinding({
                  line,
                  rawUrl,
                  url,
                  kind: 'stale-pin',
                  unitLine: inst.startLine,
                  commandStartLine: inst.startLine,
                  varsSnapshot,
                }),
              );
            }
          }
          continue;
        }
        findings.push(
          makeFinding({
            line,
            rawUrl,
            url,
            kind: classifyAddKind(url, dest),
            unitLine: inst.startLine,
            commandStartLine: inst.startLine,
            rewriteType: 'dockerfile-add',
            insertOffset: inst.offsetAt(0),
            varsSnapshot,
          }),
        );
      }
      continue;
    }
  }

  return finalizeFindings(findings, lines, detailed);
}

/**
 * Analyze a Dockerfile.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeDockerfile(content) {
  return runDockerfileAnalysis(content, false);
}

/**
 * Analyze a Dockerfile and keep internal rewrite metadata.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeDockerfileDetailed(content) {
  return runDockerfileAnalysis(content, true);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runShellAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const parts = splitSourceLines(content);
  const logicalLines = buildLogicalLines(parts);
  const findings = analyzeCommands(logicalLines, new Map(), 1, lines);
  return finalizeFindings(findings, lines, detailed);
}

/**
 * Analyze a shell script file.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeShellFile(content) {
  return runShellAnalysis(content, false);
}

/**
 * Analyze a shell script file and keep internal rewrite metadata.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeShellFileDetailed(content) {
  return runShellAnalysis(content, true);
}

/**
 * @param {string} value
 * @returns {string}
 */
function unquoteScalar(value) {
  let text = String(value).trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      text = text.slice(1, -1);
    }
  }
  return text;
}

/**
 * Parse a YAML scalar and return its unquoted value and start column.
 * @param {string} rawText
 * @param {number} rawStart
 * @returns {{value: string, column: number} | null}
 */
function parseScalarAt(rawText, rawStart) {
  const trimmed = String(rawText).trim();
  if (!trimmed) return null;
  let column = rawStart + String(rawText).indexOf(trimmed);
  let value = trimmed;
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      value = trimmed.slice(1, -1);
      column += 1;
    }
  }
  return { value, column };
}

/**
 * Collect variables from a named mapping block in a YAML-like file.
 * @param {string[]} lines
 * @param {string} keyName
 * @returns {Map<string, string>}
 */
function collectYamlVars(lines, keyName) {
  const vars = new Map();
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)([A-Za-z0-9_-]+):\s*$/.exec(lines[i]);
    if (!match || match[2] !== keyName) continue;
    const baseIndent = match[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= baseIndent) break;
      const entry = /^\s*([A-Za-z_][A-Za-z0-9_.-]*):\s*(.*?)\s*$/.exec(line);
      if (!entry) continue;
      const value = expandVars(unquoteScalar(entry[2]), vars, { respectQuotes: false });
      vars.set(entry[1], value);
    }
  }
  return vars;
}

/**
 * @param {{text: string, line: number, sourceStart: number}[]} sourceParts
 * @param {number} lineIndex
 * @param {number} column
 * @param {string} command
 */
function makeInlineLogical(sourceParts, lineIndex, column, command) {
  const part = sourceParts[lineIndex];
  const sourceStart = part ? part.sourceStart : 0;
  const offsetAt = (offset) => sourceStart + column + Math.min(offset, command.length);
  return {
    text: command,
    lineAt: () => lineIndex + 1,
    offsetAt,
    endAt: offsetAt,
  };
}

/**
 * Analyze one inline command value.
 * @param {object[]} findings
 * @param {string[]} lines
 * @param {{text: string, line: number, sourceStart: number}[]} sourceParts
 * @param {number} lineIndex
 * @param {string} rawText
 * @param {number} rawStart
 * @param {Map<string, string>} envVars
 */
function pushInlineCommand(findings, lines, sourceParts, lineIndex, rawText, rawStart, envVars) {
  const scalar = parseScalarAt(rawText, rawStart);
  if (!scalar || !scalar.value) return;
  const logical = makeInlineLogical(sourceParts, lineIndex, scalar.column, scalar.value);
  findings.push(...analyzeCommands([logical], envVars, lineIndex + 1, lines));
}

/**
 * Collect indented lines after a key line.
 * @param {string[]} lines
 * @param {number} startIndex
 * @param {number} parentIndent
 */
function getBlockEntries(lines, startIndex, parentIndent) {
  const entries = [];
  let j = startIndex;
  while (j < lines.length) {
    const line = lines[j];
    if (!line.trim()) {
      entries.push({ index: j, text: line, indent: 0, blank: true });
      j++;
      continue;
    }
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= parentIndent) break;
    entries.push({ index: j, text: line, indent });
    j++;
  }
  return { entries, nextIndex: j };
}

/**
 * @param {{text: string, indent: number, blank?: boolean}[]} entries
 * @returns {number}
 */
function minEntryIndent(entries) {
  let min = null;
  for (const entry of entries) {
    if (entry.blank) continue;
    if (min === null || entry.indent < min) min = entry.indent;
  }
  return min === null ? 0 : min;
}

/**
 * Analyze an indented YAML block scalar as shell lines.
 * @param {{index: number, text: string, indent: number, blank?: boolean}[]} entries
 * @param {number} contentIndent
 * @param {Map<string, string>} envVars
 * @param {object[]} findings
 * @param {string[]} lines
 * @param {{text: string, line: number, sourceStart: number}[]} sourceParts
 */
function buildBlockLogicalLines(entries, contentIndent, sourceParts) {
  if (!entries.length) return [];
  const parts = entries.map((entry) => {
    const strip = entry.blank ? 0 : Math.min(contentIndent, entry.text.length);
    const sourceStart = (sourceParts[entry.index] ? sourceParts[entry.index].sourceStart : 0) + strip;
    return { text: entry.text.slice(strip), line: entry.index + 1, sourceStart };
  });
  return buildLogicalLines(parts);
}

function analyzeBlockEntries(entries, contentIndent, envVars, findings, lines, sourceParts) {
  if (!entries.length) return;
  const logicalLines = buildBlockLogicalLines(entries, contentIndent, sourceParts);
  findings.push(...analyzeCommands(logicalLines, envVars, entries[0].index + 1, lines));
}

/**
 * Analyze a YAML list of script items, including block scalar items.
 * @param {{index: number, text: string, indent: number, blank?: boolean}[]} entries
 * @param {Map<string, string>} envVars
 * @param {object[]} findings
 * @param {string[]} lines
 * @param {{text: string, line: number, sourceStart: number}[]} sourceParts
 */
function analyzeListEntries(entries, envVars, findings, lines, sourceParts) {
  if (!entries.length) return;
  const first = entries.find((entry) => !entry.blank);
  if (!first || !/^\s*-\s*/.test(first.text)) {
    analyzeBlockEntries(entries, minEntryIndent(entries), envVars, findings, lines, sourceParts);
    return;
  }
  const listIndent = first.indent;
  const logicalLines = [];
  const unitLine = entries[0].index + 1;
  let p = 0;
  while (p < entries.length) {
    const entry = entries[p];
    if (entry.blank) {
      p++;
      continue;
    }
    const listMatch = /^(\s*)-\s*(.*)$/.exec(entry.text);
    if (!listMatch || listMatch[1].length !== listIndent) {
      p++;
      continue;
    }
    const itemIndent = listMatch[1].length;
    const dashIndex = entry.text.indexOf('-', itemIndent);
    const afterDash = entry.text.slice(dashIndex + 1);
    const restTrim = afterDash.trim();
    const restStartCol = dashIndex + 1 + afterDash.indexOf(restTrim);
    if (/^[|>][-+]?\d*$/.test(restTrim)) {
      const inner = [];
      let j = p + 1;
      while (j < entries.length) {
        const next = entries[j];
        if (next.blank) {
          inner.push(next);
          j++;
          continue;
        }
        if (next.indent <= itemIndent) break;
        inner.push(next);
        j++;
      }
      logicalLines.push(...buildBlockLogicalLines(inner, minEntryIndent(inner), sourceParts));
      p = j;
      continue;
    }
    const fieldMatch = /^(cmd|sh|bash|shell):\s*(.*)$/.exec(restTrim);
    if (fieldMatch) {
      const fieldRest = fieldMatch[2];
      const fieldStart = restStartCol + restTrim.indexOf(':') + 1;
      if (/^[|>][-+]?\d*$/.test(fieldRest.trim())) {
        const inner = [];
        let j = p + 1;
        while (j < entries.length) {
          const next = entries[j];
          if (next.blank) {
            inner.push(next);
            j++;
            continue;
          }
          if (next.indent <= itemIndent) break;
          inner.push(next);
          j++;
        }
        logicalLines.push(...buildBlockLogicalLines(inner, minEntryIndent(inner), sourceParts));
        p = j;
        continue;
      }
      const scalar = parseScalarAt(fieldRest, fieldStart);
      if (scalar && scalar.value) {
        logicalLines.push(makeInlineLogical(sourceParts, entry.index, scalar.column, scalar.value));
      }
      p++;
      continue;
    }
    if (restTrim) {
      const scalar = parseScalarAt(restTrim, restStartCol);
      if (scalar && scalar.value) {
        logicalLines.push(makeInlineLogical(sourceParts, entry.index, scalar.column, scalar.value));
      }
    }
    p++;
  }
  if (logicalLines.length) {
    findings.push(...analyzeCommands(logicalLines, envVars, unitLine, lines));
  }
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runGitlabCiAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const envVars = collectYamlVars(lines, 'variables');
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(-\s+)?(script|before_script|after_script):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const baseIndent = match[1].length;
    const rest = match[4];
    const restStartCol = lines[i].length - rest.length;
    const restTrim = rest.trim();
    if (restTrim && !/^[|>][-+]?\d*$/.test(restTrim)) {
      if (!restTrim.startsWith('[')) {
        pushInlineCommand(findings, lines, sourceParts, i, rest, restStartCol, envVars);
      }
      continue;
    }
    const { entries, nextIndex } = getBlockEntries(lines, i + 1, baseIndent);
    if (restTrim) analyzeBlockEntries(entries, minEntryIndent(entries), envVars, findings, lines, sourceParts);
    else analyzeListEntries(entries, envVars, findings, lines, sourceParts);
    i = nextIndex - 1;
  }
  return finalizeFindings(findings, lines, detailed);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runCircleCiAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const envVars = collectYamlVars(lines, 'environment');
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const baseIndent = match[1].length;
    const rest = match[3];
    const restStartCol = lines[i].length - rest.length;
    const restTrim = rest.trim();
    if (restTrim.startsWith('{')) {
      const cmdMatch = /command:\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^,}]+))/.exec(rest);
      if (cmdMatch) {
        const value = unquoteScalar(cmdMatch[1] ?? cmdMatch[2] ?? cmdMatch[3] ?? '');
        const colInRest = rest.indexOf(cmdMatch[0]) + cmdMatch[0].indexOf(cmdMatch[1] ?? cmdMatch[2] ?? cmdMatch[3] ?? '');
        const column = restStartCol + Math.max(0, colInRest);
        if (value) {
          const logical = makeInlineLogical(sourceParts, i, column, value);
          findings.push(...analyzeCommands([logical], envVars, i + 1, lines));
        }
      }
      continue;
    }
    if (restTrim && !/^[|>][-+]?\d*$/.test(restTrim)) {
      pushInlineCommand(findings, lines, sourceParts, i, rest, restStartCol, envVars);
      continue;
    }
    if (restTrim) {
      const { entries, nextIndex } = getBlockEntries(lines, i + 1, baseIndent);
      analyzeBlockEntries(entries, minEntryIndent(entries), envVars, findings, lines, sourceParts);
      i = nextIndex - 1;
      continue;
    }
    // run: mapping with nested command: line
    let j = i + 1;
    while (j < lines.length) {
      const line = lines[j];
      if (!line.trim()) {
        j++;
        continue;
      }
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= baseIndent) break;
      const cmdLine = /^(\s*)command:\s*(.*)$/.exec(line);
      if (!cmdLine) {
        j++;
        continue;
      }
      const cmdRest = cmdLine[2];
      const cmdRestTrim = cmdRest.trim();
      const cmdStartCol = line.length - cmdRest.length;
      if (/^[|>][-+]?\d*$/.test(cmdRestTrim)) {
        const block = getBlockEntries(lines, j + 1, cmdLine[1].length);
        analyzeBlockEntries(block.entries, minEntryIndent(block.entries), envVars, findings, lines, sourceParts);
        j = block.nextIndex;
      } else {
        pushInlineCommand(findings, lines, sourceParts, j, cmdRest, cmdStartCol, envVars);
        j++;
      }
      break;
    }
    i = Math.max(i, j - 1);
  }
  return finalizeFindings(findings, lines, detailed);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runAzurePipelinesAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const envVars = collectYamlVars(lines, 'variables');
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(-\s+)?(script|bash):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const baseIndent = match[1].length;
    const rest = match[4];
    const restStartCol = lines[i].length - rest.length;
    const restTrim = rest.trim();
    if (restTrim && !/^[|>][-+]?\d*$/.test(restTrim)) {
      pushInlineCommand(findings, lines, sourceParts, i, rest, restStartCol, envVars);
      continue;
    }
    const { entries, nextIndex } = getBlockEntries(lines, i + 1, baseIndent);
    analyzeBlockEntries(entries, minEntryIndent(entries), envVars, findings, lines, sourceParts);
    i = nextIndex - 1;
  }
  return finalizeFindings(findings, lines, detailed);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runTaskfileAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const envVars = collectYamlVars(lines, 'vars');
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)cmds:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const baseIndent = match[1].length;
    const rest = match[2];
    const restTrim = rest.trim();
    if (restTrim && !/^[|>][-+]?\d*$/.test(restTrim)) continue;
    const { entries, nextIndex } = getBlockEntries(lines, i + 1, baseIndent);
    if (restTrim) analyzeBlockEntries(entries, minEntryIndent(entries), envVars, findings, lines, sourceParts);
    else analyzeListEntries(entries, envVars, findings, lines, sourceParts);
    i = nextIndex - 1;
  }
  return finalizeFindings(findings, lines, detailed);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runMakefileAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const vars = new Map();
  const findings = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('\t')) {
      const parts = [];
      const startIndex = i;
      while (i < lines.length && lines[i].startsWith('\t')) {
        parts.push({
          text: lines[i].slice(1),
          line: i + 1,
          sourceStart: (sourceParts[i] ? sourceParts[i].sourceStart : 0) + 1,
        });
        i++;
      }
      const logicalLines = buildLogicalLines(parts);
      findings.push(...analyzeCommands(logicalLines, vars, startIndex + 1, lines));
      continue;
    }
    const varMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*(?::=|\?=|\+=|=)\s*(.*)$/.exec(line);
    if (varMatch) {
      let value = varMatch[2];
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment);
      vars.set(varMatch[1], expandVars(unquoteScalar(value.trim()), vars, { respectQuotes: false }));
    }
    i++;
  }
  return finalizeFindings(findings, lines, detailed);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runJustfileAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const vars = new Map();
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s/.test(lines[i]) || !lines[i].trim() || lines[i].trim().startsWith('#')) continue;
    const varMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:?=\s*(.*?)\s*$/.exec(lines[i]);
    if (varMatch) {
      vars.set(varMatch[1], expandVars(unquoteScalar(varMatch[2]), vars, { respectQuotes: false }));
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_-]*\b[^:=]*:(?!=)/.test(lines[i])) continue;
    const parts = [];
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || /^\s/.test(lines[j]))) {
      if (lines[j].trim() !== '') {
        parts.push({
          text: lines[j],
          line: j + 1,
          sourceStart: sourceParts[j] ? sourceParts[j].sourceStart : 0,
        });
      }
      j++;
    }
    if (parts.length) {
      const logicalLines = buildLogicalLines(parts);
      findings.push(...analyzeCommands(logicalLines, vars, i + 1, lines));
    }
    i = j - 1;
  }
  return finalizeFindings(findings, lines, detailed);
}

/**
 * Analyze a GitLab CI pipeline file.
 * @param {string} content
 */
export function analyzeGitlabCi(content) {
  return runGitlabCiAnalysis(content, false);
}

/**
 * @param {string} content
 */
export function analyzeGitlabCiDetailed(content) {
  return runGitlabCiAnalysis(content, true);
}

/**
 * Analyze a CircleCI config file.
 * @param {string} content
 */
export function analyzeCircleCi(content) {
  return runCircleCiAnalysis(content, false);
}

/**
 * @param {string} content
 */
export function analyzeCircleCiDetailed(content) {
  return runCircleCiAnalysis(content, true);
}

/**
 * Analyze an Azure Pipelines file.
 * @param {string} content
 */
export function analyzeAzurePipelines(content) {
  return runAzurePipelinesAnalysis(content, false);
}

/**
 * @param {string} content
 */
export function analyzeAzurePipelinesDetailed(content) {
  return runAzurePipelinesAnalysis(content, true);
}

/**
 * Analyze a Makefile.
 * @param {string} content
 */
export function analyzeMakefile(content) {
  return runMakefileAnalysis(content, false);
}

/**
 * @param {string} content
 */
export function analyzeMakefileDetailed(content) {
  return runMakefileAnalysis(content, true);
}

/**
 * Analyze a Taskfile.yml.
 * @param {string} content
 */
export function analyzeTaskfile(content) {
  return runTaskfileAnalysis(content, false);
}

/**
 * @param {string} content
 */
export function analyzeTaskfileDetailed(content) {
  return runTaskfileAnalysis(content, true);
}

/**
 * Analyze a justfile.
 * @param {string} content
 */
export function analyzeJustfile(content) {
  return runJustfileAnalysis(content, false);
}

/**
 * @param {string} content
 */
export function analyzeJustfileDetailed(content) {
  return runJustfileAnalysis(content, true);
}

/**
 * @param {string} content
 * @param {boolean} detailed
 */
function runWorkflowAnalysis(content, detailed) {
  const lines = content.split(/\r?\n/);
  const sourceParts = splitSourceLines(content);
  const envVars = new Map();
  const findings = [];

  // Collect env mappings from top-level, job and step blocks.
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)env:\s*$/.exec(lines[i]);
    if (!match) continue;
    const baseIndent = match[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= baseIndent) break;
      const entry = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/.exec(line);
      if (!entry) continue;
      let value = entry[2];
      if (value.length >= 2) {
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
          value = value.slice(1, -1);
        }
      }
      envVars.set(entry[1], expandVars(value, envVars));
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(line);
    if (!match) continue;
    const runCol = line.indexOf('run:');
    const unitLine = i + 1;
    const rest = match[3].trim();

    if (/^[|>]/.test(rest)) {
      const blockParts = [];
      let contentIndent = null;
      let j = i + 1;
      while (j < lines.length) {
        const sourcePart = sourceParts[j];
        const blockLine = lines[j];
        if (!blockLine.trim()) {
          blockParts.push({
            text: '',
            line: j + 1,
            sourceStart: sourcePart ? sourcePart.sourceStart : 0,
          });
          j++;
          continue;
        }
        const indent = blockLine.match(/^\s*/)[0].length;
        if (indent <= runCol) break;
        if (contentIndent === null) contentIndent = indent;
        if (indent < contentIndent) break;
        blockParts.push({
          text: blockLine.slice(contentIndent),
          line: j + 1,
          sourceStart: (sourcePart ? sourcePart.sourceStart : 0) + contentIndent,
        });
        j++;
      }
      const logicalLines = buildLogicalLines(blockParts);
      const rawFindings = analyzeCommands(logicalLines, envVars, unitLine, lines);
      findings.push(...rawFindings);
      i = j - 1;
      continue;
    }

    let command = rest;
    let quoteShift = 0;
    if (command.length >= 2) {
      const first = command[0];
      const last = command[command.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        quoteShift = 1;
        command = command.slice(1, -1);
      }
    }
    if (!command) continue;
    const rawRest = match[3];
    const restColumn = line.length - rawRest.length;
    const trimmedStart = rawRest.length - rawRest.trimStart().length;
    const cmdStartColumn = restColumn + trimmedStart + quoteShift;
    const lineStart = sourceParts[i] ? sourceParts[i].sourceStart : 0;
    const offsetAt = (offset) => lineStart + cmdStartColumn + Math.min(offset, command.length);
    const logicalLines = [{
      text: command,
      lineAt: () => unitLine,
      offsetAt,
      endAt: offsetAt,
    }];
    const rawFindings = analyzeCommands(logicalLines, envVars, unitLine, lines);
    findings.push(...rawFindings);
  }

  return finalizeFindings(findings, lines, detailed);
}

/**
 * Analyze a GitHub Actions workflow.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeWorkflow(content) {
  return runWorkflowAnalysis(content, false);
}

/**
 * Analyze a GitHub Actions workflow and keep internal rewrite metadata.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeWorkflowDetailed(content) {
  return runWorkflowAnalysis(content, true);
}

/**
 * @param {{line: number, _unitLine?: number, _commandStartLine?: number}[]} findings
 * @param {string[]} sourceLines
 * @param {boolean} detailed
 * @returns {object[]}
 */
function finalizeFindings(findings, sourceLines, detailed) {
  const isIgnored = (line) => {
    if (!line || line < 2) return false;
    const above = sourceLines[line - 2];
    return typeof above === 'string' && /#\s*binpin:\s*ignore\b/.test(above);
  };

  const out = [];
  for (const finding of findings) {
    if (
      isIgnored(finding.line) ||
      isIgnored(finding._unitLine) ||
      isIgnored(finding._commandStartLine)
    ) {
      continue;
    }
    const result = {
      line: finding.line,
      url: finding.url,
      rawUrl: finding.rawUrl,
      kind: finding.kind,
      fixable: finding.fixable,
    };
    if (detailed) {
      for (const key of INTERNAL_KEYS) {
        if (finding[key] !== undefined) result[key] = finding[key];
      }
    }
    out.push(result);
  }
  out.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.url < b.url) return -1;
    if (a.url > b.url) return 1;
    return 0;
  });
  return out;
}
