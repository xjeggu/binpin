import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'src', 'cli.js');

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd || root,
    encoding: 'utf8',
  });
}

test('CLI: findings produce exit code 1 and human-readable lines', () => {
  const result = runCli(['check', 'test/fixtures/shell/install.sh']);
  assert.equal(result.status, 1);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 5);
  assert.equal(
    lines[0],
    'test/fixtures/shell/install.sh:5 pipe-to-shell https://example.com/install.sh',
  );
  for (const line of lines) {
    assert.match(line, /^.+:\d+ (?:pipe-to-shell|archive|binary|package) \S+$/);
  }
});

test('CLI: no findings produce exit code 0 and no output', () => {
  const result = runCli(['check', 'test/fixtures/docker/verified.Dockerfile']);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});

test('CLI: --json returns an array with the expected finding shape', () => {
  const result = runCli(['check', '--json', 'test/fixtures']);
  assert.equal(result.status, 1);
  const findings = JSON.parse(result.stdout);
  assert.ok(Array.isArray(findings));
  assert.equal(findings.length, 28);
  for (const finding of findings) {
    assert.deepEqual(Object.keys(finding).sort(), [
      'file',
      'fixable',
      'kind',
      'line',
      'rawUrl',
      'url',
    ]);
    assert.equal(typeof finding.file, 'string');
    assert.equal(typeof finding.line, 'number');
    assert.equal(typeof finding.url, 'string');
    assert.equal(typeof finding.rawUrl, 'string');
    assert.equal(typeof finding.fixable, 'boolean');
    assert.ok(['pipe-to-shell', 'archive', 'binary', 'package'].includes(finding.kind));
  }
  const shell = findings.find((finding) => finding.url === 'https://example.com/install.sh' && finding.file.endsWith('install.sh'));
  assert.equal(shell.fixable, false);
});

test('CLI: --quiet suppresses output but keeps the exit code', () => {
  const failing = runCli(['check', '--quiet', 'test/fixtures/shell/install.sh']);
  assert.equal(failing.status, 1);
  assert.equal(failing.stdout, '');

  const clean = runCli(['check', '--quiet', 'test/fixtures/shell/verified.sh']);
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout, '');
});

test('CLI: --ignore is repeatable and supports globs', () => {
  const first = runCli([
    'check',
    '--json',
    '--ignore',
    'test/fixtures/shell/**',
    'test/fixtures',
  ]);
  assert.equal(first.status, 1);
  const firstFindings = JSON.parse(first.stdout);
  assert.equal(firstFindings.length, 22);
  assert.ok(firstFindings.every((finding) => !finding.file.includes('/shell/')));

  const second = runCli([
    'check',
    '--json',
    '--ignore',
    'test/fixtures/docker/**',
    '--ignore',
    'test/fixtures/workflow/**',
    'test/fixtures',
  ]);
  assert.equal(second.status, 1);
  const secondFindings = JSON.parse(second.stdout);
  assert.equal(secondFindings.length, 19);
  assert.ok(secondFindings.every((finding) =>
    !finding.file.startsWith('test/fixtures/docker/') &&
    !finding.file.startsWith('test/fixtures/workflow/')));
});

test('CLI: scans current directory by default, skips node_modules and .git, honors ignore comments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binpin-cli-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'Dockerfile'),
      [
        'FROM alpine:3.20',
        '# binpin: ignore',
        'RUN curl -fsSL https://example.com/ignored.tgz -o /tmp/ignored.tgz && tar xzf /tmp/ignored.tgz',
        'RUN curl -fsSL https://example.com/other.tgz -o /tmp/other.tgz && tar xzf /tmp/other.tgz',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'pkg', 'Dockerfile'),
      'FROM alpine\nRUN curl -fsSL https://example.com/skipped.tgz | tar xz\n',
    );
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.git', 'Dockerfile'),
      'FROM alpine\nRUN curl -fsSL https://example.com/skipped2.tgz | tar xz\n',
    );

    const result = runCli(['check'], { cwd: dir });
    assert.equal(result.status, 1);
    assert.equal(
      result.stdout.trim(),
      'Dockerfile:4 archive https://example.com/other.tgz',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: usage errors exit with code 2', () => {
  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(['unknown']).status, 2);
  assert.equal(runCli(['check', '--bogus']).status, 2);
  assert.equal(runCli(['check', '--ignore']).status, 2);
  assert.equal(runCli(['check', 'does-not-exist']).status, 2);
});

test('CLI: --help and --version exit with code 0', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: binpin check/);

  const checkHelp = runCli(['check', '--help']);
  assert.equal(checkHelp.status, 0);
  assert.match(checkHelp.stdout, /--ignore/);

  const version = runCli(['--version']);
  assert.equal(version.status, 0);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(version.stdout.trim(), pkg.version);
});
