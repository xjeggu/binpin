#!/usr/bin/env node
/**
 * binpin command line interface.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPaths } from './scan.js';
import { pinPaths } from './pin.js';
import { verifyPaths } from './verify.js';
import { buildSarif } from './sarif.js';
import { proxyHint } from './checksum.js';

const HELP_TEXT = `Usage: binpin check [paths...] [options]
       binpin pin [paths...] [--dry-run|--write] [options]
       binpin verify [paths...] [--json] [options]

Scan Dockerfiles, shell scripts, GitHub Actions workflows, GitLab CI,
CircleCI, Azure Pipelines, Makefiles, Taskfiles and justfiles for
downloads that are not verified with a checksum.

Paths default to the current directory. node_modules and .git are skipped.

Options:
  --format <format>  Output format for check: text (default), json or sarif
  --json             Print JSON output (alias for --format json on check)
  --quiet            Print no output, only set the exit code (check)
  --ignore <glob>    Ignore files matching <glob> (repeatable)
  --dry-run          Show a unified diff without changing files (pin, default)
  --write            Rewrite files in place (pin)
  -h, --help         Show this help
  --version          Show the version

Exit codes:
  0  no findings (check), all pins ok (verify) or pin completed
  1  findings found (check) or verify mismatch/error
  2  usage error
`;

/**
 * @param {unknown[]} reasons
 * @returns {boolean}
 */
function looksLikeNetworkError(reasons) {
  return reasons.some((reason) =>
    /fetch failed|network|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|getaddrinfo/i.test(
      String(reason || ''),
    ),
  );
}

/**
 * @param {object[]} results
 */
function maybePrintProxyHint(results) {
  const reasons = results.map((result) => result.reason || result.error || '');
  if (!looksLikeNetworkError(reasons)) return;
  const hint = proxyHint(process.env);
  if (hint) process.stderr.write(`binpin: ${hint}\n`);
}

/**
 * @returns {string}
 */
function readVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw);
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const options = {
    help: false,
    version: false,
    json: false,
    format: null,
    quiet: false,
    dryRun: false,
    write: false,
    ignore: [],
    paths: [],
    command: null,
    error: null,
  };
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (arg === '--help' || arg === '-h')) {
      options.help = true;
      continue;
    }
    if (!endOfOptions && arg === '--version') {
      options.version = true;
      continue;
    }
    if (!endOfOptions && arg === '--json') {
      options.json = true;
      continue;
    }
    if (!endOfOptions && (arg === '--format' || arg.startsWith('--format='))) {
      let value;
      if (arg === '--format') {
        value = argv[++i];
        if (value === undefined) {
          options.error = 'missing value for --format';
          return options;
        }
      } else {
        value = arg.slice('--format='.length);
      }
      if (!['text', 'json', 'sarif'].includes(value)) {
        options.error = `unknown format: ${value}`;
        return options;
      }
      options.format = value;
      continue;
    }
    if (!endOfOptions && arg === '--quiet') {
      options.quiet = true;
      continue;
    }
    if (!endOfOptions && arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (!endOfOptions && arg === '--write') {
      options.write = true;
      continue;
    }
    if (!endOfOptions && (arg === '--ignore' || arg.startsWith('--ignore='))) {
      let value;
      if (arg === '--ignore') {
        value = argv[++i];
        if (value === undefined) {
          options.error = 'missing value for --ignore';
          return options;
        }
      } else {
        value = arg.slice('--ignore='.length);
      }
      if (!value) {
        options.error = 'missing value for --ignore';
        return options;
      }
      options.ignore.push(value);
      continue;
    }
    if (!endOfOptions && arg.startsWith('-') && arg !== '-') {
      options.error = `unknown option: ${arg}`;
      return options;
    }
    if (options.command === null) {
      options.command = arg;
    } else {
      options.paths.push(arg);
    }
  }

  if (options.help || options.version) return options;

  if (options.command === null) {
    options.error = 'missing command';
    return options;
  }
  if (options.command !== 'check' && options.command !== 'pin' && options.command !== 'verify') {
    options.error = `unknown command: ${options.command}`;
    return options;
  }
  if (options.command !== 'check' && options.format) {
    options.error = '--format is only valid for check';
    return options;
  }
  if (options.command !== 'pin' && (options.dryRun || options.write)) {
    options.error = '--dry-run and --write are only valid for pin';
    return options;
  }
  if (options.command === 'pin' && options.dryRun && options.write) {
    options.error = 'choose either --dry-run or --write';
    return options;
  }
  return options;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
export async function run(argv) {
  const options = parseArgs(argv);

  if (options.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (options.error) {
    process.stderr.write(`binpin: ${options.error}\n`);
    process.stderr.write('Run "binpin --help" for usage.\n');
    return 2;
  }

  if (options.command === 'check') {
    let findings;
    try {
      findings = scanPaths(options.paths.length ? options.paths : ['.'], {
        cwd: process.cwd(),
        ignore: options.ignore,
      });
    } catch (error) {
      process.stderr.write(`binpin: ${error.message}\n`);
      return 2;
    }

    const format = options.format || (options.json ? 'json' : 'text');
    if (!options.quiet) {
      if (format === 'json') {
        process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
      } else if (format === 'sarif') {
        const sarif = buildSarif(findings, { version: readVersion(), cwd: process.cwd() });
        process.stdout.write(`${JSON.stringify(sarif, null, 2)}\n`);
      } else {
        for (const finding of findings) {
          process.stdout.write(`${finding.file}:${finding.line} ${finding.kind} ${finding.url}\n`);
        }
      }
    }
    return findings.length > 0 ? 1 : 0;
  }

  if (options.command === 'verify') {
    let outcome;
    try {
      outcome = await verifyPaths(options.paths.length ? options.paths : ['.'], {
        cwd: process.cwd(),
        ignore: options.ignore,
      });
    } catch (error) {
      process.stderr.write(`binpin: ${error.message}\n`);
      return 2;
    }

    if (options.json) {
      process.stdout.write(`${JSON.stringify(outcome.results, null, 2)}\n`);
    } else {
      for (const result of outcome.results) {
        const suffix = result.arch ? ` [${result.arch}]` : '';
        if (result.status === 'ok') {
          process.stdout.write(`${result.file}:${result.line} ok ${result.url}${suffix}\n`);
        } else if (result.status === 'mismatch') {
          process.stdout.write(
            `${result.file}:${result.line} mismatch ${result.url}${suffix} expected=${result.expected} actual=${result.actual}\n`,
          );
        } else {
          process.stdout.write(
            `${result.file}:${result.line} error ${result.url}${suffix} ${result.error || 'unknown error'}\n`,
          );
        }
      }
    }
    maybePrintProxyHint(outcome.results);
    return outcome.results.every((result) => result.status === 'ok') ? 0 : 1;
  }

  let outcome;
  try {
    outcome = await pinPaths(options.paths.length ? options.paths : ['.'], {
      cwd: process.cwd(),
      ignore: options.ignore,
      write: options.write,
    });
  } catch (error) {
    process.stderr.write(`binpin: ${error.message}\n`);
    return 2;
  }

  maybePrintProxyHint(outcome.results);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(outcome.results, null, 2)}\n`);
    for (const result of outcome.results) {
      if (result.warning) {
        process.stderr.write(`warning: ${result.file}:${result.line}: ${result.warning}\n`);
      }
    }
    return 0;
  }

  if (!options.write) {
    for (const entry of outcome.diffs) {
      process.stdout.write(entry.diff);
    }
  }
  for (const result of outcome.results) {
    if (result.warning) {
      process.stderr.write(`warning: ${result.file}:${result.line}: ${result.warning}\n`);
    }
  }
  for (const result of outcome.results) {
    if (result.status === 'pinned') {
      const hashText = result.hashes
        ? `sha256 amd64=${result.hashes.amd64} arm64=${result.hashes.arm64}`
        : `sha256=${result.hash}`;
      process.stdout.write(`${result.file}:${result.line} ${result.url} source=${result.source} ${hashText}\n`);
    } else {
      const reason = result.reason || 'unknown error';
      if (reason.startsWith('not fixable:')) {
        process.stdout.write(`${result.file}:${result.line} ${result.url} ${reason}\n`);
      } else {
        process.stdout.write(`${result.file}:${result.line} ${result.url} not pinned: ${reason}\n`);
      }
    }
  }
  return 0;
}

if (process.argv[1]) {
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    if (path.resolve(entry) === path.resolve(self)) {
      Promise.resolve(run(process.argv.slice(2))).then((code) => {
        process.exitCode = code;
      });
    }
  } catch {
    // Imported as a module or entry path is not readable; do nothing.
  }
}
