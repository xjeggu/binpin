/**
 * File discovery and scanning.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeDockerfileDetailed,
  analyzeShellFileDetailed,
  analyzeWorkflowDetailed,
  analyzeGitlabCiDetailed,
  analyzeCircleCiDetailed,
  analyzeAzurePipelinesDetailed,
  analyzeMakefileDetailed,
  analyzeTaskfileDetailed,
  analyzeJustfileDetailed,
} from './detect.js';

const SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * Convert a glob to a regular expression.
 * Supports *, **, ? and simple character classes.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (ch === '[') {
      let j = i + 1;
      let cls = '[';
      if (glob[j] === '!' || glob[j] === '^') {
        cls += '^';
        j++;
      }
      let closed = false;
      for (; j < glob.length; j++) {
        if (glob[j] === ']') {
          closed = true;
          break;
        }
        cls += glob[j] === '\\' ? '\\\\' : glob[j];
      }
      if (closed) {
        re += cls + ']';
        i = j;
      } else {
        re += '\\[';
      }
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Build a matcher for --ignore globs.
 * @param {string[]} patterns
 * @returns {(relPosix: string) => boolean}
 */
export function createIgnoreMatcher(patterns) {
  const entries = patterns.map((pattern) => {
    const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
    return {
      regex: globToRegExp(normalized),
      basenameOnly: !normalized.includes('/'),
    };
  });
  return (relPosix) => {
    const base = path.posix.basename(relPosix);
    return entries.some(
      (entry) => entry.regex.test(relPosix) || (entry.basenameOnly && entry.regex.test(base)),
    );
  };
}

/**
 * Detect the input type from file name, path and content.
 * @param {string} absPath
 * @param {string} content
 * @returns {'dockerfile' | 'shell' | 'workflow' | null}
 */
export function classifyFile(absPath, content) {
  const base = path.basename(absPath);
  const posix = absPath.split(path.sep).join('/');

  if (base === 'Dockerfile' || base.endsWith('.Dockerfile') || base === 'Containerfile') {
    return 'dockerfile';
  }
  if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(posix)) {
    return 'workflow';
  }
  if (/(^|\/)\.gitlab-ci\.ya?ml$/.test(posix) || base === '.gitlab-ci.yml' || base === '.gitlab-ci.yaml') {
    return 'gitlab';
  }
  if (/(^|\/)\.circleci\/config\.ya?ml$/.test(posix)) {
    return 'circleci';
  }
  if (base === 'azure-pipelines.yml' || base === 'azure-pipelines.yaml') {
    return 'azure';
  }
  if (base === 'Makefile' || base === 'makefile' || base === 'GNUmakefile' || base.endsWith('.mk')) {
    return 'makefile';
  }
  if (base === 'Taskfile.yml' || base === 'Taskfile.yaml' || base === 'taskfile.yml' || base === 'taskfile.yaml') {
    return 'taskfile';
  }
  if (base === 'justfile' || base === 'Justfile' || base === '.justfile') {
    return 'justfile';
  }
  if (base.endsWith('.sh')) {
    return 'shell';
  }
  const firstLine = content.split(/\r?\n/, 1)[0] || '';
  if (/^#!\s*.*\b(?:sh|bash|zsh|dash|ash|ksh)\b/.test(firstLine)) {
    return 'shell';
  }
  return null;
}

/**
 * @param {string} absPath
 * @param {string} content
 * @returns {boolean}
 */
function mightBeShell(absPath, content) {
  const base = path.basename(absPath);
  if (base.endsWith('.sh')) return true;
  const firstLine = content.split(/\r?\n/, 1)[0] || '';
  return /^#!\s*.*\b(?:sh|bash|zsh|dash|ash|ksh)\b/.test(firstLine);
}

/**
 * @param {string} absPath
 * @returns {boolean}
 */
function mightHaveKnownName(absPath) {
  const base = path.basename(absPath);
  const posix = absPath.split(path.sep).join('/');
  if (base === 'Dockerfile' || base.endsWith('.Dockerfile') || base === 'Containerfile') {
    return true;
  }
  if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(posix)) return true;
  if (/(^|\/)\.gitlab-ci\.ya?ml$/.test(posix)) return true;
  if (/(^|\/)\.circleci\/config\.ya?ml$/.test(posix)) return true;
  if (base === 'azure-pipelines.yml' || base === 'azure-pipelines.yaml') return true;
  if (base === 'Makefile' || base === 'makefile' || base === 'GNUmakefile' || base.endsWith('.mk')) return true;
  if (base === 'Taskfile.yml' || base === 'Taskfile.yaml' || base === 'taskfile.yml' || base === 'taskfile.yaml') return true;
  if (base === 'justfile' || base === 'Justfile' || base === '.justfile') return true;
  return base.endsWith('.sh');
}

/**
 * Collect files to scan.
 * @param {string[]} roots
 * @param {{cwd: string, ignore: (relPosix: string) => boolean}} options
 * @returns {{absPath: string, displayPath: string}[]}
 */
export function discoverFiles(roots, options) {
  const { cwd, ignore } = options;
  const results = [];
  const seen = new Set();

  const toRelPosix = (absPath) => {
    const rel = path.relative(cwd, absPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
    return absPath.split(path.sep).join('/');
  };

  const addFile = (absPath, displayPath) => {
    const key = path.resolve(absPath);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ absPath, displayPath });
  };

  const walk = (dirAbs) => {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const child = path.join(dirAbs, entry.name);
        const rel = toRelPosix(child);
        if (ignore(rel) || ignore(`${rel}/`)) continue;
        walk(child);
      } else if (entry.isFile()) {
        const child = path.join(dirAbs, entry.name);
        const rel = toRelPosix(child);
        if (ignore(rel)) continue;
        if (!mightHaveKnownName(child)) {
          let head = '';
          try {
            const fd = fs.openSync(child, 'r');
            const buffer = Buffer.alloc(256);
            const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
            fs.closeSync(fd);
            head = buffer.toString('utf8', 0, read);
          } catch {
            continue;
          }
          if (!mightBeShell(child, head)) continue;
        }
        addFile(child, rel);
      }
    }
  };

  for (const root of roots) {
    const abs = path.resolve(cwd, root);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      const error = new Error(`path does not exist: ${root}`);
      error.code = 'ENOENT';
      throw error;
    }
    if (stat.isDirectory()) {
      walk(abs);
    } else if (stat.isFile()) {
      const rel = toRelPosix(abs);
      addFile(abs, rel);
    }
  }

  results.sort((a, b) => (a.displayPath < b.displayPath ? -1 : a.displayPath > b.displayPath ? 1 : 0));
  return results;
}

/**
 * Scan paths and keep internal rewrite metadata.
 * @param {string[]} paths
 * @param {{cwd?: string, ignore?: string[]}} [options]
 * @returns {object[]}
 */
export function scanPathsDetailed(paths, options = {}) {
  const cwd = options.cwd || process.cwd();
  const ignoreMatcher = createIgnoreMatcher(options.ignore || []);
  const files = discoverFiles(paths.length ? paths : ['.'], { cwd, ignore: ignoreMatcher });
  const findings = [];

  for (const { absPath, displayPath } of files) {
    let content;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;

    const type = classifyFile(absPath, content);
    if (!type) continue;

    let fileFindings;
    if (type === 'dockerfile') fileFindings = analyzeDockerfileDetailed(content);
    else if (type === 'workflow') fileFindings = analyzeWorkflowDetailed(content);
    else if (type === 'gitlab') fileFindings = analyzeGitlabCiDetailed(content);
    else if (type === 'circleci') fileFindings = analyzeCircleCiDetailed(content);
    else if (type === 'azure') fileFindings = analyzeAzurePipelinesDetailed(content);
    else if (type === 'makefile') fileFindings = analyzeMakefileDetailed(content);
    else if (type === 'taskfile') fileFindings = analyzeTaskfileDetailed(content);
    else if (type === 'justfile') fileFindings = analyzeJustfileDetailed(content);
    else fileFindings = analyzeShellFileDetailed(content);

    for (const finding of fileFindings) {
      findings.push({
        ...finding,
        file: displayPath,
        absPath,
        type,
      });
    }
  }

  return findings;
}

/**
 * Scan the given paths for unverified downloads.
 * @param {string[]} paths
 * @param {{cwd?: string, ignore?: string[]}} [options]
 * @returns {{file: string, line: number, url: string, rawUrl: string, kind: string, fixable: boolean}[]}
 */
export function scanPaths(paths, options = {}) {
  return scanPathsDetailed(paths, options).map((finding) => ({
    file: finding.file,
    line: finding.line,
    url: finding.url,
    rawUrl: finding.rawUrl,
    kind: finding.kind,
    fixable: finding.fixable,
  }));
}
