/**
 * Detection logic for unverified downloads.
 */
import { expandVars, parseAssignment } from './vars.js';
import {
  joinBackslashLines,
  makeLineAt,
  tokenize,
  splitSegments,
  stripShellComment,
} from './parse.js';

const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const ARCHIVE_COMMANDS = new Set([
  'tar', 'unzip', '7z', 'gunzip', 'gzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'unzip',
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
  '--domains', '--exclude-domains', '--quota', '--span-hosts',
]);
const WGET_SHORT_VALUE_OPTS = new Set([
  'O', 'P', 'o', 'a', 't', 'T', 'w', 'U', 'e', 'i', 'B', 'Q', 'l', 'A', 'R', 'D', 'X',
]);

/**
 * Split tokens into pipeline stages on unquoted pipe tokens.
 * @param {{raw: string, value: string, line: number, pipe?: boolean}[]} tokens
 * @returns {{raw: string, value: string, line: number, pipe?: boolean}[][]}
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
 * @param {{raw: string, value: string, line: number}[]} tokens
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
  let mode = 'stdout';
  let outputPath = null;
  let outputDir = null;

  const setOutput = (value) => {
    outputPath = value;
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
        if (next) setOutput(next.value);
        continue;
      }
      if (value.startsWith('--output=')) {
        setOutput(value.slice('--output='.length));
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
            setOutput(rest);
          } else if (i + 1 < args.length) {
            i++;
            setOutput(args[i].value);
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
  }

  return { urls, mode, path: outputPath, dir: outputDir };
}

/**
 * Parse wget arguments for URLs and output behaviour.
 * @param {{raw: string, value: string, line: number}[]} args
 */
function parseWget(args) {
  const urls = [];
  let mode = 'remote';
  let outputPath = null;
  let prefix = null;

  const setOutput = (value) => {
    outputPath = value;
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
        if (next) setOutput(next.value);
        continue;
      }
      if (value.startsWith('--output-document=')) {
        setOutput(value.slice('--output-document='.length));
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
            setOutput(rest);
          } else if (i + 1 < args.length) {
            i++;
            setOutput(args[i].value);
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
  }

  return { urls, mode, path: outputPath, dir: prefix };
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
  if (/\bsha256sum\b/.test(text) && /(?:^|\s)(?:-c|--check)(?=\s|$)/.test(text)) return true;
  if (/\bsha512sum\b/.test(text) && /(?:^|\s)(?:-c|--check)(?=\s|$)/.test(text)) return true;
  if (
    /\bshasum\b/.test(text) &&
    /(?:^|\s)(?:-a\s*256|--algorithm[=\s]+256)(?=\s|$)/.test(text) &&
    /(?:^|\s)(?:-c|--check)(?=\s|$)/.test(text)
  ) {
    return true;
  }
  if (/\bgpg\b/.test(text) && /(?:^|\s)--verify(?=\s|$)/.test(text)) return true;
  if (/\bcosign\b/.test(text) && /(?:^|\s)verify-blob(?=\s|$)/.test(text)) return true;
  return false;
}

/**
 * @param {{tokens: {value: string}[]}[]} segments
 * @param {number} index
 * @returns {boolean}
 */
function hasVerificationAfter(segments, index) {
  for (let i = index + 1; i < segments.length; i++) {
    const text = segments[i].tokens.map((token) => token.value).join(' ');
    if (isVerificationText(text)) return true;
  }
  return false;
}

/**
 * Look for a later command that uses the downloaded file.
 * @param {{tokens: {value: string}[]}[]} segments
 * @param {number} downloadIndex
 * @param {string} target
 * @returns {{kind: string} | null}
 */
function findUsage(segments, downloadIndex, target) {
  for (let j = downloadIndex + 1; j < segments.length; j++) {
    const stages = splitStages(segments[j].tokens);
    for (const stage of stages) {
      const info = stripPrefix(stage);
      if (!info.name) continue;
      if (info.name === 'curl' || info.name === 'wget') continue;

      const tokens = [info.cmdToken, ...info.args].filter(Boolean);
      const hasFile = tokens.some((token) => matchesFile(token.value, target));

      if (SHELL_COMMANDS.has(info.name)) {
        if (hasFile) return { kind: 'pipe-to-shell' };
        if (matchesFile(info.cmdToken?.value ?? '', target)) return { kind: 'binary' };
        continue;
      }
      if (ARCHIVE_COMMANDS.has(info.name)) {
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
 * @param {{line: number, rawUrl: string, url: string, kind: string, unitLine: number}} data
 */
function makeFinding(data) {
  return {
    line: data.line,
    url: data.url || data.rawUrl,
    rawUrl: data.rawUrl,
    kind: data.kind,
    fixable: data.kind !== 'pipe-to-shell',
    _unitLine: data.unitLine,
  };
}

/**
 * @param {string} raw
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
 * @param {{text: string, lineAt: (offset: number) => number}[]} logicalLines
 * @param {Map<string, string>} initialVars
 * @param {number} unitLine
 * @returns {ReturnType<typeof makeFinding>[]}
 */
function analyzeCommands(logicalLines, initialVars, unitLine) {
  const vars = new Map(initialVars);
  const segments = [];

  // First pass: tokenize, collect variables and command segments.
  for (const line of logicalLines) {
    const clean = stripShellComment(line.text);
    if (!clean.trim()) continue;
    const parts = splitSegments(clean, line.lineAt);

    for (const part of parts) {
      const tokens = tokenize(part.text, vars, part.lineAt);
      if (!tokens.length) continue;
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
        prefixVars,
      });
    }
  }

  // Second pass: find downloads and decide whether they are verified and used.
  const findings = [];
  const pendingFiles = [];
  const immediate = [];

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const stages = splitStages(segment.tokens);
    if (!stages.length) continue;

    const head = stripPrefix(stages[0]);
    if (!head.name || (head.name !== 'curl' && head.name !== 'wget')) continue;

    const parsed = head.name === 'curl' ? parseCurl(head.args) : parseWget(head.args);
    if (!parsed.urls.length) continue;

    if (hasVerificationAfter(segments, index)) continue;

    const pipeKind = stages.length > 1 ? classifyPipeStages(stages.slice(1)) : null;

    for (const urlToken of parsed.urls) {
      const rawUrl = urlToken.raw;
      const url = resolveUrl(urlToken, segment.prefixVars);
      const line = urlToken.line;

      if (parsed.mode === 'stdout') {
        if (pipeKind) {
          immediate.push(makeFinding({ line, rawUrl, url, kind: pipeKind, unitLine }));
        }
        continue;
      }

      if (parsed.mode === 'remote') {
        if (pipeKind) {
          immediate.push(makeFinding({ line, rawUrl, url, kind: pipeKind, unitLine }));
          continue;
        }
        const base = urlBasename(url);
        if (!base) continue;
        const target = parsed.dir ? `${parsed.dir.replace(/\/+$/, '')}/${base}` : base;
        pendingFiles.push({ index, line, rawUrl, url, target, unitLine });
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
        });
      } else if (pipeKind) {
        immediate.push(makeFinding({ line, rawUrl, url, kind: pipeKind, unitLine }));
      }
    }
  }

  for (const pending of pendingFiles) {
    const usage = findUsage(segments, pending.index, pending.target);
    let kind = usage ? usage.kind : null;
    if (!kind && isBinPath(pending.target)) kind = 'binary';
    if (kind) {
      immediate.push(
        makeFinding({
          line: pending.line,
          rawUrl: pending.rawUrl,
          url: pending.url,
          kind,
          unitLine: pending.unitLine,
        }),
      );
    }
  }

  return immediate;
}

/**
 * @param {string} content
 * @returns {{keyword: string, rest: string, lineAt: (offset: number) => number, startLine: number}[]}
 */
function parseDockerfileInstructions(content) {
  const lines = content.split(/\r?\n/);
  const instructions = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const startLine = i + 1;
    let text = '';
    const marks = [];

    while (i < lines.length) {
      const currentLine = i + 1;
      let line = lines[i];
      if (currentLine !== startLine && line.trim().startsWith('#')) {
        i++;
        continue;
      }
      const trailing = line.match(/\\+$/);
      const continued = trailing ? trailing[0].length % 2 === 1 : false;
      if (continued) line = line.slice(0, -1);
      if (!marks.length || marks[marks.length - 1].line !== currentLine) {
        marks.push({ start: text.length, line: currentLine });
      }
      text += line + (continued ? ' ' : '');
      i++;
      if (!continued) break;
    }

    const match = /^\s*([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) continue;
    const keyword = match[1].toUpperCase();
    const rest = match[2] ?? '';
    const restStart = text.length - rest.length;
    const baseLineAt = makeLineAt(marks);
    instructions.push({
      keyword,
      rest,
      lineAt: (offset) => baseLineAt(restStart + offset),
      startLine,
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
 * @returns {object[]}
 */
export function analyzeDockerfile(content) {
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
      const rawFindings = analyzeCommands(
        [{ text: stripped, lineAt: runLineAt }],
        vars,
        inst.startLine,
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
        if (hasChecksum) continue;
        findings.push(
          makeFinding({
            line: source.line,
            rawUrl: source.raw,
            url,
            kind: classifyAddKind(url, dest),
            unitLine: inst.startLine,
          }),
        );
      }
      continue;
    }
  }

  return finalizeFindings(findings, lines);
}

/**
 * Analyze a shell script file.
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeShellFile(content) {
  const lines = content.split(/\r?\n/);
  const logicalLines = joinBackslashLines(content, 1);
  const rawFindings = analyzeCommands(logicalLines, new Map(), 1);
  return finalizeFindings(rawFindings, lines);
}

/**
 * @param {string} content
 * @returns {object[]}
 */
export function analyzeWorkflow(content) {
  const lines = content.split(/\r?\n/);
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
      const blockLines = [];
      let contentIndent = null;
      let j = i + 1;
      while (j < lines.length) {
        const blockLine = lines[j];
        if (!blockLine.trim()) {
          blockLines.push('');
          j++;
          continue;
        }
        const indent = blockLine.match(/^\s*/)[0].length;
        if (indent <= runCol) break;
        if (contentIndent === null) contentIndent = indent;
        if (indent < contentIndent) break;
        blockLines.push(blockLine.slice(contentIndent));
        j++;
      }
      const text = blockLines.join('\n');
      const logicalLines = joinBackslashLines(text, i + 2);
      const rawFindings = analyzeCommands(logicalLines, envVars, unitLine);
      findings.push(...rawFindings);
      i = j - 1;
      continue;
    }

    let command = rest;
    if (command.length >= 2) {
      const first = command[0];
      const last = command[command.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        command = command.slice(1, -1);
      }
    }
    if (!command) continue;
    const logicalLines = [{ text: command, lineAt: () => unitLine }];
    const rawFindings = analyzeCommands(logicalLines, envVars, unitLine);
    findings.push(...rawFindings);
  }

  return finalizeFindings(findings, lines);
}

/**
 * @param {{line: number, _unitLine?: number}[]} findings
 * @param {string[]} sourceLines
 * @returns {object[]}
 */
function finalizeFindings(findings, sourceLines) {
  const isIgnored = (line) => {
    if (!line || line < 2) return false;
    const above = sourceLines[line - 2];
    return typeof above === 'string' && /#\s*binpin:\s*ignore\b/.test(above);
  };

  const out = [];
  for (const finding of findings) {
    if (isIgnored(finding.line) || isIgnored(finding._unitLine)) continue;
    out.push({
      line: finding.line,
      url: finding.url,
      rawUrl: finding.rawUrl,
      kind: finding.kind,
      fixable: finding.fixable,
    });
  }
  out.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.url < b.url) return -1;
    if (a.url > b.url) return 1;
    return 0;
  });
  return out;
}
