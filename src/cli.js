#!/usr/bin/env node
/**
 * binpin command line interface.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPaths } from './scan.js';

const HELP_TEXT = `Usage: binpin check [paths...] [options]

Scan Dockerfiles, shell scripts and GitHub Actions workflows for
downloads that are not verified with a checksum.

Paths default to the current directory. node_modules and .git are skipped.

Options:
  --json             Print findings as a JSON array
  --quiet            Print no output, only set the exit code
  --ignore <glob>    Ignore files matching <glob> (repeatable)
  -h, --help         Show this help
  --version          Show the version

Exit codes:
  0  no findings
  1  findings found
  2  usage error
`;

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
 * @returns {{help: boolean, version: boolean, json: boolean, quiet: boolean, ignore: string[], paths: string[], error: string | null}}
 */
function parseArgs(argv) {
  const options = {
    help: false,
    version: false,
    json: false,
    quiet: false,
    ignore: [],
    paths: [],
    error: null,
  };
  let command = null;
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
    if (!endOfOptions && arg === '--quiet') {
      options.quiet = true;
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
    if (command === null) {
      command = arg;
    } else {
      options.paths.push(arg);
    }
  }

  if (options.help || options.version) return options;

  if (command === null) {
    options.error = 'missing command';
    return options;
  }
  if (command !== 'check') {
    options.error = `unknown command: ${command}`;
    return options;
  }
  return options;
}

/**
 * @param {string[]} argv
 * @returns {number} exit code
 */
export function run(argv) {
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

  if (!options.quiet) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
    } else {
      for (const finding of findings) {
        process.stdout.write(`${finding.file}:${finding.line} ${finding.kind} ${finding.url}\n`);
      }
    }
  }

  return findings.length > 0 ? 1 : 0;
}

if (process.argv[1]) {
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    if (path.resolve(entry) === path.resolve(self)) {
      process.exitCode = run(process.argv.slice(2));
    }
  } catch {
    // Imported as a module or entry path is not readable; do nothing.
  }
}
